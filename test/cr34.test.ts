import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach, vi } from "vitest";
import worker from "../src/index";
import { resetFake, onCf } from "./send";
import { resetDb } from "./dash";
import type { Env } from "../src/env";
import { webauthn } from "../src/passkeys";
import { BOOTSTRAP_KEY } from "../src/bootstrap";

/** the OAuth installer's bootstrap into a fresh Courier, and the owner's enrollment that follows. */
const vReg = vi.fn();
webauthn.verifyRegistrationResponse = vReg as any;
const regOk = (id = "cred-1") => vReg.mockResolvedValueOnce({ verified: true, registrationInfo: { credential: { id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ["internal"] }, credentialDeviceType: "multiDevice", credentialBackedUp: true } } as any);

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const HOST = "https://courier-x.acme.workers.dev";
const SECRET = "s".repeat(48);
const TOKEN = "minted-courier-token-0123456789abcdefghij";
const fresh = (over: Partial<Env> = {}) => ({ ...env, TEAM_DOMAIN: "", POLICY_AUD: "", PUBLIC_HOST: "", INSTALL_SECRET: SECRET, ...over }) as Env;

const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
let failPath: RegExp | null = null;
/** The reads Courier's own token check makes, all passing for TOKEN. */
function cf(input: RequestInfo | URL, init?: RequestInit): Response | undefined {
  const url = new URL(String(input)); const path = url.pathname.replace("/client/v4", ""); const method = init?.method ?? "GET";
  if ((init?.headers as Record<string, string>)?.Authorization !== `Bearer ${TOKEN}`) return err(400, 6003, "Invalid request headers");
  if (failPath?.test(path)) return err(403, 10000, "Authentication error");
  if (path === "/graphql") return Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [] }] } } });
  if (path === "/accounts") return ok([{ id: "acct1", name: "Main" }]);
  if (path === "/user/tokens/verify") return err(400, 9109, "Invalid access token"); // an account-owned token
  if (/^\/accounts\/[^/]+\/tokens\/verify$/.test(path)) return ok({ id: "tok1", status: "active" });
  if (path === "/zones") return ok([{ id: "zone1", name: "example.com", account: { id: "acct1", name: "Main" } }]);
  if (/\/email\/sending\/suppressions$/.test(path)) return ok([]);
  if (/\/email\/sending\/subdomains\/preview$/.test(path)) return method === "POST" ? ok({ status: "unconfigured", records: [], errors: [] }) : err(405, 1000, "method");
  if (/^\/zones\/[^/]+\/email\/routing$/.test(path)) return err(404, 10001, "not configured");
  if (/^\/zones\/[^/]+\/email\/routing\/rules$/.test(path)) return ok([]);
  if (/\/email\/routing\/addresses$/.test(path)) return ok([]);
  if (/\/dns_records$/.test(path)) return ok([]);
  if (/^\/accounts\/[^/]+\/queues$/.test(path)) return ok([{ queue_id: "q1", queue_name: "courier-jobs", consumers: [] }]);
  if (/^\/accounts\/[^/]+\/d1\/database$/.test(path)) return ok([{ uuid: "d1-courier", name: "courier" }]);
  if (/^\/accounts\/[^/]+\/d1\/database\/d1-courier$/.test(path)) return ok({ uuid: "d1-courier", name: "courier", file_size: 1 });
  return err(404, 7000, `no route ${path}`);
}

function browser(e: Env) {
  const jar = new Map<string, string>();
  async function req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, form?: Record<string, string>) {
    const headers: Record<string, string> = { Accept: "application/json", ...extra };
    if (jar.size) headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    let payload: BodyInit | undefined;
    if (form) { payload = new URLSearchParams(form).toString(); headers["Content-Type"] = "application/x-www-form-urlencoded"; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers["Content-Type"] = "application/json"; }
    if (method !== "GET" && !("Origin" in extra)) headers.Origin = HOST;
    const r = await worker.fetch(new Request(`${HOST}${path}`, { method, headers, body: payload, redirect: "manual" }), e, ctx);
    for (const sc of r.headers.getSetCookie?.() ?? []) { const [kv, ...attrs] = sc.split(";"); const [k, v] = kv.split("="); if (attrs.some((a) => /max-age=0/i.test(a))) jar.delete(k.trim()); else jar.set(k.trim(), v); }
    const text = await r.text(); let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: r.status, json, text, headers: r.headers };
  }
  return { req, jar };
}
const installer = (e: Env, body: unknown = { email: "Owner@Example.com", token: TOKEN, account_id: "acct1" }, secret = SECRET) =>
  browser(e).req("POST", "/app/install/bootstrap", body, { Authorization: `Bearer ${secret}`, Origin: "https://courier.amenophis.dev" });

beforeEach(async () => {
  await resetDb(); resetFake(); onCf((i, init) => Promise.resolve(cf(i, init)) as Promise<Response>); failPath = null; vReg.mockReset();
  await env.DB.prepare("UPDATE settings SET owner_sub = NULL, owner_email = NULL, owner_set_at = NULL, auth_mode = NULL, alert_to = NULL WHERE id = 1").run();
  for (const t of ["passkeys", "sessions", "audit", "auth_tokens"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  for (const k of ["owner:v1", BOOTSTRAP_KEY, "token:v1", "setup:v1", "account:v1", "worker:v1"]) await env.KV.delete(k);
});

describe("bootstrap (the installer's one call)", () => {
  it("needs the Worker's INSTALL_SECRET: none set, too short, or a different one is 401, and nothing is recorded", async () => {
    expect((await installer(fresh({ INSTALL_SECRET: undefined }))).status).toBe(401);
    expect((await installer(fresh({ INSTALL_SECRET: "short" }), undefined, "short")).status).toBe(401);
    expect((await installer(fresh(), undefined, "x".repeat(48))).status).toBe(401);
    expect(await env.KV.get(BOOTSTRAP_KEY)).toBeNull();
    expect(await env.KV.get("token:v1")).toBeNull();
  });

  it("stores the token after Courier's own checks, sets the alert address, marks setup claimed, and returns an enrollment", async () => {
    const r = await installer(fresh());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, expires_in_s: 600 });
    expect(r.json.enroll).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(await env.KV.get("token:v1")).not.toBeNull();
    const s = await env.DB.prepare("SELECT alert_to, token_fingerprint FROM settings WHERE id = 1").first<any>();
    expect(s.alert_to).toBe("owner@example.com");
    expect(s.token_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(((await env.KV.get("setup:v1", "json")) as any).claimed_at).toBeTruthy();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'install.bootstrap'").first<number>("n")).toBe(1);
  });

  it("a token that fails Courier's checks is refused (422) and leaves the install open", async () => {
    failPath = /\/email\/sending\/suppressions$/;
    const r = await installer(fresh());
    expect(r.status).toBe(422);
    expect(r.json.name).toBe("token_permissions");
    expect(await env.KV.get(BOOTSTRAP_KEY)).toBeNull();
  });

  it("once an owner exists the bootstrap is refused (409)", async () => {
    await env.DB.prepare("UPDATE settings SET owner_sub = 'pk_x', owner_email = 'a@b.co', auth_mode = 'passkey' WHERE id = 1").run();
    expect((await installer(fresh())).status).toBe(409);
  });
});

describe("enrollment (the owner's browser, right after)", () => {
  it("the form POST sets the ticket and lands on /app/enroll; the registration takes the email from the ticket and creates the owner", async () => {
    const e = fresh();
    const enroll = (await installer(e)).json.enroll as string;
    const b = browser(e);
    const land = await b.req("POST", "/app/install/enroll", undefined, { Origin: "https://courier.amenophis.dev" }, { t: enroll });
    expect(land.status).toBe(303);
    expect(land.headers.get("Location")).toBe("/app/enroll");
    expect(b.jar.has("courier_ticket")).toBe(true);
    expect((await b.req("GET", "/app/enroll")).text).toContain("Create your passkey");
    const st = await b.req("GET", "/app/auth/state");
    expect(st.json).toMatchObject({ ticket: true, enroll_email: "owner@example.com", has_owner: false });
    expect((await b.req("POST", "/app/auth/register/options")).status).toBe(200);
    regOk();
    const v = await b.req("POST", "/app/auth/register/verify", { response: { id: "cred-1" }, name: "Laptop" });
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ bootstrapped: true, mode: "passkey" });
    const s = await env.DB.prepare("SELECT owner_email, auth_mode FROM settings WHERE id = 1").first<any>();
    expect(s).toEqual({ owner_email: "owner@example.com", auth_mode: "passkey" });
    expect(b.jar.has("courier_session")).toBe(true);
    // The ticket is spent: a second enrollment with it is gone.
    const again = browser(e);
    expect((await again.req("POST", "/app/install/enroll", undefined, {}, { t: enroll })).status).toBe(410);
  });

  it("an unknown or missing ticket is 410, and sets no cookie", async () => {
    const b = browser(fresh());
    await installer(fresh());
    const r = await b.req("POST", "/app/install/enroll", undefined, {}, { t: "nope" });
    expect(r.status).toBe(410);
    expect(b.jar.has("courier_ticket")).toBe(false);
  });

  it("while bootstrapped and ownerless, only the ticket's browser gets the enroll page; any other gets the regular install page (the way back)", async () => {
    const e = fresh({ CLAIM_CODE: "ABCD-EFGH-JKLM" });
    const enroll = (await installer(e)).json.enroll as string;
    const owner = browser(e);
    await owner.req("POST", "/app/install/enroll", undefined, {}, { t: enroll });
    expect((await owner.req("GET", "/app/")).text).toContain("Create your passkey");
    const other = browser(e);
    expect((await other.req("GET", "/app/")).text).toContain("How should the dashboard be protected?");
    // A browser without the ticket cannot register; the claim code (Worker control) still works.
    expect((await other.req("POST", "/app/auth/register/options")).json.name).toBe("registration_closed");
    expect((await other.req("POST", "/app/auth/claim", { code: "ABCD-EFGH-JKLM" })).status).toBe(200);
  });


  it("once the owner registers, any other enrollment ticket (a retried bootstrap) opens nothing", async () => {
    const e = fresh();
    const a = (await installer(e)).json.enroll as string;
    const b2 = (await installer(e)).json.enroll as string;
    const owner = browser(e);
    await owner.req("POST", "/app/install/enroll", undefined, {}, { t: b2 });
    await owner.req("POST", "/app/auth/register/options");
    regOk();
    expect((await owner.req("POST", "/app/auth/register/verify", { response: { id: "cred-1" }, name: "Laptop" })).status).toBe(200);
    const other = browser(e);
    expect((await other.req("POST", "/app/install/enroll", undefined, {}, { t: a })).status).toBe(410);
    other.jar.set("courier_ticket", a); // set by hand, as if accepted before the owner registered
    expect((await other.req("POST", "/app/auth/register/options")).json.name).toBe("registration_closed");
    expect((await other.req("GET", "/app/auth/state")).json).not.toHaveProperty("enroll_email");
  });
});