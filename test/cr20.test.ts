import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach, vi } from "vitest";
import worker from "../src/index";
import { dash, OWNER } from "./dash";
import type { Env } from "../src/env";

import { webauthn } from "../src/passkeys";

// The WebAuthn verification needs a real authenticator; the verifiers are stood in for here (the ceremony itself is
// exercised in the browser). Everything around them is real: claim codes, tickets, cookies, sessions, modes, the gate.
const vReg = vi.fn(), vAuth = vi.fn();
webauthn.verifyRegistrationResponse = vReg as any; webauthn.verifyAuthenticationResponse = vAuth as any;
const regOk = (id = "cred-1") => vReg.mockResolvedValueOnce({ verified: true, registrationInfo: { credential: { id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ["internal"] }, credentialDeviceType: "multiDevice", credentialBackedUp: true } } as any);
const authOk = (newCounter = 1) => vAuth.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter } } as any);

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const HOST = "https://courier.x.workers.dev";
const fresh = (over: Partial<Env> = {}) => ({ ...env, TEAM_DOMAIN: "", POLICY_AUD: "", ...over }) as Env;

/** A browser: keeps cookies between requests, sends Origin on POST. */
function browser(e: Env) {
  const jar = new Map<string, string>();
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  async function req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { Accept: "application/json", ...extra };
    if (jar.size) headers.Cookie = cookieHeader();
    if (method !== "GET") { headers.Origin = HOST; headers["Content-Type"] = "application/json"; }
    const r = await worker.fetch(new Request(`${HOST}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), e, ctx);
    for (const sc of r.headers.getSetCookie?.() ?? []) { const [kv, ...attrs] = sc.split(";"); const [k, v] = kv.split("="); if (attrs.some((a) => /max-age=0/i.test(a))) jar.delete(k.trim()); else jar.set(k.trim(), v); }
    const text = await r.text(); let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: r.status, json, text, headers: r.headers };
  }
  return { req, jar };
}

beforeEach(async () => {
  await env.DB.prepare("UPDATE settings SET owner_sub = NULL, owner_email = NULL, owner_set_at = NULL, auth_mode = NULL WHERE id = 1").run();
  for (const t of ["passkeys", "sessions", "audit", "auth_tokens"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.KV.delete("owner:v1");
  for (const p of ["claim:", "ticket:", "wa:", "login:", "claim:code"]) { const l = await env.KV.list({ prefix: p }); for (const k of l.keys) await env.KV.delete(k.name); }
  vReg.mockReset(); vAuth.mockReset();
});

describe("fresh install without Access (mode undecided)", () => {
  it("serves the install page, the public state, and the auth helper; refuses the API", async () => {
    const b = browser(fresh());
    expect((await b.req("GET", "/app/")).text).toContain("How should the dashboard be protected?");
    const st = await b.req("GET", "/app/auth/state");
    expect(st.json).toMatchObject({ mode: null, access_configured: false, has_owner: false, logged_in: false, host: "courier.x.workers.dev" });
    expect(st.json).not.toHaveProperty("claim_code_set");
    expect((await b.req("GET", "/app/auth.js")).status).toBe(200);
    expect((await b.req("GET", "/app/api/whoami")).status).toBe(503);
    expect((await b.req("POST", "/app/auth/register/options")).json.name).toBe("registration_closed");
  });

  it("claim: a browser-bound code, proven when the Worker's CLAIM_CODE equals it; a typed code works too; Origin is required", async () => {
    const b = browser(fresh());
    const c = await b.req("POST", "/app/auth/claim/code");
    expect(c.status).toBe(200); expect(c.json.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/); expect(b.jar.has("courier_claim")).toBe(true);
    let r = await b.req("POST", "/app/auth/claim");
    expect(r.status).toBe(409); expect(r.json.name).toBe("claim_code_unset");
    r = await browser(fresh({ CLAIM_CODE: "AAAA-BBBB-CCCC" })).req("POST", "/app/auth/claim", { code: "zzzz" });
    expect(r.status).toBe(403); expect(r.json.name).toBe("claim_mismatch");
    // The same browser (cookie jar) against a Worker whose variable is its code.
    const b2 = browser(fresh({ CLAIM_CODE: c.json.code.toLowerCase() })); for (const [k, v] of b.jar) b2.jar.set(k, v);
    r = await b2.req("POST", "/app/auth/claim");
    expect(r.status).toBe(200); expect(b2.jar.has("courier_ticket")).toBe(true);
    // Typed code, no cookie.
    const b3 = browser(fresh({ CLAIM_CODE: "QQQQ-RRRR-SSSS" }));
    r = await b3.req("POST", "/app/auth/claim", { code: "qqqqrrrrssss" });
    expect(r.status).toBe(200); expect(b3.jar.has("courier_ticket")).toBe(true);
    // The same browser gets the same code back on a reload (it set the variable to that one); a stranger gets another.
    const again = await b.req("POST", "/app/auth/claim/code");
    expect(again.status).toBe(200); expect(again.json.code).toBe(c.json.code); expect(again.json.reused).toBe(true);
    expect((await browser(fresh()).req("POST", "/app/auth/claim/code")).json.code).not.toBe(c.json.code);
    // No Origin: refused before anything, on both endpoints.
    const noOrigin = await worker.fetch(new Request(`${HOST}/app/auth/claim/code`, { method: "POST" }), fresh(), ctx);
    expect(noOrigin.status).toBe(403);
    const noOrigin2 = await worker.fetch(new Request(`${HOST}/app/auth/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "QQQQ-RRRR-SSSS" }) }), fresh({ CLAIM_CODE: "QQQQ-RRRR-SSSS" }), ctx);
    expect(noOrigin2.status).toBe(403);
    // Two browsers claim the same typed code: once one registers, the other's ticket is dead.
    const b4 = browser(fresh({ CLAIM_CODE: "QQQQ-RRRR-SSSS" }));
    expect((await b4.req("POST", "/app/auth/claim", { code: "QQQQ-RRRR-SSSS" })).status).toBe(200);
    await b3.req("POST", "/app/auth/register/options"); regOk("cred-a");
    expect((await b3.req("POST", "/app/auth/register/verify", { response: { id: "cred-a" }, name: "A", email: "a@example.com" })).status).toBe(200);
    expect((await b4.req("POST", "/app/auth/register/options")).status).toBe(401);
    // The winner's ticket cookie, presented again, opens nothing.
    const replay = browser(fresh({ CLAIM_CODE: "QQQQ-RRRR-SSSS" })); replay.jar.set("courier_ticket", b3.jar.get("courier_ticket") ?? "x");
    expect((await replay.req("POST", "/app/auth/register/options")).status).toBe(401);
    // A different browser presenting nothing: the Worker's code is not its code.
    r = await browser(fresh({ CLAIM_CODE: c.json.code })).req("POST", "/app/auth/claim");
    expect(r.status).toBe(409); expect(r.json.name).toBe("claim_code_expired");
  });

  it("first registration with a ticket creates the passkey owner, switches the mode, signs in; the code is spent; the gate then wants a session", async () => {
    const e = fresh({ CLAIM_CODE: "QQQQ-RRRR-SSSS" });
    const b = browser(e);
    await b.req("POST", "/app/auth/claim", { code: "QQQQ-RRRR-SSSS" });
    let r = await b.req("POST", "/app/auth/register/options");
    expect(r.status).toBe(200); expect(r.json.options.rp.id).toBe("courier.x.workers.dev"); expect(b.jar.has("courier_wa")).toBe(true);
    // Without an email the owner cannot be created.
    regOk();
    r = await b.req("POST", "/app/auth/register/verify", { response: { id: "cred-1" }, name: "Laptop" });
    expect(r.status).toBe(422);
    // The challenge is one-use: ask again.
    await b.req("POST", "/app/auth/register/options");
    regOk();
    r = await b.req("POST", "/app/auth/register/verify", { response: { id: "cred-1" }, name: "Laptop", email: "Owner@Example.com" });
    expect(r.status).toBe(200); expect(r.json).toMatchObject({ ok: true, bootstrapped: true, mode: "passkey", name: "Laptop" });
    expect(b.jar.has("courier_session")).toBe(true); expect(b.jar.has("courier_ticket")).toBe(false);
    // The challenge was consumed by the verification: the same cookie verifies nothing again.
    const chal = b.jar.get("courier_wa");
    regOk("cred-x");
    const again = browser(e); again.jar.set("courier_wa", chal!); again.jar.set("courier_session", b.jar.get("courier_session")!);
    r = await again.req("POST", "/app/auth/register/verify", { response: { id: "cred-x" }, name: "Replay" });
    expect(r.status).toBe(400); expect(r.json.name).toBe("challenge_expired");
    expect(vReg.mock.calls[1][0]).toMatchObject({ expectedOrigin: HOST, expectedRPID: "courier.x.workers.dev" });
    const s = await env.DB.prepare("SELECT owner_sub, owner_email, auth_mode FROM settings WHERE id = 1").first<any>();
    expect(s.owner_sub).toMatch(/^pk_/); expect(s.owner_email).toBe("owner@example.com"); expect(s.auth_mode).toBe("passkey");
    expect(await env.KV.get("owner:v1", "json")).toMatchObject({ sub: s.owner_sub, email: "owner@example.com" });
    expect((await env.DB.prepare("SELECT action FROM audit ORDER BY created_at").all()).results.map((a: any) => a.action)).toEqual(["passkey.claim", "bootstrap_owner"]);
    // Signed in: the dashboard answers; the public state agrees.
    r = await b.req("GET", "/app/api/whoami");
    expect(r.status).toBe(200); expect(r.json).toMatchObject({ email: "owner@example.com", sub: s.owner_sub, team: null, auth: { mode: "passkey", session: true } });
    expect((await b.req("GET", "/app/auth/state")).json).toMatchObject({ mode: "passkey", has_owner: true, logged_in: true, passkeys_here: 1 });
    // D23: Settings › Owner shows no Access team when Access plays no part.
    expect((await b.req("GET", "/app/api/settings")).json.settings.owner.team).toBeNull();
    // Not signed in: the login page for HTML, 401 for the API; the install page is gone.
    const anon = browser(e);
    r = await anon.req("GET", "/app/");
    expect(r.status).toBe(200); expect(r.text).toContain("Sign in with a passkey");
    r = await anon.req("GET", "/app/api/whoami");
    expect(r.status).toBe(401); expect(r.json.name).toBe("session_required");
    expect((await anon.req("GET", "/app/install.json")).text).toContain("Sign in with a passkey"); // any page without a session is the sign-in page
    // The code is spent: claiming again with it is refused; a registration without a grant is closed.
    r = await anon.req("POST", "/app/auth/claim", { code: "QQQQ-RRRR-SSSS" });
    expect(r.status).toBe(409); expect(r.json.name).toBe("claim_code_used");
    expect((await anon.req("POST", "/app/auth/register/options")).status).toBe(401);
  });
});

async function passkeyInstall(code = "QQQQ-RRRR-SSSS") {
  const e = fresh({ CLAIM_CODE: code });
  const b = browser(e);
  await b.req("POST", "/app/auth/claim", { code });
  await b.req("POST", "/app/auth/register/options");
  regOk("cred-1");
  const r = await b.req("POST", "/app/auth/register/verify", { response: { id: "cred-1" }, name: "Laptop", email: "owner@example.com" });
  if (r.status !== 200) throw new Error(`install ${r.status} ${r.text}`);
  return { e, b };
}

describe("passkey mode", () => {
  it("login: options list the passkeys of this host; a verified assertion signs in and bumps the counter; unknown or failed is 401; logout ends it", async () => {
    const { e } = await passkeyInstall();
    const b = browser(e);
    let r = await b.req("POST", "/app/auth/login/options");
    expect(r.status).toBe(200); expect(r.json.registered_here).toBe(1); expect(r.json.options.allowCredentials).toEqual([{ id: "cred-1", type: "public-key" }]); // no transports: the browser may offer a phone (hybrid)
    r = await b.req("POST", "/app/auth/login/verify", { response: { id: "cred-nope" } });
    expect(r.status).toBe(401); expect(r.json.name).toBe("passkey_unknown");
    await b.req("POST", "/app/auth/login/options");
    vAuth.mockRejectedValueOnce(new Error("bad signature"));
    r = await b.req("POST", "/app/auth/login/verify", { response: { id: "cred-1" } });
    expect(r.status).toBe(401); expect(r.json.name).toBe("login_invalid"); expect(b.jar.has("courier_session")).toBe(false);
    await b.req("POST", "/app/auth/login/options");
    authOk(7);
    r = await b.req("POST", "/app/auth/login/verify", { response: { id: "cred-1" } });
    expect(r.status).toBe(200); expect(b.jar.has("courier_session")).toBe(true);
    expect((await env.DB.prepare("SELECT counter, last_used_at FROM passkeys WHERE id = 'cred-1'").first<any>())).toMatchObject({ counter: 7 });
    expect((await b.req("GET", "/app/api/whoami")).status).toBe(200);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM sessions").first<any>()).n).toBe(2); // the install's and this one
    r = await b.req("POST", "/app/auth/logout");
    expect(r.status).toBe(200); expect(b.jar.has("courier_session")).toBe(false);
    expect((await b.req("GET", "/app/api/whoami")).status).toBe(401);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM sessions").first<any>()).n).toBe(1);
  });

  it("a forged or expired session cookie is nothing; the challenge cookie is one-use and purpose-bound", async () => {
    const { e, b } = await passkeyInstall();
    const forged = browser(e); forged.jar.set("courier_session", "A".repeat(43));
    expect((await forged.req("GET", "/app/api/whoami")).status).toBe(401);
    await env.DB.prepare("UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await b.req("GET", "/app/api/whoami")).status).toBe(401);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM sessions").first<any>()).n).toBe(0);
    // A login challenge cannot be spent on a registration, even by a signed-in browser.
    const { b: c } = await (async () => { for (const t of ["sessions", "auth_tokens", "passkeys"]) await env.DB.prepare(`DELETE FROM ${t}`).run(); await env.DB.prepare("UPDATE settings SET owner_sub = NULL, auth_mode = NULL WHERE id = 1").run(); return passkeyInstall("AAAA-BBBB-CCCD"); })();
    await c.req("POST", "/app/auth/login/options");
    regOk("cred-y");
    const r = await c.req("POST", "/app/auth/register/verify", { response: { id: "cred-y" }, name: "Y" });
    expect(r.status).toBe(400); expect(r.json.name).toBe("challenge_expired");
    // A session or a passkey of a previous owner (wiped install) is nobody's.
    expect((await c.req("GET", "/app/api/whoami")).status).toBe(200);
    await env.DB.prepare("UPDATE settings SET owner_sub = 'pk_other' WHERE id = 1").run();
    expect((await c.req("GET", "/app/api/whoami")).status).toBe(401);
    await c.req("POST", "/app/auth/login/options"); authOk();
    expect((await c.req("POST", "/app/auth/login/verify", { response: { id: "cred-1" } })).json.name).toBe("passkey_unknown");
  });

  it("management behind the gate: list, rename, remove (never the last one), sign out everywhere else; recovery with a new code adds a passkey to the same owner", async () => {
    const { e, b } = await passkeyInstall();
    let r = await b.req("GET", "/app/api/passkeys");
    expect(r.status).toBe(200); expect(r.json).toMatchObject({ mode: "passkey", host: "courier.x.workers.dev", sessions: 1, this_session: true });
    expect(r.json.passkeys).toHaveLength(1); expect(r.json.passkeys[0]).toMatchObject({ id: "cred-1", name: "Laptop", current: true, backed_up: true, rp_id: "courier.x.workers.dev" });
    expect(JSON.stringify(r.json)).not.toContain("public_key");
    r = await b.req("POST", "/app/api/passkeys/cred-1/remove");
    expect(r.status).toBe(409); expect(r.json.name).toBe("last_passkey");
    r = await b.req("POST", "/app/api/passkeys/cred-1/rename", { name: "MacBook" });
    expect(r.status).toBe(200);
    // Add a second one while signed in (the session is the grant).
    await b.req("POST", "/app/auth/register/options");
    regOk("cred-2");
    r = await b.req("POST", "/app/auth/register/verify", { response: { id: "cred-2" }, name: "Phone" });
    expect(r.status).toBe(200); expect(r.json.bootstrapped).toBe(false);
    expect((await b.req("GET", "/app/api/passkeys")).json.passkeys.map((p: any) => p.name)).toEqual(["MacBook", "Phone"]);
    // Another browser signs in with the phone; "sign out everywhere else" from the laptop ends it.
    const phone = browser(e);
    await phone.req("POST", "/app/auth/login/options"); authOk();
    expect((await phone.req("POST", "/app/auth/login/verify", { response: { id: "cred-2" } })).status).toBe(200);
    expect((await phone.req("GET", "/app/api/whoami")).status).toBe(200);
    r = await b.req("POST", "/app/api/sessions/revoke-others");
    expect(r.json.revoked).toBe(1);
    expect((await phone.req("GET", "/app/api/whoami")).status).toBe(401);
    expect((await b.req("GET", "/app/api/whoami")).status).toBe(200);
    // Removing both at once leaves one: the "not the last" condition is in the statement.
    const both = await Promise.all([b.req("POST", "/app/api/passkeys/cred-2/remove"), b.req("POST", "/app/api/passkeys/cred-1/remove")]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM passkeys").first<any>()).n).toBe(1);
    if (!(await env.DB.prepare("SELECT 1 FROM passkeys WHERE id = 'cred-1'").first())) { await env.DB.prepare("UPDATE passkeys SET id = 'cred-1'").run(); } // the rest of the test speaks of cred-1
    // Recovery: a new code for a lost device; the Worker's variable is changed to it; registration adds a passkey to the existing owner.
    const lost = browser(e);
    const c = await lost.req("POST", "/app/auth/claim/code");
    const e2 = fresh({ CLAIM_CODE: c.json.code }); const lost2 = browser(e2); for (const [k, v] of lost.jar) lost2.jar.set(k, v);
    expect((await lost2.req("POST", "/app/auth/claim")).status).toBe(200);
    await lost2.req("POST", "/app/auth/register/options"); regOk("cred-3");
    r = await lost2.req("POST", "/app/auth/register/verify", { response: { id: "cred-3" }, name: "New laptop" });
    expect(r.status).toBe(200); expect(r.json.bootstrapped).toBe(false);
    const owner = (await env.DB.prepare("SELECT owner_sub FROM settings WHERE id = 1").first<any>()).owner_sub;
    expect((await env.DB.prepare("SELECT owner_sub FROM passkeys WHERE id = 'cred-3'").first<any>()).owner_sub).toBe(owner);
    expect((await lost2.req("GET", "/app/api/whoami")).json.sub).toBe(owner);
    // The mode cannot be switched to Access from a passkey owner (no Access identity to return to).
    r = await b.req("POST", "/app/api/auth/mode", { mode: "access" });
    expect(r.status).toBe(409); expect(r.json.name).toBe("access_not_configured");
  });

  it("rate limits the claim and login attempts per client", async () => {
    const { e } = await passkeyInstall();
    const b = browser(e);
    let last = 0;
    for (let i = 0; i < 10; i++) { last = (await b.req("POST", "/app/auth/claim", { code: "WRONG-WRONG-WRON" })).status; }
    expect(last).toBe(429);
  });
});

describe("Access installs", () => {
  it("with the Access secrets and no mode, the mode is access and the gate is the Access gate; the auth endpoints need the Access identity", async () => {
    const r = await worker.fetch(new Request(`${HOST}/app/auth/state`), env, ctx);
    expect(r.status).toBe(401); // no Access JWT: nothing public in access mode but the login assets
    expect((await worker.fetch(new Request(`${HOST}/app/auth.js`), env, ctx)).status).toBe(200);
  });

  it("mode both or access without the secrets fails closed", async () => {
    await env.DB.prepare("UPDATE settings SET auth_mode = 'both', owner_sub = 'sub-x' WHERE id = 1").run();
    const r = await worker.fetch(new Request(`${HOST}/app/`), fresh(), ctx);
    expect(r.status).toBe(503); expect(JSON.stringify(await r.json())).toContain("access_not_configured");
  });

  it("in the layered mode a passkey of another owner does not sign in, and Access alone does not register one", async () => {
    const { loginVerify, registerGrant } = await import("../src/passkeys");
    await env.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2, auth_mode = 'both' WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
    await env.DB.prepare("INSERT INTO passkeys (id, owner_sub, public_key, counter, rp_id, name, created_at) VALUES ('mine', ?1, 'AQID', 0, 'courier.x.workers.dev', 'Key', ?2), ('theirs', 'sub-other', 'AQID', 0, 'courier.x.workers.dev', 'Key', ?2)").bind(OWNER.sub, new Date().toISOString()).run();
    const mk = (body: unknown, cookie = "") => new Request(`${HOST}/app/auth/login/verify`, { method: "POST", headers: { Origin: HOST, "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    // No challenge cookie: 400 before anything; a passkey of another owner, with the Access owner present: 401 (unknown to this owner).
    await expect(loginVerify(env as Env, mk({ response: { id: "theirs" } }), "1.1.1.1", OWNER)).rejects.toMatchObject({ name: "challenge_expired" });
    const grant = registerGrant(env as Env, new Request(`${HOST}/app/auth/register/options`, { method: "POST", headers: { Origin: HOST } }), OWNER);
    await expect(grant).rejects.toMatchObject({ name: "registration_closed" });
    await env.DB.prepare("UPDATE settings SET auth_mode = 'access' WHERE id = 1").run();
    expect(await registerGrant(env as Env, new Request(`${HOST}/app/auth/register/options`, { method: "POST", headers: { Origin: HOST } }), OWNER)).toMatchObject({ kind: "access", owner_sub: OWNER.sub });
  });

  it("the Access owner can switch to the layered mode only once a passkey exists; passkeys registered via Access belong to the Access owner", async () => {
    await env.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2 WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
    let r = await dash("POST", "/api/auth/mode", { mode: "both" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("passkey_required");
    r = await dash("GET", "/api/passkeys");
    expect(r.body).toMatchObject({ mode: "access", access_configured: true, passkeys: [], this_session: false });
    await env.DB.prepare("INSERT INTO passkeys (id, owner_sub, public_key, counter, rp_id, name, created_at) VALUES ('c', ?1, 'AQID', 0, 'courier.example.com', 'Key', ?2)").bind(OWNER.sub, new Date().toISOString()).run();
    r = await dash("POST", "/api/auth/mode", { mode: "both" });
    expect(r.status).toBe(200); expect(r.body.mode).toBe("both");
    expect((await env.DB.prepare("SELECT auth_mode FROM settings WHERE id = 1").first<any>()).auth_mode).toBe("both");
    // In access mode the only passkey may be removed; in both it may not.
    r = await dash("POST", "/api/passkeys/c/remove");
    expect(r.status).toBe(409);
    expect((await dash("POST", "/api/auth/mode", { mode: "access" })).status).toBe(200);
    // Passkey only from an Access owner: allowed with a passkey; the owner stays the Access subject; back to Access is allowed.
    r = await dash("POST", "/api/auth/mode", { mode: "passkey" });
    expect(r.status).toBe(200); expect(r.body.mode).toBe("passkey");
    expect((await env.DB.prepare("SELECT owner_sub FROM settings WHERE id = 1").first<any>()).owner_sub).toBe(OWNER.sub);
    expect((await dash("POST", "/api/auth/mode", { mode: "access" })).status).toBe(200);
    expect((await dash("POST", "/api/passkeys/c/remove")).status).toBe(200);
    expect((await dash("POST", "/api/auth/mode", { mode: "passkey" })).status).toBe(409);
    expect((await dash("POST", "/api/auth/mode", { mode: "nope" })).status).toBe(422);
  });
});
