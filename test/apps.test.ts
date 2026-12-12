import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { open } from "../src/crypto";
import type { Env } from "../src/env";

beforeEach(async () => {
  await resetDb();
  await seedDomain("dom_a", "a.example.com");
  await seedDomain("dom_b", "b.example.com", false);
});

async function makeApp(name = "shop", grants = ["dom_a"], extra: Record<string, unknown> = {}) {
  const r = await dash("POST", "/api/apps", { name, grants, ...extra });
  expect(r.status).toBe(201);
  return r.body as { app: { id: string }; key: string };
}

describe("apps (screens 4.1 to 4.5, spec §3.3, A3)", () => {
  it("creates an app with grants and reveals its first key once", async () => {
    const { app, key } = await makeApp("shop", ["dom_a"], { default_from: "Shop <no-reply@a.example.com>", description: "The shop" });
    expect(key).toMatch(/^cr_live_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    const d = await dash("GET", `/api/apps/${app.id}`);
    expect(d.status).toBe(200);
    expect(d.body.app).toMatchObject({ name: "shop", state: "active", default_from: "Shop <no-reply@a.example.com>", grants: 1, active_keys: 1, body_retention: 1 });
    expect(d.body.grants.map((g: any) => g.name)).toEqual(["a.example.com"]);
    expect(d.body.keys).toHaveLength(1);
    expect(d.body.keys[0]).not.toHaveProperty("hash");
    expect(d.body.keys[0].prefix).toBe(key.slice(0, 16));
    const audit = await env.DB.prepare("SELECT action, actor FROM audit").all<{ action: string; actor: string }>();
    expect(audit.results).toEqual([{ action: "app.create", actor: OWNER.sub }]);
  });

  it("rejects: no grants, unknown domain, default_from off a granted domain, duplicate or reserved name", async () => {
    expect((await dash("POST", "/api/apps", { name: "x", grants: [] })).body).toMatchObject({ statusCode: 422, name: "validation_error", message: expect.stringContaining("grants") });
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_zzz"] })).body.message).toContain("dom_zzz");
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"], default_from: "me@b.example.com" })).body.message).toContain("b.example.com");
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"], default_from: "me@localhost" })).status).toBe(422);
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"], default_from: "Evil\r\nBcc: x@y.z <no-reply@a.example.com>" })).status).toBe(422);
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"], default_from: "Smith, John <j@a.example.com>" })).status).toBe(422);
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"], default_from: "me@x <j@a.example.com>" })).status).toBe(422);
    await makeApp("shop");
    expect((await dash("POST", "/api/apps", { name: "Shop", grants: ["dom_a"] })).body).toMatchObject({ statusCode: 409, name: "name_taken" });
    expect((await dash("POST", "/api/apps", { name: "courier", grants: ["dom_a"] })).status).toBe(422);
    expect((await dash("POST", "/api/apps", { name: "Ownsend", grants: ["dom_a"] })).status).toBe(422);
    expect((await dash("POST", "/api/apps", "{not json")).body).toMatchObject({ statusCode: 400, name: "invalid_parameter" });
  });

  it("mutations need the dashboard Origin", async () => {
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"] }, { origin: null })).body.name).toBe("bad_origin");
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"] }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"] }, { origin: "http://courier.example.com" })).status).toBe(403);
    expect((await dash("POST", "/api/apps", { name: "x", grants: ["dom_a"] }, { origin: "https://courier.example.com." })).status).toBe(403);
  });

  it("the system app is listed first and cannot be edited, keyed, paused or archived", async () => {
    const list = await dash("GET", "/api/apps");
    expect(list.body.apps[0]).toMatchObject({ id: "app_system", is_system: 1 });
    for (const [m, p, b] of [["PATCH", "", { description: "x" }], ["POST", "/keys", undefined], ["POST", "/pause", { reason: "x" }], ["POST", "/archive", undefined]] as const) {
      const r = await dash(m, `/api/apps/app_system${p}`, b);
      expect(r.body).toMatchObject({ statusCode: 403, name: "system_app" });
    }
  });

  it("settings: budget edit writes today's row in the same batch; clearing it deletes the row", async () => {
    const { app } = await makeApp();
    const day = new Date().toISOString().slice(0, 10);
    let r = await dash("PATCH", `/api/apps/${app.id}`, { daily_budget_recipients: 500, burst_per_minute: 60, body_retention: true, recipient_allow: ["@example.org", "Someone <a@b.co>"] });
    expect(r.status).toBe(200);
    expect(r.body.app).toMatchObject({ daily_budget_recipients: 500, burst_per_minute: 60, body_retention: 1, recipient_allow: ["@example.org", "a@b.co"] });
    expect(await env.DB.prepare("SELECT limit_recipients, used FROM budgets WHERE app_id = ?1 AND day = ?2").bind(app.id, day).first()).toEqual({ limit_recipients: 500, used: 0 });
    await env.DB.prepare("UPDATE budgets SET used = 42 WHERE app_id = ?1").bind(app.id).run();
    r = await dash("PATCH", `/api/apps/${app.id}`, { daily_budget_recipients: 1000 });
    expect(await env.DB.prepare("SELECT limit_recipients, used FROM budgets WHERE app_id = ?1 AND day = ?2").bind(app.id, day).first()).toEqual({ limit_recipients: 1000, used: 42 });
    r = await dash("PATCH", `/api/apps/${app.id}`, { daily_budget_recipients: null });
    expect(r.body.app.daily_budget_recipients).toBeNull();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM budgets WHERE app_id = ?1").bind(app.id).first<{ n: number }>()).toEqual({ n: 0 });
    expect((await dash("PATCH", `/api/apps/${app.id}`, { daily_budget_recipients: 0 })).status).toBe(422);
    expect((await dash("PATCH", `/api/apps/${app.id}`, { recipient_allow: ["not an entry"] })).body.message).toContain("recipient_allow");
    expect((await dash("PATCH", `/api/apps/${app.id}`, { recipient_allow: ["me@localhost"] })).status).toBe(422);
    expect((await dash("PATCH", `/api/apps/${app.id}`, { recipient_allow: ["@Example.ORG."] })).body.app.recipient_allow).toEqual(["@example.org"]);
    expect((await dash("PATCH", `/api/apps/${app.id}`, { description: "d", default_from: "x@a.example.com" })).body.app).toMatchObject({ description: "d", default_from: "x@a.example.com" });
    expect((await dash("PATCH", `/api/apps/${app.id}`, { description: null, default_from: null })).body.app).toMatchObject({ description: null, default_from: null });
    const list = await dash("GET", "/api/apps");
    expect(list.body.apps.find((a: any) => a.id === app.id)).toMatchObject({ grants: 1, active_keys: 1, budget_used_today: null });
    expect((await dash("PATCH", `/api/apps/${app.id}`, {})).status).toBe(422);
    expect((await dash("PATCH", `/api/apps/${app.id}`, { nonsense: 1 })).status).toBe(422);
  });

  it("webhook: setting a URL mints a secret shown once and encrypted at rest; SSRF policy applies; rotate retires the old one", async () => {
    const { app } = await makeApp();
    for (const bad of ["http://hooks.example.com/x", "https://127.0.0.1/x", "https://[::1]/x", "https://localhost/x", "https://localhost./x", "https://localhost../x", "https://a..example.com/x", "https://a.internal/x", "https://a.internal./x", "https://A.LOCAL/x", "https://x.in-addr.arpa/x", "https://user:pw@hooks.example.com/x", "https://courier.example.com/app/api/x", "https://courier.example.com./x", "https://COURIER.example.com:8443/x", "nope"]) {
      const r = await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: bad });
      expect(r.status, bad).toBe(422);
    }
    let r = await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: "https://hooks.example.com/courier" });
    expect(r.status).toBe(200);
    expect(r.body.webhook_secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(r.body.app.webhook_state).toBe("active");
    const stored = await env.DB.prepare("SELECT ciphertext, iv, state FROM webhook_secrets WHERE app_id = ?1").bind(app.id).all<{ ciphertext: string; iv: string; state: string }>();
    expect(stored.results).toHaveLength(1);
    expect(stored.results[0].state).toBe("active");
    expect(stored.results[0].ciphertext).not.toContain(r.body.webhook_secret.slice(6, 20));
    expect(await open(env as Env, stored.results[0])).toBe(r.body.webhook_secret);
    expect((await env.DB.prepare("SELECT detail_json FROM audit WHERE action = 'app.update' ORDER BY created_at DESC").first<{ detail_json: string }>())!.detail_json).toContain("webhook_secret");
    // Changing the URL keeps the secret.
    r = await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: "https://hooks.example.com/courier2" });
    expect(r.body.webhook_secret).toBeUndefined();
    // Rotate: new active, old retiring 24 h; a second rotate is refused with the date.
    r = await dash("POST", `/api/apps/${app.id}/webhook/rotate`);
    expect(r.status).toBe(200);
    expect(r.body.secret).toMatch(/^whsec_/);
    const d = await dash("GET", `/api/apps/${app.id}`);
    expect(d.body.webhook.secrets.map((s: any) => s.state).sort()).toEqual(["active", "retiring"]);
    r = await dash("POST", `/api/apps/${app.id}/webhook/rotate`);
    expect(r.body).toMatchObject({ statusCode: 409, name: "secret_retiring" });
    expect(r.body.message).toContain(d.body.webhook.secrets.find((s: any) => s.state === "retiring").retire_at);
    // Clearing the URL turns the webhook off and drops the secrets.
    r = await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: null });
    expect(r.body.app).toMatchObject({ webhook_url: null, webhook_state: "off" });
    expect((await env.DB.prepare("SELECT count(*) AS n FROM webhook_secrets").first<{ n: number }>())?.n).toBe(0);
  });

  it("grants: impact names the default from and recent sends; removing the last grant pauses the app; resume needs a grant", async () => {
    const { app } = await makeApp("shop", ["dom_a"], { default_from: "x@a.example.com" });
    await env.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, state, created_at, updated_at) VALUES ('em_1', ?1, 'dom_a', 'x@a.example.com', 's', 1, 'sent', ?2, ?2)").bind(app.id, new Date().toISOString()).run();
    let r = await dash("GET", `/api/apps/${app.id}/grants/dom_a/impact`);
    expect(r.body).toEqual({ domain: "a.example.com", default_from_uses_domain: true, recent_sends_30d: 1, is_last_grant: true });
    r = await dash("POST", `/api/apps/${app.id}/grants`, { domain_id: "dom_b" });
    expect(r.body.grants.map((g: any) => [g.name, g.sendable])).toEqual([["a.example.com", true], ["b.example.com", false]]);
    r = await dash("DELETE", `/api/apps/${app.id}/grants/dom_a`);
    expect(r.body.app).toMatchObject({ state: "active", default_from: null });
    r = await dash("DELETE", `/api/apps/${app.id}/grants/dom_b`);
    expect(r.body.app).toMatchObject({ state: "paused", paused_reason: "no_grants" });
    expect(r.body.impact.is_last_grant).toBe(true);
    expect((await dash("POST", `/api/apps/${app.id}/resume`)).body.name).toBe("no_grants");
    await dash("POST", `/api/apps/${app.id}/grants`, { domain_id: "dom_a" });
    expect((await dash("POST", `/api/apps/${app.id}/resume`)).body.app.state).toBe("active");
    expect((await dash("DELETE", `/api/apps/${app.id}/grants/dom_zzz`)).status).toBe(404);
  });

  it("pause records the reason; archived apps are read-only; archive cascades per A3 and unarchive restores grants and rules but not keys", async () => {
    const { app } = await makeApp();
    await env.DB.prepare("INSERT INTO rules (id, domain_id, position, name, match_type, match_value, action, action_app_id, created_at, updated_at) VALUES ('rule_1', 'dom_a', 1, 'orders', 'exact', 'orders', 'webhook', ?1, ?2, ?2)").bind(app.id, new Date().toISOString()).run();
    let r = await dash("POST", `/api/apps/${app.id}/pause`, { reason: "Investigating bounces" });
    expect(r.body.app).toMatchObject({ state: "paused", paused_reason: "Investigating bounces" });
    const plan = await dash("GET", `/api/apps/${app.id}/archive`);
    expect(plan.body).toEqual({ keys: [expect.stringMatching(/^cr_live_/)], grants: ["a.example.com"], rules: [{ id: "rule_1", name: "orders" }] });
    r = await dash("POST", `/api/apps/${app.id}/archive`);
    expect(r.status).toBe(200);
    expect(r.body.app.archived_at).toBeTruthy();
    expect((await env.DB.prepare("SELECT state FROM keys WHERE app_id = ?1").bind(app.id).first())).toEqual({ state: "revoked" });
    expect((await env.DB.prepare("SELECT count(*) AS n FROM grants WHERE app_id = ?1").bind(app.id).first<{ n: number }>())?.n).toBe(0);
    expect(await env.DB.prepare("SELECT enabled, disabled_reason FROM rules WHERE id = 'rule_1'").first()).toEqual({ enabled: 0, disabled_reason: "app_archived" });
    expect((await dash("GET", "/api/apps")).body.apps.map((a: any) => a.id)).toEqual(["app_system"]);
    expect((await dash("GET", "/api/apps?archived=1")).body.apps.map((a: any) => a.id)).toContain(app.id);
    expect((await dash("PATCH", `/api/apps/${app.id}`, { description: "x" })).body.name).toBe("app_archived");
    expect((await dash("POST", `/api/apps/${app.id}/keys`)).body.name).toBe("app_archived");
    r = await dash("POST", `/api/apps/${app.id}/unarchive`);
    expect(r.body.app.archived_at).toBeNull();
    const d = await dash("GET", `/api/apps/${app.id}`);
    expect(d.body.grants.map((g: any) => g.id)).toEqual(["dom_a"]);
    expect(d.body.rules).toEqual([{ id: "rule_1", name: "orders", domain: "a.example.com", enabled: 1 }]);
    expect(d.body.keys.map((k: any) => k.state)).toEqual(["revoked"]);
    expect(d.body.app.active_keys).toBe(0);
    expect((await dash("POST", `/api/apps/${app.id}/unarchive`)).body.name).toBe("not_archived");
  });

  it("unknown app and unknown routes are 404 with the error shape", async () => {
    expect((await dash("GET", "/api/apps/app_nope")).body).toMatchObject({ statusCode: 404, name: "not_found" });
    expect((await dash("GET", "/api/nothing")).body).toMatchObject({ statusCode: 404, name: "not_found" });
  });

  it("every mutation leaves exactly one audit row, written in the same batch", async () => {
    const { app } = await makeApp();
    const keyId = (await env.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(app.id).first<{ id: string }>())!.id;
    await dash("PATCH", `/api/apps/${app.id}`, { description: "d", webhook_url: "https://hooks.example.com/x" });
    await dash("POST", `/api/apps/${app.id}/webhook/rotate`);
    await dash("POST", `/api/apps/${app.id}/pause`, { reason: "r" });
    await dash("POST", `/api/apps/${app.id}/resume`);
    await dash("POST", `/api/apps/${app.id}/grants`, { domain_id: "dom_b" });
    await dash("DELETE", `/api/apps/${app.id}/grants/dom_b`);
    const k2 = await dash("POST", `/api/apps/${app.id}/keys`);
    await dash("POST", `/api/apps/${app.id}/keys/${k2.body.row.id}/rotate`, { grace_hours: 1 });
    await dash("POST", `/api/apps/${app.id}/keys/${keyId}/revoke`);
    await dash("POST", `/api/apps/${app.id}/archive`);
    await dash("POST", `/api/apps/${app.id}/unarchive`);
    const audit = await env.DB.prepare("SELECT action, target, actor, ip FROM audit ORDER BY rowid").all<{ action: string; target: string; actor: string; ip: string }>();
    expect(audit.results.map((a) => a.action)).toEqual(["app.create", "app.update", "app.webhook_secret.rotate", "app.pause", "app.resume", "app.grant.add", "app.grant.remove", "key.create", "key.rotate", "key.revoke", "app.archive", "app.unarchive"]);
    expect(audit.results.every((a) => a.target === app.id && a.actor === OWNER.sub && a.ip === "203.0.113.9")).toBe(true);
    // A refused mutation writes no audit row.
    const before = audit.results.length;
    await dash("POST", `/api/apps/${app.id}/keys/key_nope/revoke`);
    await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: "http://x" });
    // workers.dev is refused up front: Cloudflare blocks Worker-to-Worker calls there (error 1042).
    const wd = await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: "https://hook.someone.workers.dev/" });
    expect(wd.status).toBe(422); expect(JSON.stringify(wd.body)).toContain("1042");
    expect((await env.DB.prepare("SELECT count(*) AS n FROM audit").first<{ n: number }>())?.n).toBe(before);
  });

  it("concurrent removals of the last two grants still pause the app; the same grant twice is grant_gone", async () => {
    const { app } = await makeApp("shop", ["dom_a", "dom_b"]);
    const [a, b] = await Promise.all([dash("DELETE", `/api/apps/${app.id}/grants/dom_a`), dash("DELETE", `/api/apps/${app.id}/grants/dom_b`)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const d = await dash("GET", `/api/apps/${app.id}`);
    expect(d.body.app).toMatchObject({ state: "paused", paused_reason: "no_grants", grants: 0 });
    await dash("POST", `/api/apps/${app.id}/grants`, { domain_id: "dom_a" });
    const [c, e] = await Promise.all([dash("DELETE", `/api/apps/${app.id}/grants/dom_a`), dash("DELETE", `/api/apps/${app.id}/grants/dom_a`)]);
    expect([c.status, e.status].sort()).toEqual([200, 409]);
    expect([c.body, e.body].find((x) => x.statusCode === 409).name).toBe("grant_gone");
    // Refused mutations leave no audit row: create, remove, remove, add, remove = 5 rows.
    expect((await env.DB.prepare("SELECT count(*) AS n FROM audit").first<{ n: number }>())?.n).toBe(5);
  });

  it("concurrent creates of the same name (any case) yield one app and one name_taken", async () => {
    const rs = await Promise.all([dash("POST", "/api/apps", { name: "Shop", grants: ["dom_a"] }), dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] }), dash("POST", "/api/apps", { name: "SHOP", grants: ["dom_a"] })]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.name === "name_taken")).toBe(true);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM apps WHERE lower(name) = 'shop'").first<{ n: number }>())?.n).toBe(1);
  });

  it("concurrent webhook secret rotations keep exactly one retiring secret inside its window and one active", async () => {
    const { app } = await makeApp();
    const first = await dash("PATCH", `/api/apps/${app.id}`, { webhook_url: "https://hooks.example.com/x" });
    const rs = await Promise.all([dash("POST", `/api/apps/${app.id}/webhook/rotate`), dash("POST", `/api/apps/${app.id}/webhook/rotate`), dash("POST", `/api/apps/${app.id}/webhook/rotate`)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const rows = await env.DB.prepare("SELECT ciphertext, iv, state FROM webhook_secrets WHERE app_id = ?1").bind(app.id).all<{ ciphertext: string; iv: string; state: string }>();
    expect(rows.results.map((r) => r.state).sort()).toEqual(["active", "retiring"]);
    // The original secret is the retiring one, and the winner's new secret is the active one.
    const plain = await Promise.all(rows.results.map((r) => open(env as Env, r)));
    expect(plain).toContain(first.body.webhook_secret);
    expect(plain).toContain(rs.find((r) => r.status === 200)!.body.secret);
    // Two first-time URL sets mint one secret, not two.
    const { app: app2 } = await makeApp("two");
    const ps = await Promise.all([dash("PATCH", `/api/apps/${app2.id}`, { webhook_url: "https://hooks.example.com/a" }), dash("PATCH", `/api/apps/${app2.id}`, { webhook_url: "https://hooks.example.com/b" })]);
    expect(ps.filter((p) => p.body.webhook_secret).length).toBe(1);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM webhook_secrets WHERE app_id = ?1").bind(app2.id).first<{ n: number }>())?.n).toBe(1);
    // Rotate with no URL is refused.
    expect((await dash("POST", `/api/apps/${(await makeApp("three")).app.id}/webhook/rotate`)).body.name).toBe("no_webhook");
  });

  it("a PATCH racing an archive cannot leave live settings on an archived app", async () => {
    const { app } = await makeApp();
    const rs = await Promise.all([dash("POST", `/api/apps/${app.id}/archive`), dash("PATCH", `/api/apps/${app.id}`, { webhook_url: "https://hooks.example.com/x", daily_budget_recipients: 100 }), dash("POST", `/api/apps/${app.id}/keys`), dash("POST", `/api/apps/${app.id}/grants`, { domain_id: "dom_b" })]);
    expect(rs[0].status).toBe(200);
    const d = await dash("GET", `/api/apps/${app.id}`);
    const archivedWon = rs[1].status !== 200;
    if (archivedWon) {
      expect(rs[1].body.name).toBe("app_archived");
      expect(d.body.app.webhook_url).toBeNull();
      expect((await env.DB.prepare("SELECT count(*) AS n FROM webhook_secrets WHERE app_id = ?1").bind(app.id).first<{ n: number }>())?.n).toBe(0);
    }
    // Whatever the order, no live key and no grant survive an archive.
    expect(d.body.keys.every((k: any) => k.state === "revoked")).toBe(true);
    expect(d.body.grants).toEqual([]);
    // Deterministic version of the race: archive first, then the same PATCH; no side rows and no audit row for it.
    const { app: app2 } = await makeApp("two");
    await dash("POST", `/api/apps/${app2.id}/archive`);
    await env.DB.prepare("UPDATE apps SET archived_at = archived_at WHERE id = ?1").bind(app2.id).run();
    const { updateApp } = await import("../src/apps");
    // Bypass requireMutable's pre-read by calling the service with a stale app view: emulate by clearing archived_at in the pre-read only.
    await env.DB.prepare("UPDATE apps SET archived_at = NULL WHERE id = ?1").bind(app2.id).run();
    const origPrepare = env.DB.prepare.bind(env.DB);
    let armed = true;
    (env.DB as any).prepare = (q: string) => {
      const st = origPrepare(q);
      if (armed && /^UPDATE apps SET /.test(q) && q.includes("archived_at IS NULL")) { armed = false; env.DB.prepare("UPDATE apps SET archived_at = '2026-01-01T00:00:00Z' WHERE id = ?1").bind(app2.id).run(); }
      return st;
    };
    try {
      await expect(updateApp(env as Env, app2.id, { webhook_url: "https://hooks.example.com/x", daily_budget_recipients: 50 }, { sub: "owner", ip: "" })).rejects.toMatchObject({ name: "app_archived" });
    } finally { (env.DB as any).prepare = origPrepare; }
    expect((await env.DB.prepare("SELECT count(*) AS n FROM webhook_secrets WHERE app_id = ?1").bind(app2.id).first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM budgets WHERE app_id = ?1").bind(app2.id).first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM audit WHERE target = ?1 AND action = 'app.update'").bind(app2.id).first<{ n: number }>())?.n).toBe(0);
  });

  it("unarchive with its domain removed restores nothing, pauses the app and clears the default from", async () => {
    const { app } = await makeApp("shop", ["dom_a"], { default_from: "x@a.example.com" });
    await env.DB.prepare("INSERT INTO rules (id, domain_id, position, name, match_type, match_value, action, action_app_id, created_at, updated_at) VALUES ('rule_1', 'dom_a', 1, 'orders', 'exact', 'orders', 'webhook', ?1, ?2, ?2)").bind(app.id, new Date().toISOString()).run();
    await dash("POST", `/api/apps/${app.id}/archive`);
    await env.DB.prepare("UPDATE domains SET removed_at = ?1 WHERE id = 'dom_a'").bind(new Date().toISOString()).run();
    const r = await dash("POST", `/api/apps/${app.id}/unarchive`);
    expect(r.body.app).toMatchObject({ archived_at: null, state: "paused", paused_reason: "no_grants", default_from: null });
    expect((await dash("GET", `/api/apps/${app.id}`)).body.grants).toEqual([]);
    expect(await env.DB.prepare("SELECT enabled FROM rules WHERE id = 'rule_1'").first()).toEqual({ enabled: 0 });
    expect((await dash("POST", `/api/apps/${app.id}/grants`, { domain_id: "dom_a" })).status).toBe(422);
  });
});
