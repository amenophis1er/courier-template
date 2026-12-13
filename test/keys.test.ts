import { sha256Hex } from "../src/crypto";
import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { authenticateKey, mintKey } from "../src/keys";
import { constantTimeEqual, open, seal } from "../src/crypto";
import type { Env } from "../src/env";
import { REJECTIONS_PER_IP_PER_MINUTE } from "../src/rejections";

const E = env as Env;
const IP = "198.51.100.5";

beforeEach(async () => {
  await resetDb();
  await seedDomain("dom_a", "a.example.com");
});

async function appWithKey() {
  const r = await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  return r.body as { app: { id: string }; key: string };
}

describe("keys (spec §3.3, §8; screen 4.3 Keys tab)", () => {
  it("mints keys in the documented format with a hash that is not the key", async () => {
    const k = await mintKey();
    expect(k.full).toMatch(/^os_live_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(k.prefix).toBe(k.full.slice(0, 16));
    expect(k.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(k.full).not.toContain(k.hash.slice(0, 12));
    expect((await mintKey()).full).not.toBe(k.full);
  });

  it("authenticates a live key, touches last_used_at at most every 5 min, and records nothing", async () => {
    const { app, key } = await appWithKey();
    const a = await authenticateKey(E, `Bearer ${key}`, IP);
    expect(a.app.id).toBe(app.id);
    expect(a.key.last_used_at).toBeTruthy();
    const first = a.key.last_used_at;
    const b = await authenticateKey(E, `bearer ${key}`, IP);
    expect(b.key.last_used_at).toBe(first);
    // Deterministic window check: 4 min old → untouched; 6 min old → advanced.
    const fourAgo = new Date(Date.now() - 4 * 60_000).toISOString();
    await env.DB.prepare("UPDATE keys SET last_used_at = ?1 WHERE app_id = ?2").bind(fourAgo, app.id).run();
    expect((await authenticateKey(E, `Bearer ${key}`, IP)).key.last_used_at).toBe(fourAgo);
    const sixAgo = new Date(Date.now() - 6 * 60_000).toISOString();
    await env.DB.prepare("UPDATE keys SET last_used_at = ?1 WHERE app_id = ?2").bind(sixAgo, app.id).run();
    expect((await authenticateKey(E, `Bearer ${key}`, IP)).key.last_used_at! > sixAgo).toBe(true);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM rejections").first<{ n: number }>())?.n).toBe(0);
    // Only the hash is stored.
    const row = await env.DB.prepare("SELECT hash FROM keys WHERE app_id = ?1").bind(app.id).first<{ hash: string }>();
    expect(row?.hash).not.toBe(key);
    expect(row?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses missing, malformed, unknown and wrong-secret keys with the Resend names and a bounded rejection row", async () => {
    const { key } = await appWithKey();
    await expect(authenticateKey(E, undefined, IP)).rejects.toMatchObject({ statusCode: 401, name: "missing_api_key" });
    await expect(authenticateKey(E, "Bearer nope", IP)).rejects.toMatchObject({ statusCode: 401, name: "invalid_api_key" });
    await expect(authenticateKey(E, `Basic ${key}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    const wrongSecret = key.slice(0, 17) + (key[17] === "A" ? "B" : "A") + key.slice(18);
    await expect(authenticateKey(E, `Bearer ${wrongSecret}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    const unknownPrefix = "os_live_00000000" + key.slice(16);
    await expect(authenticateKey(E, `Bearer ${unknownPrefix}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    const rej = await env.DB.prepare("SELECT reason, key_prefix, detail FROM rejections ORDER BY rowid").all<{ reason: string; key_prefix: string | null; detail: string }>();
    expect(rej.results.map((r) => r.reason)).toEqual(["missing_api_key", "invalid_api_key", "invalid_api_key", "invalid_api_key", "invalid_api_key"]);
    expect(rej.results[3]).toMatchObject({ key_prefix: key.slice(0, 16), detail: "unknown key" });
    expect(rej.results[4]).toMatchObject({ key_prefix: "os_live_00000000" });
  });

  it("a key minted before the rename (cr_live_/cr_test_) still authenticates; the other prefix of the same secret does not", async () => {
    const { key } = await appWithKey();
    const appId = (await env.DB.prepare("SELECT app_id FROM keys WHERE prefix = ?1").bind(key.slice(0, 16)).first<{ app_id: string }>())!.app_id;
    for (const mode of ["live", "test"]) {
      const old = `cr_${mode}_0badc0de_${"Q".repeat(43)}`;
      await env.DB.prepare("INSERT INTO keys (id, app_id, prefix, hash, state, created_at, updated_at, mode) VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5, ?6)")
        .bind(`key_old_${mode}`, appId, old.slice(0, 16), await sha256Hex(old), new Date().toISOString(), mode).run();
      expect((await authenticateKey(E, `Bearer ${old}`, IP)).key.id).toBe(`key_old_${mode}`);
      await expect(authenticateKey(E, `Bearer os${old.slice(2)}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    }
    await expect(authenticateKey(E, `Bearer cr${key.slice(2)}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    await expect(authenticateKey(E, `Bearer xx${key.slice(2)}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    // Only os_ and cr_ are key shapes: any other is malformed, not looked up.
    const last = await env.DB.prepare("SELECT detail FROM rejections ORDER BY rowid DESC LIMIT 1").first<{ detail: string }>();
    expect(last?.detail).toBe("malformed");
  });

  it("rejections are bounded per IP per sliding minute, also under concurrency; the request is still refused", async () => {
    // Pre-seed 58 rows in the window, then 5 sequential failures: exactly 2 more land.
    const now = Date.now();
    const stmts = Array.from({ length: 58 }, (_, i) => env.DB.prepare("INSERT INTO rejections (id, reason, request_ip, created_at) VALUES (?1, 'invalid_api_key', ?2, ?3)").bind(`rj_seed${i}`, IP, new Date(now - 30_000 - i).toISOString()));
    await env.DB.batch(stmts);
    for (let i = 0; i < 5; i++) await expect(authenticateKey(E, "Bearer x", IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    const count = async (ip: string) => (await env.DB.prepare("SELECT count(*) AS n FROM rejections WHERE request_ip = ?1").bind(ip).first<{ n: number }>())!.n;
    expect(await count(IP)).toBe(REJECTIONS_PER_IP_PER_MINUTE);
    // Another IP is unaffected; rows older than a minute do not count.
    await expect(authenticateKey(E, "Bearer x", "203.0.113.77")).rejects.toMatchObject({ name: "invalid_api_key" });
    expect(await count("203.0.113.77")).toBe(1);
    await env.DB.prepare("UPDATE rejections SET created_at = ?1 WHERE request_ip = ?2").bind(new Date(now - 61_000).toISOString(), IP).run();
    await expect(authenticateKey(E, "Bearer x", IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    expect(await count(IP)).toBe(REJECTIONS_PER_IP_PER_MINUTE + 1);
    // A concurrent flood is bounded exactly: the INSERT carries the count predicate.
    await env.DB.prepare("DELETE FROM rejections").run();
    await Promise.all(Array.from({ length: 150 }, () => authenticateKey(E, "Bearer x", "198.51.100.200").catch(() => {})));
    expect(await count("198.51.100.200")).toBe(REJECTIONS_PER_IP_PER_MINUTE);
    // Growth guard: at 8 GB nothing is recorded, the request is still refused.
    await env.DB.prepare("UPDATE settings SET db_size_bytes_last = ?1").bind(8 * 1024 ** 3).run();
    await expect(authenticateKey(E, "Bearer x", "203.0.113.1")).rejects.toMatchObject({ name: "invalid_api_key" });
    expect(await count("203.0.113.1")).toBe(0);
    await env.DB.prepare("UPDATE settings SET db_size_bytes_last = NULL").run();
  });

  it("rotate with grace keeps the old key until grace_until; zero grace revokes it now; revoked use is audited", async () => {
    const { app, key } = await appWithKey();
    const keyId = (await env.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(app.id).first<{ id: string }>())!.id;
    expect((await dash("POST", `/api/apps/${app.id}/keys/${keyId}/rotate`, { grace_hours: 100 })).status).toBe(422);
    expect((await dash("POST", `/api/apps/${app.id}/keys/${keyId}/rotate`, {})).status).toBe(422);
    let r = await dash("POST", `/api/apps/${app.id}/keys/${keyId}/rotate`, { grace_hours: 2 });
    expect(r.status).toBe(201);
    expect(r.body.old).toMatchObject({ id: keyId, state: "grace" });
    expect(new Date(r.body.old.grace_until).getTime() - Date.now()).toBeGreaterThan(1.9 * 3_600_000);
    const newKey = r.body.key as string;
    expect((await authenticateKey(E, `Bearer ${key}`, IP)).key.state).toBe("grace");
    expect((await authenticateKey(E, `Bearer ${newKey}`, IP)).key.state).toBe("active");
    // Grace over: refused, audited, rejected.
    await env.DB.prepare("UPDATE keys SET grace_until = ?2 WHERE id = ?1").bind(keyId, new Date(Date.now() - 1000).toISOString()).run();
    await expect(authenticateKey(E, `Bearer ${key}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    expect((await env.DB.prepare("SELECT action, target FROM audit WHERE action = 'revoked_key_used'").first())).toEqual({ action: "revoked_key_used", target: app.id });
    expect((await env.DB.prepare("SELECT detail FROM rejections ORDER BY created_at DESC, id DESC").first())).toEqual({ detail: "grace period over" });
    // One revoked use costs one slot of the bound, not two.
    expect((await env.DB.prepare("SELECT count(*) AS n FROM rejections WHERE request_ip = ?1").bind(IP).first<{ n: number }>())?.n).toBe(1);
    // An expired-grace key cannot be rotated back to life.
    expect((await dash("POST", `/api/apps/${app.id}/keys/${keyId}/rotate`, { grace_hours: 72 })).body.name).toBe("key_revoked");
    expect((await dash("GET", `/api/apps/${app.id}`)).body.keys.find((k: any) => k.id === keyId)).toMatchObject({ state: "revoked", revoked_at: (await env.DB.prepare("SELECT grace_until FROM keys WHERE id = ?1").bind(keyId).first<any>()).grace_until }); // shown as what it is; the row still says grace
    expect((await env.DB.prepare("SELECT state FROM keys WHERE id = ?1").bind(keyId).first<any>()).state).toBe("grace");
    // Zero grace on the new key: revoked immediately, third key works.
    const newId = r.body.row.id as string;
    r = await dash("POST", `/api/apps/${app.id}/keys/${newId}/rotate`, { grace_hours: 0 });
    expect(r.body.old).toMatchObject({ id: newId, state: "revoked" });
    await expect(authenticateKey(E, `Bearer ${newKey}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    expect((await authenticateKey(E, `Bearer ${r.body.key}`, IP)).key.state).toBe("active");
    expect((await dash("POST", `/api/apps/${app.id}/keys/${newId}/rotate`, { grace_hours: 1 })).body.name).toBe("key_revoked");
  });

  it("revoke says whether other live keys remain; a new key is the way back", async () => {
    const { app, key } = await appWithKey();
    const k1 = (await env.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(app.id).first<{ id: string }>())!.id;
    const second = await dash("POST", `/api/apps/${app.id}/keys`);
    expect(second.status).toBe(201);
    let r = await dash("POST", `/api/apps/${app.id}/keys/${k1}/revoke`);
    expect(r.body).toMatchObject({ row: { id: k1, state: "revoked" }, other_active_keys: 1 });
    await expect(authenticateKey(E, `Bearer ${key}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    r = await dash("POST", `/api/apps/${app.id}/keys/${second.body.row.id}/revoke`);
    expect(r.body.other_active_keys).toBe(0);
    expect((await dash("POST", `/api/apps/${app.id}/keys/${k1}/revoke`)).body.row.state).toBe("revoked");
    expect((await dash("POST", `/api/apps/${app.id}/keys/key_nope/revoke`)).status).toBe(404);
    expect((await authenticateKey(E, `Bearer ${(await dash("POST", `/api/apps/${app.id}/keys`)).body.key}`, IP)).app.id).toBe(app.id);
  });

  it("archived app's keys stop authenticating even if a row were left active", async () => {
    const { app, key } = await appWithKey();
    await dash("POST", `/api/apps/${app.id}/archive`);
    await env.DB.prepare("UPDATE keys SET state = 'active' WHERE app_id = ?1").bind(app.id).run();
    await expect(authenticateKey(E, `Bearer ${key}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
    expect((await env.DB.prepare("SELECT detail FROM rejections").first())).toEqual({ detail: "app archived" });
  });

  it("constant-time compare and AES-GCM sealing behave", async () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    const s = await seal(E, "whsec_secret");
    expect(s.ciphertext).not.toContain("whsec");
    expect(await open(E, s)).toBe("whsec_secret");
    const s2 = await seal(E, "whsec_secret");
    expect(s2.iv).not.toBe(s.iv);
    await expect(open(E, { iv: s2.iv, ciphertext: s.ciphertext })).rejects.toBeTruthy();
  });

  it("a key id of another app is 404 and untouched; concurrent rotate and revoke never resurrect a key", async () => {
    const a = await appWithKey();
    const b = (await dash("POST", "/api/apps", { name: "other", grants: ["dom_a"] })).body as { app: { id: string }; key: string };
    const keyA = (await env.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(a.app.id).first<{ id: string }>())!.id;
    expect((await dash("POST", `/api/apps/${b.app.id}/keys/${keyA}/revoke`)).status).toBe(404);
    expect((await dash("POST", `/api/apps/${b.app.id}/keys/${keyA}/rotate`, { grace_hours: 1 })).status).toBe(404);
    expect((await authenticateKey(E, `Bearer ${a.key}`, IP)).key.state).toBe("active");
    for (let i = 0; i < 5; i++) {
      const fresh = await dash("POST", `/api/apps/${a.app.id}/keys`);
      const id = fresh.body.row.id as string;
      const [rot, rev] = await Promise.all([dash("POST", `/api/apps/${a.app.id}/keys/${id}/rotate`, { grace_hours: 24 }), dash("POST", `/api/apps/${a.app.id}/keys/${id}/revoke`)]);
      expect(rev.status).toBe(200);
      const row = await env.DB.prepare("SELECT state, grace_until FROM keys WHERE id = ?1").bind(id).first<{ state: string; grace_until: string | null }>();
      expect(row?.state).toBe("revoked");
      await expect(authenticateKey(E, `Bearer ${fresh.body.key}`, IP)).rejects.toMatchObject({ name: "invalid_api_key" });
      if (rot.status === 201) expect((await authenticateKey(E, `Bearer ${rot.body.key}`, IP)).key.state).toBe("active");
      else expect(rot.body.name).toBe("key_revoked");
    }
    // Revoke on an archived app is allowed (it only tightens); other mutations are not.
    await dash("POST", `/api/apps/${a.app.id}/archive`);
    expect((await dash("POST", `/api/apps/${a.app.id}/keys/${keyA}/revoke`)).status).toBe(200);
  });
});
