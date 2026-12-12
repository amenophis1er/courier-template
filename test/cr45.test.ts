import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, appWithKey } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { server } from "../src/server";

/** the audit log read back, in Settings › Activity (GET /api/audit) and the owner MCP's search_audit. */
const ORIGIN = "https://courier.example.com";
let appId: string;
let appKey: string;

async function rpc(body: unknown, token: string) {
  const res = await server.request(`${ORIGIN}/mcp/owner`, { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.9" }, body: JSON.stringify(body) }, E);
  return { status: res.status, body: (await res.json()) as any };
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
const mint = async (scope: "read" | "operate", name = `t-${scope}`) => { const r = await dash("POST", "/api/settings/owner-tokens", { name, scope }); expect(r.status).toBe(201); return r.body as { token: { id: string }; secret: string }; };
const row = (id: string, action: string, at: string, actor = OWNER.sub, detail: unknown = null) =>
  E.DB.prepare("INSERT INTO audit (id, actor, action, target, detail_json, ip, created_at) VALUES (?1, ?2, ?3, NULL, ?4, '203.0.113.5', ?5)").bind(id, actor, action, JSON.stringify(detail), at).run();
const audit = async (q = "") => { const r = await dash("GET", `/api/audit${q}`); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body as { entries: any[]; next_cursor: string | null }; };

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake();
  const cf = new FakeCloudflare(); onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2 WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
  ({ app: { id: appId }, key: appKey } = await appWithKey({ name: "shop" }));
});

describe("GET /api/audit (Settings › Activity)", () => {
  it("lists what happened newest first, with a plain label and who did it", async () => {
    expect((await dash("POST", `/api/apps/${appId}/pause`, { reason: "maintenance" })).status).toBe(200);
    const { entries } = await audit();
    expect(entries[0]).toMatchObject({ action: "app.pause", label: "Paused an app", actor_kind: "owner", actor_name: "You", target: appId, target_name: "shop", detail: { reason: "maintenance" } });
    const create = entries.find((e) => e.action === "app.create");
    expect(create).toMatchObject({ label: "Created an app", detail: { name: "shop" } });
    expect(entries.indexOf(create)).toBeGreaterThan(0);
  });

  it("filters by group, actor kind, action and time; refuses an unknown group or a bad time", async () => {
    await row("au_1", "passkey.login", "2026-11-01T10:00:00.000Z", OWNER.sub, { name: "Laptop" });
    await row("au_2", "session.once", "2026-11-02T10:00:00.000Z", OWNER.sub, { via: "installer_recovery", hours: 12 });
    await row("au_3", "install.recover", "2026-11-03T10:00:00.000Z", "installer", {});
    const signin = (await audit("?group=signin")).entries.map((e) => e.id);
    expect(signin).toEqual(["au_3", "au_2", "au_1"]);
    expect((await audit("?group=signin&actor=installer")).entries.map((e) => e.id)).toEqual(["au_3"]);
    expect((await audit("?group=signin&actor=owner")).entries.map((e) => e.id)).toEqual(["au_2", "au_1"]);
    expect((await audit("?action=session.once")).entries).toMatchObject([{ id: "au_2", label: "Signed in just this once (Cloudflare)" }]);
    expect((await audit("?group=signin&from=2026-11-02T00:00:00Z&to=2026-11-03T00:00:00Z")).entries.map((e) => e.id)).toEqual(["au_2"]);
    expect((await audit("?group=apps")).entries.every((e) => e.action.startsWith("app.") || e.action.startsWith("key."))).toBe(true);
    expect((await dash("GET", "/api/audit?group=nope")).status).toBe(400);
    expect((await dash("GET", "/api/audit?from=yesterday")).status).toBe(400);
    expect((await dash("GET", "/api/audit?cursor=%%%")).status).toBe(400);
  });

  it("pages with a cursor through rows that share a timestamp, without repeats or gaps", async () => {
    for (let i = 0; i < 5; i++) await row(`au_p${i}`, "passkey.login", "2026-11-05T10:00:00.000Z");
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { entries: any[]; next_cursor: string | null } = await audit(`?group=signin&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(page.entries.length).toBeLessThanOrEqual(2);
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual(["au_p4", "au_p3", "au_p2", "au_p1", "au_p0"]);
  });

  it("never carries a secret: app keys, an agent token's secret, and a webhook URL's path or query", async () => {
    const t = await mint("operate", "ci");
    const k = await dash("POST", `/api/apps/${appId}/keys`, {});
    expect(k.status).toBe(201);
    const newKey = (k.body as { key: string }).key;
    expect(newKey).toBeTruthy();
    expect((await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.com/services/T0/B0/s3cr3tpath?token=s3cr3tquery" })).status).toBe(200);
    const entries = (await audit("?limit=200")).entries;
    const all = JSON.stringify(entries);
    for (const secret of [appKey, newKey, t.secret, "s3cr3tpath", "s3cr3tquery"]) expect(all).not.toContain(secret);
    expect(entries.find((e) => e.action === "app.update").detail.webhook_url).toBe("https://hooks.example.com/…");
    expect(all).toContain("owner_token_create");
  });

  it("names who did it: you, another identity refused at the door, Ownsend itself, the installer", async () => {
    await row("au_o", "app.pause", "2026-11-01T10:00:00.000Z", OWNER.sub);
    await row("au_x", "not_owner", "2026-11-02T10:00:00.000Z", "sub-stranger", { email: "stranger@example.com" });
    await row("au_s", "domain.stage", "2026-11-03T10:00:00.000Z", "system", { stage: "dns_ready", ok: true });
    await row("au_i", "install.recover", "2026-11-04T10:00:00.000Z", "installer", {});
    await row("au_l", "app.pause", "2026-11-05T10:00:00.000Z", "ownerXtoken:abc"); // not an agent: the _ in the LIKE is escaped
    const by = async (actor: string) => (await audit(`?actor=${actor}&from=2026-11-01T00:00:00Z&to=2026-11-06T00:00:00Z`)).entries.map((e) => e.id);
    expect(await by("owner")).toEqual(["au_o"]);
    expect(await by("other")).toEqual(["au_l", "au_x"]);
    expect(await by("system")).toEqual(["au_s"]);
    expect(await by("agent")).toEqual([]);
    const { entries } = await audit("?from=2026-11-01T00:00:00Z&to=2026-11-06T00:00:00Z");
    expect(Object.fromEntries(entries.map((e) => [e.id, e.actor_name]))).toMatchObject({ au_o: "You", au_x: "Another identity", au_s: "Ownsend (automatic)", au_i: "Ownsend's installer", au_l: "Another identity" });
  });

  it("filters by target and names it; refuses an inherited property as a group", async () => {
    await dash("POST", `/api/apps/${appId}/pause`, { reason: "a" });
    const dom = await audit("?target=dom_a");
    expect(dom.entries.every((e) => e.target === "dom_a")).toBe(true);
    const app = await audit(`?target=${appId}`);
    expect(app.entries.length).toBeGreaterThan(0);
    expect(app.entries.every((e) => e.target === appId && e.target_name === "shop")).toBe(true);
    await row("au_d", "domain.update", "2026-11-01T10:00:00.000Z", OWNER.sub);
    await E.DB.prepare("UPDATE audit SET target = 'dom_a' WHERE id = 'au_d'").run();
    expect((await audit("?target=dom_a")).entries).toMatchObject([{ id: "au_d", target_name: "a.example.com" }]);
    for (const g of ["constructor", "toString", "__proto__"]) expect((await dash("GET", `/api/audit?group=${g}`)).status).toBe(400);
  });
});

describe("search_audit (owner MCP)", () => {
  it("a read-only connection can search it; what an agent does is named after its connection", async () => {
    const ro = await mint("read", "watcher");
    const op = await mint("operate", "deploy-bot");
    expect((await call(op.secret, "pause_app", { id: appId, reason: "from the agent" })).body.result.isError).toBe(false);
    const r = await call(ro.secret, "search_audit", { group: "agents" });
    expect(r.body.result.isError, JSON.stringify(r.body)).toBe(false);
    const entries = r.body.result.structuredContent.entries as any[];
    expect(entries[0]).toMatchObject({ action: "app.pause", actor: `owner_token:${op.token.id}`, actor_kind: "agent", actor_name: "deploy-bot (agent, operate)" });
    expect(entries.some((e) => e.action === "owner_token_create")).toBe(true);
    const mine = await call(ro.secret, "search_audit", { actor: `owner_token:${op.token.id}` });
    expect((mine.body.result.structuredContent.entries as any[]).map((e) => e.action)).toEqual(["app.pause"]);
    expect((await call(ro.secret, "search_audit", { group: "nope" })).body.result.isError).toBe(true);
  });

  it("an agent whose connection was removed is still shown, as a removed connection", async () => {
    const op = await mint("operate", "gone-bot");
    await call(op.secret, "pause_app", { id: appId, reason: "x" });
    await E.DB.prepare("DELETE FROM owner_tokens WHERE id = ?1").bind(op.token.id).run();
    const { entries } = await audit("?actor=agent");
    expect(entries[0]).toMatchObject({ action: "app.pause", actor_name: "An agent (connection since removed)" });
  });
});
