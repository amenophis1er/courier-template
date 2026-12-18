import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, appWithKey } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { server } from "../src/server";
import { READ_TOOLS, OPERATE_TOOLS } from "../src/mcp-owner";
import { CODE_TTL_MS, REFRESH_GRACE_MS } from "../src/oauth";
import { IDLE_MS } from "../src/ownertokens";

/** (owner side): owner tokens, the owner MCP server at POST /mcp/owner and the OAuth flow MCP clients use. */
const ORIGIN = "https://ownsend.example.com";
let appId: string;

async function raw(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  const res = await server.request(`${ORIGIN}${path}`, { ...init, headers: { "CF-Connecting-IP": "198.51.100.9", ...(init.headers ?? {}) } }, E);
  const text = await res.text();
  let body: any = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}
async function rpc(body: unknown, token: string | null, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { "content-type": "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  return raw("/mcp/owner", { method: "POST", headers: h, body: JSON.stringify(body) });
}
const call = (token: string | null, name: string, args: Record<string, unknown> = {}) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
const mint = async (scope: "read" | "operate", name = `t-${scope}`) => { const r = await dash("POST", "/api/settings/owner-tokens", { name, scope }); expect(r.status).toBe(201); return r.body as { token: any; secret: string }; };
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const s256 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))));
const verifier = "v".repeat(43) + "0123";

/** The whole client-side flow: register, authorize (consent as the owner), exchange. */
async function oauthConnect(opts: { scope?: string; approve?: boolean; redirect?: string; name?: string } = {}) {
  const redirect = opts.redirect ?? "http://127.0.0.1:43123/callback";
  const reg = await raw("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: opts.name ?? "Claude Code (ownsend)", redirect_uris: ["http://127.0.0.1/callback"] }) });
  expect(reg.status).toBe(201);
  const client_id = reg.body.client_id as string;
  const params = { response_type: "code", client_id, redirect_uri: redirect, code_challenge: await s256(verifier), code_challenge_method: "S256", state: "xyz", scope: opts.scope ?? "ownsend.read" };
  const consent = await dash("POST", "/api/oauth/consent", { params, approve: opts.approve ?? true, scope: opts.scope?.includes("operate") ? "operate" : "read" });
  expect(consent.status).toBe(200);
  const to = new URL(consent.body.redirect);
  return { client_id, redirect, to, params };
}
async function exchange(client_id: string, redirect: string, code: string, v = verifier) {
  return raw("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: v, client_id, redirect_uri: redirect }).toString() });
}

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  await E.KV.delete("oauth:reg:198.51.100.9");
  resetFake();
  const cf = new FakeCloudflare(); onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2 WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
  ({ app: { id: appId } } = await appWithKey({ name: "shop" }));
});

describe("owner tokens (Settings)", () => {
  it("mints a token shown once, lists it by prefix only, revokes it, and refuses an app key or garbage on /mcp/owner", async () => {
    const { token, secret } = await mint("read", "laptop");
    expect(secret.startsWith("os_owner_")).toBe(true);
    expect(token).toMatchObject({ name: "laptop", scope: "read", kind: "manual", state: "active" });
    expect(secret.startsWith(`${token.prefix}_`)).toBe(true);
    const list = await dash("GET", "/api/settings/owner-tokens");
    expect(list.body.tokens).toHaveLength(1);
    expect(JSON.stringify(list.body.tokens)).not.toContain(secret.slice(-20));
    const row = await E.DB.prepare("SELECT hash FROM owner_tokens").first<any>();
    expect(row.hash).not.toContain(secret.slice(-20));

    // Works, then revoked.
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, secret)).status).toBe(200);
    const rv = await dash("POST", `/api/settings/owner-tokens/${token.id}/revoke`);
    expect(rv.status).toBe(200); expect(rv.body.token.state).toBe("revoked");
    const after = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, secret);
    expect(after.status).toBe(401);
    expect(after.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/owner", error="invalid_token"`);
    // Revoke is idempotent and audited.
    expect((await dash("POST", `/api/settings/owner-tokens/${token.id}/revoke`)).status).toBe(200);
    const audit = await E.DB.prepare("SELECT action FROM audit WHERE target = ?1 ORDER BY created_at").bind(token.id).all<any>();
    expect(audit.results.map((a) => a.action)).toEqual(["owner_token_create", "owner_token_revoke"]);

    // An app key is not an owner token; neither is a random string; no token says where to get one.
    const { key } = await appWithKey({ name: "other" });
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, key)).status).toBe(401);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "os_owner_deadbeef_nope")).status).toBe(401);
    const none = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, null);
    expect(none.status).toBe(401); expect(none.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/owner"`);
    // Origin: another site is refused on every method, before auth; our own and loopback pass.
    const { secret: s2 } = await mint("read");
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, s2, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, s2, { Origin: "http://ownsend.example.com" })).status).toBe(403); // scheme counts
    expect((await raw("/mcp/owner", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, s2, { Origin: ORIGIN })).status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, s2, { Origin: "http://localhost:3000" })).status).toBe(200);
    // Validation.
    expect((await dash("POST", "/api/settings/owner-tokens", { name: "x", scope: "admin" })).status).toBe(422);
    expect((await dash("POST", "/api/settings/owner-tokens", { scope: "read" })).status).toBe(422);
    expect((await dash("POST", "/api/settings/owner-tokens/ot_nope/revoke")).status).toBe(404);
  });

  it("a connection idle for 90 days has ended; use within the window refreshes last_used_at (throttled)", async () => {
    const { token, secret } = await mint("read");
    const old = new Date(Date.now() - IDLE_MS - 60_000).toISOString();
    await E.DB.prepare("UPDATE owner_tokens SET created_at = ?1 WHERE id = ?2").bind(old, token.id).run();
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, secret)).status).toBe(401);
    const recent = new Date(Date.now() - 60_000).toISOString();
    await E.DB.prepare("UPDATE owner_tokens SET created_at = ?1, last_used_at = ?1 WHERE id = ?2").bind(recent, token.id).run();
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, secret)).status).toBe(200);
    expect((await E.DB.prepare("SELECT last_used_at FROM owner_tokens WHERE id = ?1").bind(token.id).first<any>()).last_used_at).toBe(recent); // within 5 min: no write
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    await E.DB.prepare("UPDATE owner_tokens SET last_used_at = ?1 WHERE id = ?2").bind(stale, token.id).run();
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, secret)).status).toBe(200);
    expect((await E.DB.prepare("SELECT last_used_at FROM owner_tokens WHERE id = ?1").bind(token.id).first<any>()).last_used_at).not.toBe(stale);
  });
});

describe("owner MCP server", () => {
  it("lists read tools for a read token and both sets for operate; a read token's operate call is a 403 tool error", async () => {
    const r = await mint("read"); const o = await mint("operate");
    const lr = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, r.secret);
    expect(lr.body.result.tools.map((t: any) => t.name)).toEqual(READ_TOOLS.map((t) => t.name));
    const lo = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, o.secret);
    expect(lo.body.result.tools.map((t: any) => t.name)).toEqual([...READ_TOOLS, ...OPERATE_TOOLS].map((t) => t.name));
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, r.secret);
    expect(init.body.result.serverInfo.name).toBe("ownsend-owner");
    expect(init.body.result.instructions).toContain("read-only");
    // Read token on an operate tool: not a protocol error, a tool error the agent can relay.
    const denied = await call(r.secret, "pause_app", { id: appId, reason: "x" });
    expect(denied.status).toBe(200); expect(denied.body.result.isError).toBe(true);
    expect(denied.body.result.structuredContent.error.name).toBe("scope_insufficient");
    expect((await E.DB.prepare("SELECT state FROM apps WHERE id = ?1").bind(appId).first<any>()).state).toBe("active");
    // A tool that does not exist at all is a protocol error.
    expect((await call(r.secret, "no_such_tool")).body.error.code).toBe(-32602);
  });

  it("read tools mirror the dashboard: overview, apps, domains, log search with validation, suppressions, alerts", async () => {
    const { secret } = await mint("read");
    const ov = await call(secret, "overview"); expect(ov.body.result.isError).toBe(false); expect(ov.body.result.structuredContent).toHaveProperty("needs_attention");
    const apps = await call(secret, "list_apps"); expect(apps.body.result.structuredContent.apps.map((a: any) => a.id)).toContain(appId);
    const app = await call(secret, "get_app", { id: appId }); expect(JSON.stringify(app.body.result.structuredContent)).toContain(appId);
    expect((await call(secret, "get_app", { id: "app_nope" })).body.result.structuredContent.error.name).toBe("not_found");
    const zones = await call(secret, "list_zones"); expect(zones.body.result.structuredContent.zones.map((z: any) => z.name)).toContain("example.com");
    const doms = await call(secret, "list_domains"); expect(doms.body.result.structuredContent.domains.map((d: any) => d.id)).toEqual(["dom_a"]);
    const log = await call(secret, "search_log", { direction: "out", limit: 10 }); expect(log.body.result.isError).toBe(false); expect(log.body.result.structuredContent).toHaveProperty("rows");
    expect((await call(secret, "search_log", { direction: "sideways" })).body.result.structuredContent.error.name).toBe("invalid_parameter");
    expect((await call(secret, "search_log", { limit: 0 })).body.result.structuredContent.error.name).toBe("invalid_parameter");
    expect((await call(secret, "search_log", { limit: 1.5 })).body.result.structuredContent.error.name).toBe("invalid_parameter");
    expect((await call(secret, "search_log", { app: "not-a-list" })).body.result.structuredContent.error.name).toBe("invalid_parameter");
    const sup = await call(secret, "list_suppressions"); expect(sup.body.result.isError).toBe(false);
    const al = await call(secret, "list_alerts"); expect(al.body.result.structuredContent).toHaveProperty("alerts");
    expect((await call(secret, "list_deliveries", { app_id: "app_nope" })).body.result.structuredContent.error.name).toBe("not_found");
    expect((await call(secret, "list_deliveries", { app_id: appId, state: ["flying"] })).body.result.structuredContent.error.name).toBe("invalid_parameter");
    const del = await call(secret, "list_deliveries", { app_id: appId }); expect(del.body.result.isError).toBe(false);
    expect((await call(secret, "get_email", { id: "em_nope" })).body.result.structuredContent.error.name).toBe("not_found");
  });

  it("operate tools act as the connection and are audited as owner_token:<id>", async () => {
    const { token, secret } = await mint("operate");
    const p = await call(secret, "pause_app", { id: appId, reason: "Spam complaints" });
    expect(p.body.result.isError).toBe(false); expect(p.body.result.structuredContent.app.state).toBe("paused");
    expect((await call(secret, "pause_app", { id: appId, reason: "x".repeat(300) })).body.result.structuredContent.error.name).toBe("invalid_parameter");
    const r = await call(secret, "resume_app", { id: appId }); expect(r.body.result.structuredContent.app.state).toBe("active");
    const audit = await E.DB.prepare("SELECT actor, action FROM audit WHERE target = ?1 AND action IN ('app.pause','app.resume') ORDER BY created_at").bind(appId).all<any>();
    expect(audit.results.length).toBeGreaterThanOrEqual(2);
    for (const a of audit.results) expect(a.actor).toBe(`owner_token:${token.id}`);
    const s = await call(secret, "add_suppression", { address: "bad@example.net" });
    expect(s.body.result.isError).toBe(false); const sid = s.body.result.structuredContent.suppression.id;
    expect((await call(secret, "add_suppression", { address: "not an address" })).body.result.isError).toBe(true);
    const rm = await call(secret, "remove_suppression", { id: sid }); expect(rm.body.result.isError).toBe(false);
    expect((await call(secret, "acknowledge_alert", { id: "al_nope" })).body.result.structuredContent.error.name).toBe("not_found");
    expect((await call(secret, "replay_delivery", { app_id: appId, delivery_id: "dl_nope" })).body.result.isError).toBe(true);
  });
});

describe("OAuth for MCP clients", () => {
  it("advertises the metadata; registration takes public PKCE clients with https or loopback redirects only", async () => {
    const as = await raw("/.well-known/oauth-authorization-server");
    expect(as.status).toBe(200);
    expect(as.body).toMatchObject({ issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/oauth/authorize`, token_endpoint: `${ORIGIN}/oauth/token`, registration_endpoint: `${ORIGIN}/oauth/register`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    const pr = await raw("/.well-known/oauth-protected-resource/mcp/owner");
    expect(pr.body).toMatchObject({ resource: `${ORIGIN}/mcp/owner`, authorization_servers: [ORIGIN] });
    expect(as.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await raw("/.well-known/oauth-protected-resource/nope")).status).toBe(404);
    expect((await raw("/oauth/authorize?client_id=x", { redirect: "manual" })).status).toBe(302);
    expect((await raw("/oauth/authorize?client_id=x", { redirect: "manual" })).headers.get("Location")).toBe("/app/connect?client_id=x");

    const post = (b: unknown) => raw("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    expect((await post({ redirect_uris: ["http://evil.example/cb"] })).body.error).toBe("invalid_redirect_uri");
    expect((await post({ redirect_uris: ["https://ok.example/cb#frag"] })).body.error).toBe("invalid_redirect_uri");
    expect((await post({ redirect_uris: [] })).body.error).toBe("invalid_client_metadata");
    expect((await post({ redirect_uris: ["https://ok.example/cb"], token_endpoint_auth_method: "client_secret_basic" })).body.error).toBe("invalid_client_metadata");
    expect((await post({ client_name: "Ownsend", redirect_uris: ["https://ok.example/cb"] })).body.error).toBe("invalid_client_metadata");
    expect((await post({ client_name: "Öwnsend official", redirect_uris: ["https://ok.example/cb"] })).body.error).toBe("invalid_client_metadata");
    const ok = await post({ client_name: "Claude Code (ownsend)​", redirect_uris: ["https://ok.example/cb", "http://localhost/cb"] });
    expect(ok.status).toBe(201); expect(ok.body.client_name).toBe("Claude Code (ownsend)"); expect(ok.body.token_endpoint_auth_method).toBe("none");
    const unnamed = await post({ redirect_uris: ["https://ok.example/cb"] }); expect(unnamed.body.client_name).toBe("ok.example");
  });

  it("registration is rate limited per address and capped by pending clients", async () => {
    const post = () => raw("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://ok.example/cb"] }) });
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(201);
    const over = await post(); expect(over.status).toBe(429); expect(over.body.error).toBe("slow_down");
    await E.KV.delete("oauth:reg:198.51.100.9");
    // 500 never-connected clients within a day: registration pauses.
    const now = new Date().toISOString();
    const stmts = []; for (let i = 0; i < 500; i++) stmts.push(E.DB.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?1, 'x', '[]', ?2)").bind(`pend${i}`, now));
    for (let i = 0; i < stmts.length; i += 100) await E.DB.batch(stmts.slice(i, i + 100));
    expect((await post()).status).toBe(503);
  });

  it("consent: the request is validated and shown to the owner, never redirected to on failure; approve yields a one-time code bound to PKCE, client and redirect", async () => {
    const reg = await raw("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Agent", redirect_uris: ["http://127.0.0.1/callback"] }) });
    const client_id = reg.body.client_id;
    const base = { response_type: "code", client_id, redirect_uri: "http://127.0.0.1:5000/callback", code_challenge: await s256(verifier), code_challenge_method: "S256", state: "s1" };
    const req = await dash("GET", `/api/oauth/request?${new URLSearchParams(base)}`);
    expect(req.status).toBe(200); expect(req.body.client).toEqual({ id: client_id, name: "Agent", redirect_host: "127.0.0.1:5000" }); expect(req.body.wants_operate).toBe(false);
    expect((await dash("GET", `/api/oauth/request?${new URLSearchParams({ ...base, client_id: "nope" })}`)).body.name).toBe("oauth_unknown_client");
    expect((await dash("GET", `/api/oauth/request?${new URLSearchParams({ ...base, redirect_uri: "https://evil.example/cb" })}`)).body.name).toBe("oauth_bad_redirect");
    expect((await dash("GET", `/api/oauth/request?${new URLSearchParams({ ...base, code_challenge_method: "plain" })}`)).body.name).toBe("oauth_invalid_request");
    expect((await dash("GET", `/api/oauth/request?${new URLSearchParams({ ...base, resource: "https://other.example/mcp" })}`)).body.name).toBe("oauth_bad_resource");
    // Consent must re-validate: a tampered redirect in the POST is refused (the client's registered loopback URI with another port is fine).
    expect((await dash("POST", "/api/oauth/consent", { params: { ...base, redirect_uri: "https://evil.example/cb" }, approve: true, scope: "read" })).status).toBe(400);
    expect((await dash("POST", "/api/oauth/consent", { params: base, approve: true, scope: "root" })).status).toBe(422);
    expect((await dash("POST", "/api/oauth/consent", { params: base, scope: "read" })).status).toBe(422);
    // Deny: error, no code.
    const deny = await dash("POST", "/api/oauth/consent", { params: base, approve: false, scope: "read" });
    const d = new URL(deny.body.redirect); expect(d.origin + d.pathname).toBe("http://127.0.0.1:5000/callback"); expect(d.searchParams.get("error")).toBe("access_denied"); expect(d.searchParams.get("state")).toBe("s1"); expect(d.searchParams.get("iss")).toBe(ORIGIN); expect(d.searchParams.has("code")).toBe(false);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM oauth_codes").first<any>()).n).toBe(0);
    // Approve.
    const ok = await dash("POST", "/api/oauth/consent", { params: base, approve: true, scope: "operate" });
    const u = new URL(ok.body.redirect); const code = u.searchParams.get("code")!; expect(code.length).toBeGreaterThan(30); expect(u.searchParams.get("state")).toBe("s1");
    expect((await E.DB.prepare("SELECT code_hash FROM oauth_codes").first<any>()).code_hash).not.toBe(code);
    const audit = await E.DB.prepare("SELECT action, actor FROM audit WHERE action LIKE 'oauth_consent_%' ORDER BY created_at").all<any>();
    expect(audit.results.map((a) => a.action)).toEqual(["oauth_consent_deny", "oauth_consent_approve"]); expect(audit.results[0].actor).toBe(OWNER.sub);
    // Loopback: only the port may vary. Credentials, a fragment or another path are refused before anything is sent.
    for (const bad of ["http://user:pw@127.0.0.1:5000/callback", "http://127.0.0.1:5000/callback#f", "http://127.0.0.1:5000/other", "http://localhost:5000/callback", "http://127.0.0.1:5000/callback?x=1"]) {
      expect((await dash("GET", `/api/oauth/request?${new URLSearchParams({ ...base, redirect_uri: bad })}`)).body.name).toBe("oauth_bad_redirect");
    }
    // A code is bound to the redirect URI it was issued for: a fresh code redeemed with another port of the same registered loopback URI fails.
    const other = await dash("POST", "/api/oauth/consent", { params: base, approve: true, scope: "read" });
    const otherCode = new URL(other.body.redirect).searchParams.get("code")!;
    expect((await exchange(client_id, "http://127.0.0.1:5001/callback", otherCode)).body.error).toBe("invalid_grant");
    // Wrong client first (the code is consumed by the attempt), then the right one fails: a code is used once.
    const bad = await exchange("other-client", base.redirect_uri, code);
    expect(bad.status).toBe(400); expect(bad.body.error).toBe("invalid_grant");
    const again = await exchange(client_id, base.redirect_uri, code);
    expect(again.body.error).toBe("invalid_grant"); // a code is used once, even when the first use was wrong
  });

  it("tokens issued before the rename keep working: a cr_owner_ token, a cr_oa_ access token and a cr_or_ refresh token", async () => {
    const hex = async (v: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const manual = `cr_owner_0badc0de_${"Q".repeat(43)}`;
    await E.DB.prepare("INSERT INTO owner_tokens (id, kind, name, prefix, hash, scope, state, created_by, created_at) VALUES ('ot_old', 'manual', 'old', 'cr_owner_0badc0de', ?1, 'read', 'active', ?2, ?3)").bind(await hex(manual), OWNER.sub, new Date().toISOString()).run();
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, manual)).status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, `os${manual.slice(2)}`)).status).toBe(401); // another token, not the same one
    // An OAuth connection whose tokens were issued as cr_oa_ / cr_or_.
    const c = await oauthConnect({ scope: "ownsend.read" });
    const t = await exchange(c.client_id, c.redirect, c.to.searchParams.get("code")!);
    const conn = (await E.DB.prepare("SELECT id FROM owner_tokens WHERE kind = 'oauth'").first<{ id: string }>())!.id;
    const [access, refresh] = [`cr_oa_${"A".repeat(43)}`, `cr_or_${"R".repeat(43)}`]; const now = Date.now();
    await E.DB.batch([
      E.DB.prepare("INSERT INTO oauth_tokens (token_hash, kind, connection_id, expires_at, created_at) VALUES (?1, 'access', ?2, ?3, ?4)").bind(await hex(access), conn, new Date(now + 3600_000).toISOString(), new Date(now).toISOString()),
      E.DB.prepare("INSERT INTO oauth_tokens (token_hash, kind, connection_id, expires_at, created_at) VALUES (?1, 'refresh', ?2, ?3, ?4)").bind(await hex(refresh), conn, new Date(now + 86400_000).toISOString(), new Date(now).toISOString()),
    ]);
    expect(t.status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, access)).status).toBe(200);
    const r = await raw("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: c.client_id }).toString() });
    expect(r.status).toBe(200); expect(r.body.access_token.startsWith("os_oa_")).toBe(true);
  });

  it("the token exchange opens a connection; access tokens work on /mcp/owner with the granted scope; refresh rotates and reuse ends the connection", async () => {
    const { client_id, redirect, to } = await oauthConnect({ scope: "ownsend.read ownsend.operate" });
    const code = to.searchParams.get("code")!;
    expect((await exchange(client_id, redirect, code, "short")).body.error).toBe("invalid_request");
    expect((await exchange(client_id, redirect, code, "w".repeat(50))).body.error).toBe("invalid_grant"); // wrong verifier burns the code
    // Fresh approval for the real exchange.
    const second = await oauthConnect({ scope: "ownsend.read ownsend.operate" });
    const t = await exchange(second.client_id, second.redirect, second.to.searchParams.get("code")!);
    expect(t.status).toBe(200); expect(t.headers.get("Cache-Control")).toBe("no-store");
    expect(t.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "ownsend.read ownsend.operate" });
    expect(t.body.access_token.startsWith("os_oa_")).toBe(true); expect(t.body.refresh_token.startsWith("os_or_")).toBe(true);
    const conn = await E.DB.prepare("SELECT * FROM owner_tokens WHERE kind = 'oauth'").first<any>();
    expect(conn).toMatchObject({ name: "Claude Code (ownsend)", scope: "operate", state: "active", oauth_client_id: second.client_id, created_by: OWNER.sub, hash: null });
    const list = await dash("GET", "/api/settings/owner-tokens"); expect(list.body.tokens.find((x: any) => x.kind === "oauth")).toBeTruthy();

    const tools = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, t.body.access_token);
    expect(tools.status).toBe(200); expect(tools.body.result.tools.map((x: any) => x.name)).toContain("pause_app");
    const p = await call(t.body.access_token, "pause_app", { id: appId, reason: "via oauth" }); expect(p.body.result.structuredContent.app.state).toBe("paused");
    expect((await E.DB.prepare("SELECT actor FROM audit WHERE action = 'app.pause'").first<any>()).actor).toBe(`owner_token:${conn.id}`);

    // Expired access token: 401.
    await E.DB.prepare("UPDATE oauth_tokens SET expires_at = ?1 WHERE kind = 'access'").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, t.body.access_token)).status).toBe(401);
    // Refresh: new pair; the old refresh token is spent. Wrong client_id: refused.
    const form = (b: Record<string, string>) => raw("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b).toString() });
    expect((await form({ grant_type: "refresh_token", refresh_token: t.body.refresh_token, client_id: "other" })).body.error).toBe("invalid_grant");
    // That attempt spent nothing: the right client can still refresh.
    expect((await E.DB.prepare("SELECT used_at FROM oauth_tokens WHERE kind = 'refresh' AND connection_id = ?1").bind(conn.id).first<any>()).used_at).toBeNull();
    const ok2 = await form({ grant_type: "refresh_token", refresh_token: t.body.refresh_token, client_id: second.client_id }); expect(ok2.status).toBe(200);
    expect((await E.DB.prepare("SELECT state FROM owner_tokens WHERE id = ?1").bind(conn.id).first<any>()).state).toBe("active");
    const third = await oauthConnect({ scope: "ownsend.read" });
    const t3 = await exchange(third.client_id, third.redirect, third.to.searchParams.get("code")!);
    const r1 = await form({ grant_type: "refresh_token", refresh_token: t3.body.refresh_token, client_id: third.client_id });
    expect(r1.status).toBe(200); expect(r1.body.scope).toBe("ownsend.read"); expect(r1.body.refresh_token).not.toBe(t3.body.refresh_token);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, r1.body.access_token)).status).toBe(200);
    // Replaying the spent refresh token within the grace is a retry: refused but the connection survives...
    expect((await form({ grant_type: "refresh_token", refresh_token: t3.body.refresh_token, client_id: third.client_id })).body.error).toBe("invalid_grant");
    const conn3 = await E.DB.prepare("SELECT id, state FROM owner_tokens WHERE oauth_client_id = ?1").bind(third.client_id).first<any>(); expect(conn3.state).toBe("active");
    // ...after the grace it is theft: the connection ends and its tokens die.
    await E.DB.prepare("UPDATE oauth_tokens SET used_at = ?1 WHERE kind = 'refresh' AND used_at IS NOT NULL AND connection_id = ?2").bind(new Date(Date.now() - REFRESH_GRACE_MS - 5000).toISOString(), conn3.id).run();
    expect((await form({ grant_type: "refresh_token", refresh_token: t3.body.refresh_token, client_id: third.client_id })).body.error).toBe("invalid_grant");
    expect((await E.DB.prepare("SELECT state FROM owner_tokens WHERE id = ?1").bind(conn3.id).first<any>()).state).toBe("revoked");
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, r1.body.access_token)).status).toBe(401);
    expect((await form({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token, client_id: third.client_id })).body.error).toBe("invalid_grant");
    expect((await form({ grant_type: "password" })).body.error).toBe("unsupported_grant_type");
    // Pruning keeps spent refresh tokens of live connections (reuse evidence) and drops expired unspent ones.
    const fourth = await oauthConnect({ scope: "ownsend.read" });
    const t4 = await exchange(fourth.client_id, fourth.redirect, fourth.to.searchParams.get("code")!);
    const r4 = await form({ grant_type: "refresh_token", refresh_token: t4.body.refresh_token, client_id: fourth.client_id }); expect(r4.status).toBe(200);
    const conn4 = await E.DB.prepare("SELECT id FROM owner_tokens WHERE oauth_client_id = ?1").bind(fourth.client_id).first<any>();
    await E.DB.prepare("UPDATE oauth_tokens SET expires_at = ?1 WHERE connection_id = ?2").bind(new Date(Date.now() - 1000).toISOString(), conn4.id).run();
    const { pruneOAuth } = await import("../src/oauth"); await pruneOAuth(E);
    const left = await E.DB.prepare("SELECT kind, used_at FROM oauth_tokens WHERE connection_id = ?1").bind(conn4.id).all<any>();
    expect(left.results).toHaveLength(1); expect(left.results[0].kind).toBe("refresh"); expect(left.results[0].used_at).not.toBeNull();
    expect((await form({ grant_type: "authorization_code", code: "x", code_verifier: verifier, client_id: "c", redirect_uri: "r", resource: "https://other/mcp" })).body.error).toBe("invalid_target");
  });

  it("a code expires after 10 minutes, dies with the owner's change of identity, and revoking the connection in Settings kills its tokens", async () => {
    const a = await oauthConnect();
    await E.DB.prepare("UPDATE oauth_codes SET expires_at = ?1").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await exchange(a.client_id, a.redirect, a.to.searchParams.get("code")!)).body.error).toBe("invalid_grant");
    expect(CODE_TTL_MS).toBe(600_000);
    const b = await oauthConnect();
    await E.DB.prepare("UPDATE settings SET owner_sub = 'someone-else' WHERE id = 1").run();
    expect((await exchange(b.client_id, b.redirect, b.to.searchParams.get("code")!)).body.error).toBe("invalid_grant");
    await E.DB.prepare("UPDATE settings SET owner_sub = ?1 WHERE id = 1").bind(OWNER.sub).run();
    const c = await oauthConnect();
    const t = await exchange(c.client_id, c.redirect, c.to.searchParams.get("code")!); expect(t.status).toBe(200);
    const conn = await E.DB.prepare("SELECT id FROM owner_tokens WHERE oauth_client_id = ?1").bind(c.client_id).first<any>();
    expect((await dash("POST", `/api/settings/owner-tokens/${conn.id}/revoke`)).status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, t.body.access_token)).status).toBe(401);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM oauth_tokens WHERE connection_id = ?1").bind(conn.id).first<any>()).n).toBe(0);
  });

  it("the dashboard's own routes never take an owner token, and the owner server never takes an Access identity", async () => {
    const { secret } = await mint("operate");
    // /app/api with a bearer owner token and no Access JWT: the gate refuses (tested through the real server, not the fake-identity harness).
    const r = await raw("/app/api/settings", { headers: { Authorization: `Bearer ${secret}` } });
    expect(r.status).toBe(401); expect(r.body.name).toBe("access_required");
    const c = await oauthConnect(); const t = await exchange(c.client_id, c.redirect, c.to.searchParams.get("code")!);
    expect((await raw("/app/api/settings", { headers: { Authorization: `Bearer ${t.body.access_token}` } })).status).toBe(401);
    expect((await raw("/api/emails", { method: "POST", headers: { Authorization: `Bearer ${t.body.access_token}`, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // /api (app API) with an owner token: not an app key.
    const s = await raw("/api/emails", { method: "POST", headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: "{}" });
    expect(s.status).toBe(401);
  });
});
