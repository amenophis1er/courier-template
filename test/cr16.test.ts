import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, onCf, cfPlan, calls, appWithKey, IP } from "./send";
import { RESEND_LOCK_MS, sendTest } from "../src/setup";

/** the wizard backend (04 §1, A22): token verify + store, domain, test send, received, complete. */
const TOKEN = "abcdefghijklmnopqrstuvwxyz0123456789ABCD";
interface Cfg { accounts?: { id: string; name: string }[]; pages?: { id: string; name: string }[][]; status?: string; verifyUser?: boolean; zones?: { id: string; name: string }[]; fail?: RegExp; failStatus?: number; transport?: RegExp; graphqlErrors?: boolean; graphqlTransport?: boolean; queues?: string[]; consumers?: Record<string, string>; consumed?: Record<string, RegExp> }
let cfg: Cfg;
const log: string[] = [];
const bodies: { path: string; body: any }[] = [];
const ok = (result: unknown, info?: unknown) => Response.json({ success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });

/** The slice of the Cloudflare API the token step touches. Returns undefined for the send endpoint so the send fake answers. */
function cf(input: RequestInfo | URL, init?: RequestInit): Response | undefined {
  const url = new URL(String(input)); const path = url.pathname.replace("/client/v4", ""); const method = init?.method ?? "GET";
  if (/\/email\/sending\/send$/.test(path)) return undefined;
  log.push(`${method} ${path}`);
  if (init?.body) bodies.push({ path, body: JSON.parse(init.body as string) });
  const auth = (init?.headers as Record<string, string>)?.Authorization;
  if (auth !== `Bearer ${TOKEN}`) return err(400, 6003, "Invalid request headers");
  if (path === "/graphql") {
    if (cfg.graphqlTransport) throw new TypeError("fetch failed");
    return cfg.graphqlErrors ? Response.json({ data: null, errors: [{ message: "quota exceeded" }] }) : Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [] }] } } });
  }
  if (cfg.transport?.test(path)) throw new TypeError("fetch failed");
  if (cfg.fail?.test(path)) return err(cfg.failStatus ?? 403, 10000, "Authentication error");
  if (path === "/accounts") {
    if (cfg.pages) { const page = Number(url.searchParams.get("page") ?? "1"); return ok(cfg.pages[page - 1] ?? [], { page, total_pages: cfg.pages.length }); }
    return ok(cfg.accounts ?? [{ id: "acct1", name: "Main" }]);
  }
  if (path === "/user/tokens/verify") return cfg.verifyUser === false ? err(400, 9109, "Invalid access token") : ok({ id: "tok1", status: cfg.status ?? "active" });
  if (/^\/accounts\/[^/]+\/tokens\/verify$/.test(path)) return ok({ id: "tok1", status: cfg.status ?? "active" });
  if (path === "/zones") {
    const acct = url.searchParams.get("account.id");
    if (acct === null) return ok((cfg.zones ?? [{ id: "zone1", name: "example.com" }]).map((z) => ({ ...z, account: { id: "acct1", name: "Main" } }))); // unfiltered: the account discovery fallback
    if (acct !== "acct1" && acct !== "acct2") return err(400, 1000, "account.id missing");
    return ok(cfg.zones ?? [{ id: "zone1", name: "example.com" }]);
  }
  if (/\/email\/sending\/suppressions$/.test(path)) return ok([]);
  if (/\/email\/sending\/subdomains\/preview$/.test(path)) return method === "POST" ? ok({ status: "unconfigured", records: [], errors: [] }) : err(405, 1000, "method");
  if (/^\/zones\/[^/]+\/email\/routing$/.test(path)) return err(404, 10001, "not configured");
  if (/^\/zones\/[^/]+\/email\/routing\/rules$/.test(path)) return ok([]);
  if (/\/email\/routing\/addresses$/.test(path)) return ok([]);
  if (/\/dns_records$/.test(path)) return ok([]);
  if (/^\/accounts\/[^/]+\/queues$/.test(path)) { const acct = path.split("/")[2]; return ok((cfg.queues ?? ["ownsend-events", "ownsend-jobs"]).map((n, i) => ({ queue_id: `q${i}`, queue_name: n, consumers: cfg.consumers?.[acct] && (!cfg.consumed?.[acct] || cfg.consumed[acct].test(n)) ? [{ script: cfg.consumers[acct] }] : [] }))); }
  if (/^\/accounts\/[^/]+\/d1\/database$/.test(path)) return ok(url.searchParams.get("name") === "ownsend" ? [{ uuid: "d1-ownsend", name: "ownsend" }] : []);
  if (/^\/accounts\/[^/]+\/d1\/database\/d1-ownsend$/.test(path)) return ok({ uuid: "d1-ownsend", name: "ownsend", file_size: 4_194_304 });
  return err(404, 7000, `no route ${path}`);
}

const NAMES = ["Zone: Read", "Email Sending: Read", "Email Sending: dry run", "Zone Settings: Read", "Email Routing Rules: Read", "Email Routing Addresses: Read", "DNS: Read", "Queues: Read", "D1: Read", "Account Analytics: Read"];
const state = () => E.KV.get("setup:v1", "json") as Promise<any>;
const curTest = async () => { const s = await state(); return s.current ? s.tests[s.current] : undefined; };
const perms = async () => JSON.parse((await settings()).token_permissions_json);
const putState = (s: any) => E.KV.put("setup:v1", JSON.stringify(s));
const setup = async () => (await dash("GET", "/api/setup")).body.setup;
const settings = () => E.DB.prepare("SELECT wizard_step, token_permissions_json, token_fingerprint FROM settings WHERE id = 1").first<any>();
const audits = (action: string) => E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = ?1").bind(action).first<{ n: number }>().then((r) => r!.n);
const attemptRows = () => E.DB.prepare("SELECT id, app_id, idem_key, key_id FROM attempts ORDER BY created_at").all<any>().then((r) => r.results);
const unlock = async () => { const s = await state(); s.lock_until = null; await putState(s); };
const actor = { sub: "sub-owner", ip: IP };
const claim = (body: unknown = {}) => dash("POST", "/api/setup/claim", body);
const skipApp = () => dash("POST", "/api/setup/app", { skip: true });
const chooseA = async () => { await dash("POST", "/api/setup/domain", { domain_id: "dom_a" }); await skipApp(); };

beforeEach(async () => {
  await resetDb(); resetFake(); log.length = 0; bodies.length = 0; cfg = {};
  await E.KV.delete("token:v1"); await E.KV.delete("setup:v1"); await E.KV.delete("account:v1"); await E.KV.delete("worker:v1");
  await E.DB.prepare("UPDATE settings SET wizard_step = NULL, token_permissions_json = NULL, token_fingerprint = NULL, owner_email = 'owner@example.com' WHERE id = 1").run();
  onCf((i, init) => Promise.resolve(cf(i, init)) as Promise<Response>);
  await claim(); // step 1 is the owner's acknowledgement; every later step assumes it
});

describe("GET /app/api/setup", () => {
  it("a fresh install is at step 1 (claim) with the owner and team; the claim moves it to 2 and wizard_step mirrors the step", async () => {
    await E.KV.delete("setup:v1");
    const s = await setup();
    expect(s.step).toBe(1); expect(s.claimed_at).toBeNull();
    expect(s.owner).toMatchObject({ email: "owner@example.com", team: new URL(E.TEAM_DOMAIN!).host });
    expect(s.token).toEqual({ fingerprint: null, account_id: null, checked_at: null, permissions: null });
    expect(s.domain).toBeNull(); expect(s.test.outcome).toBeNull(); expect(s.completed_at).toBeNull();
    expect((await settings()).wizard_step).toBe("1");
    expect((await dash("GET", "/api/whoami")).body).toMatchObject({ setup_step: 1, team: new URL(E.TEAM_DOMAIN!).host });
    const c = await claim({ alert_to: "owner@example.com" });
    expect(c.status).toBe(200); expect(c.body.setup.step).toBe(2); expect(c.body.setup.claimed_at).toBeTruthy();
    expect((await settings()).wizard_step).toBe("2");
  });

  it("the claim validates the alert address, stores it as given (untouched when absent), audits once and is idempotent", async () => {
    await E.KV.delete("setup:v1"); await E.DB.prepare("DELETE FROM audit WHERE action = 'setup.claim'").run();
    expect((await claim({ alert_to: "Ops <ops@example.org>" })).status).toBe(422);
    expect((await claim({ alert_to: "nope" })).status).toBe(422);
    let c = await claim({ alert_to: "ops@example.org" });
    expect(c.body.setup.owner.alert_to).toBe("ops@example.org");
    expect(await audits("setup.claim")).toBe(1);
    const at = c.body.setup.claimed_at;
    c = await claim({});
    expect(c.body.setup.owner.alert_to).toBe("ops@example.org"); expect(c.body.setup.claimed_at).toBe(at);
    c = await claim({ alert_to: "owner@example.com" });
    expect(c.body.setup.owner.alert_to).toBe("owner@example.com"); expect(c.body.setup.claimed_at).toBe(at);
    expect(await audits("setup.claim")).toBe(1);
    expect((await dash("POST", "/api/setup/claim", {}, { origin: null })).status).toBe(403);
  });

  it("a corrupt token_permissions_json shows as no permissions, not an error", async () => {
    await connect();
    await E.DB.prepare("UPDATE settings SET token_permissions_json = '{not json' WHERE id = 1").run();
    const r = await dash("GET", "/api/setup");
    expect(r.status).toBe(200); expect(r.body.setup.token.permissions).toBeNull(); expect(r.body.setup.step).toBe(3);
  });
});

describe("POST /app/api/setup/token", () => {
  const post = (body: unknown) => dash("POST", "/api/setup/token", body);

  it("refuses a short or malformed token before calling Cloudflare", async () => {
    expect((await post({ token: "short" })).status).toBe(422);
    expect((await post({ token: "has spaces in it which is not a token at all" })).body.name).toBe("token_invalid");
    expect(log).toEqual([]);
    expect((await post({})).body.name).toBe("validation_error");
  });

  it("verifies, tests every group, stores the token encrypted with the account id and its permissions, and moves to step 2", async () => {
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body.token.account_id).toBe("acct1");
    expect(r.body.token.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(r.body.token.permissions.map((p: any) => p.name)).toEqual(NAMES);
    expect(r.body.token.permissions.filter((p: any) => !p.ok)).toEqual([]);
    expect(log).toContain("GET /accounts"); expect(log).toContain("GET /user/tokens/verify"); expect(log).toContain("POST /zones/zone1/email/sending/subdomains/preview"); expect(log).toContain("GET /zones/zone1/email/routing/rules"); expect(log).toContain("POST /graphql");
    expect(bodies.find((b) => b.path.endsWith("/preview"))!.body).toEqual({ name: "ownsend-token-check.example.com" });
    const gql = bodies.find((b) => b.path === "/graphql")!.body;
    expect(gql.query).toContain("emailSendingAdaptive"); expect(gql.query).toContain("datetime_geq"); expect(gql.query).toContain("$start: Time!");
    expect(gql.variables.accountTag).toBe("acct1");
    const rec = await E.KV.get("token:v1", "json") as any;
    expect(rec.account_id).toBe("acct1"); expect(rec.ciphertext).toBeTruthy(); expect(JSON.stringify(rec)).not.toContain(TOKEN);
    const st = await settings();
    expect(st.token_fingerprint).toBe(r.body.token.fingerprint);
    expect(JSON.parse(st.token_permissions_json)).toEqual({ fingerprint: r.body.token.fingerprint, checks: expect.any(Array), token_set_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }); // when the token was connected: a failed D1 line is asked again for an hour
    expect(JSON.parse(st.token_permissions_json).checks).toHaveLength(10);
    expect(await audits("token.set")).toBe(1);
    const s = await setup();
    expect(s.step).toBe(3); expect(s.token.fingerprint).toBe(r.body.token.fingerprint); expect(s.token.permissions).toHaveLength(10);
    expect((await settings()).wizard_step).toBe("3");
    // The response never carries the token.
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
  });

  it("a token Cloudflare refuses, or one that is not active, is not stored", async () => {
    cfg.fail = /^\/accounts$/;
    let r = await post({ token: TOKEN });
    expect(r.status).toBe(422); expect(r.body.name).toBe("token_invalid"); expect(r.body.message).toContain("10000");
    cfg = { status: "disabled" };
    r = await post({ token: TOKEN });
    expect(r.body.name).toBe("token_invalid"); expect(r.body.message).toContain("disabled");
    cfg = { fail: /tokens\/verify$/ }; // both verify endpoints refuse
    r = await post({ token: TOKEN });
    expect(r.body.name).toBe("token_invalid"); expect(r.body.message).toContain("not active");
    expect(await E.KV.get("token:v1")).toBeNull();
    expect(await audits("token.set")).toBe(0);
  });

  it("an account-owned token (no /user/tokens/verify) is verified at the account", async () => {
    cfg.verifyUser = false;
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    expect(log).toContain("GET /accounts/acct1/tokens/verify");
  });

  it("several accounts need account_id (the message names them); an unknown id is refused with its own message; a single account accepts its own id", async () => {
    cfg.accounts = [{ id: "acct1", name: "Main" }, { id: "acct2", name: "Other" }];
    let r = await post({ token: TOKEN });
    expect(r.status).toBe(422); expect(r.body.name).toBe("account_required"); expect(r.body.details.accounts).toEqual([{ id: "acct1", name: "Main" }, { id: "acct2", name: "Other" }]); expect(r.body.message).toContain("Choose the one Ownsend runs on");
    r = await post({ token: TOKEN, account_id: "acct9" });
    expect(r.body.name).toBe("account_required"); expect(r.body.message).toContain("does not reach account acct9");
    r = await post({ token: TOKEN, account_id: "acct2" });
    expect(r.status).toBe(200); expect(r.body.token.account_id).toBe("acct2");
    expect(log.some((l) => l.startsWith("GET /accounts/acct2/"))).toBe(true);
    cfg = {};
    expect((await post({ token: TOKEN, account_id: "acct1" })).status).toBe(200);
    expect((await post({ token: TOKEN, account_id: "acct2" })).body.name).toBe("account_required");
  });

  it("several accounts: a jobs queue renamed by the deploy form (ownsend-acme-jobs) still tells which account runs this Worker", async () => {
    cfg.accounts = [{ id: "acct1", name: "Live" }, { id: "acct2", name: "Test" }];
    cfg.queues = ["ownsend-acme-events", "ownsend-acme-jobs"];
    cfg.consumers = { acct2: "ownsend" };
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(200); expect(r.body.token.account_id).toBe("acct2");
  });

  it("several accounts: the one whose ownsend-jobs queue this Worker consumes is picked without asking, then remembered", async () => {
    cfg.accounts = [{ id: "acct1", name: "Live" }, { id: "acct2", name: "Test" }];
    cfg.consumers = { acct1: "ownsend-live", acct2: "ownsend" }; // this Worker's name is the default "ownsend"
    let r = await post({ token: TOKEN });
    expect(r.status).toBe(200); expect(r.body.token.account_id).toBe("acct2");
    expect(await E.KV.get("account:v1")).toBe("acct2");
    // Remembered: picked again when the queues no longer tell.
    cfg.consumers = {};
    r = await post({ token: TOKEN });
    expect(r.status).toBe(200); expect(r.body.token.account_id).toBe("acct2");
    // Both accounts run a Worker by this name: ambiguous, the owner is asked.
    await E.KV.delete("account:v1"); cfg.consumers = { acct1: "ownsend", acct2: "ownsend" };
    r = await post({ token: TOKEN });
    expect(r.status).toBe(422); expect(r.body.name).toBe("account_required");
    // The setup view hands the remembered account to the token link.
    await E.KV.put("account:v1", "0123456789abcdef0123456789abcdef");
    expect((await setup()).account_id).toBe("0123456789abcdef0123456789abcdef");
  });

  it("a zone-only token (no account at /accounts) finds its account through its zones; none at all is refused", async () => {
    cfg.accounts = [];
    let r = await dash("POST", "/api/setup/token", { token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body.token.account_id).toBe("acct1");
    expect(log).toContain("GET /zones");
    cfg.zones = [];
    r = await dash("POST", "/api/setup/token", { token: TOKEN });
    expect(r.status).toBe(422); expect(r.body.name).toBe("token_invalid"); expect(r.body.message).toMatch(/no account and no zone/);
  });

  it("accounts are followed across pages", async () => {
    cfg.pages = [[{ id: "acct1", name: "Main" }], [{ id: "acct2", name: "Second page" }]];
    const r = await post({ token: TOKEN, account_id: "acct2" });
    expect(r.status).toBe(200); expect(r.body.token.account_name).toBe("Second page");
    expect(log.filter((l) => l === "GET /accounts")).toHaveLength(2);
  });

  it("a required group failing refuses the token with the failing groups named; nothing stored", async () => {
    cfg.fail = /\/email\/routing\/addresses$/;
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(422); expect(r.body.name).toBe("token_permissions");
    expect(r.body.message).toContain("Email Routing Addresses: Read"); expect(r.body.message).toContain("Cloudflare API 403");
    expect(r.body.message).not.toContain("Zone: Read:");
    expect(await E.KV.get("token:v1")).toBeNull();
    expect((await settings()).token_permissions_json).toBeNull();
  });

  it("each zone-bound probe fails on its own group: rules 403, routing settings 403, preview 403; a 404 on the routing reads passes", async () => {
    cfg.fail = /^\/zones\/[^/]+\/email\/routing\/rules$/;
    let r = await post({ token: TOKEN });
    expect(r.status).toBe(422); expect(r.body.message).toContain("Email Routing Rules: Read:"); expect(r.body.message).not.toContain("Zone Settings");
    cfg.fail = /^\/zones\/[^/]+\/email\/routing$/;
    r = await post({ token: TOKEN });
    expect(r.body.message).toContain("Zone Settings: Read:"); expect(r.body.message).not.toContain("Rules");
    cfg.fail = /subdomains\/preview$/;
    r = await post({ token: TOKEN });
    expect(r.body.message).toContain("Email Sending: dry run:");
    cfg.fail = /^\/zones\/[^/]+\/email\/routing\/rules$/; cfg.failStatus = 404;
    expect((await post({ token: TOKEN })).status).toBe(200);
  });

  it("no reachable zone is a failure of Zone: Read with the owner's next move", async () => {
    cfg.zones = [];
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(422);
    expect(r.body.message).toContain("reaches no zones");
    expect(r.body.message.indexOf("Zone: Read")).toBeLessThan(r.body.message.indexOf("Email Sending: dry run"));
  });

  it("Analytics failing (refused or unreachable) is a warning: the token is stored, the row shows failed with its effect", async () => {
    cfg.graphqlErrors = true;
    let r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    let an = r.body.token.permissions.find((p: any) => p.name === "Account Analytics: Read");
    expect(an).toMatchObject({ ok: false, required: false, effect: "reconciliation falls back to events only" });
    expect(an.detail).toContain("quota exceeded");
    expect(await E.KV.get("token:v1")).not.toBeNull();
    await E.KV.delete("token:v1"); cfg = { graphqlTransport: true };
    r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    an = r.body.token.permissions.find((p: any) => p.name === "Account Analytics: Read");
    expect(an.ok).toBe(false); expect(an.detail).toContain("unreachable");
  });

  it("Cloudflare unreachable, a 5xx with a JSON body or a 429 is 502 and judges nothing, on any required call", async () => {
    for (const c of [{ transport: /\/dns_records$/ }, { fail: /\/dns_records$/, failStatus: 503 }, { fail: /^\/accounts$/, failStatus: 500 }, { fail: /\/user\/tokens\/verify$/, failStatus: 502 }, { fail: /suppressions$/, failStatus: 429 }] as Cfg[]) {
      cfg = c;
      const r = await post({ token: TOKEN });
      expect(r.status, JSON.stringify(c)).toBe(502); expect(r.body.name).toBe("provider_error");
      expect(await E.KV.get("token:v1")).toBeNull();
      expect((await settings()).token_permissions_json).toBeNull();
    }
  });

  it("D1: Read is optional: it passes with the database size, and a token that cannot list databases fails only that row, with its effect", async () => {
    let r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    const row = r.body.token.permissions.find((p: any) => p.name === "D1: Read");
    expect(row).toMatchObject({ ok: true, required: false }); expect(row.detail).toBe("ownsend: 4.0 MB");
    cfg.fail = /\/d1\/database/;
    r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body.token.permissions.find((p: any) => p.name === "D1: Read")).toMatchObject({ ok: false, required: false, effect: expect.stringMatching(/storage guard stays off/) });
    expect(r.body.token.permissions.filter((p: any) => p.required).every((p: any) => p.ok)).toBe(true);
  });
  it("a renamed events queue this Worker consumes is found by Queues: Read", async () => {
    cfg.queues = ["ownsend-acme-events", "ownsend-acme-jobs"]; cfg.consumers = { acct1: "ownsend" };
    const r = await post({ token: TOKEN });
    expect(r.body.token.permissions.find((p: any) => p.name === "Queues: Read").detail).toBe("ownsend-acme-events found");
  });

  it("several accounts: only a consumed jobs queue tells the account, not another queue", async () => {
    cfg.accounts = [{ id: "acct1", name: "Live" }, { id: "acct2", name: "Test" }];
    cfg.queues = ["acme-events", "acme-jobs"]; cfg.consumers = { acct1: "ownsend", acct2: "ownsend" };
    cfg.consumed = { acct1: /events$/, acct2: /jobs$/ }; // acct1's Worker consumes only an events queue: not enough
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(200); expect(r.body.token.account_id).toBe("acct2");
  });

  it("a missing ownsend-events queue passes Queues: Read with a note", async () => {
    cfg.queues = ["something-else"];
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body.token.permissions.find((p: any) => p.name === "Queues: Read").detail).toContain("not found yet");
  });

  it("a new token replaces the old one with its own permission results, in one batch", async () => {
    await connect();
    await E.DB.prepare("UPDATE settings SET token_permissions_json = '[{\"name\":\"old\"}]' WHERE id = 1").run();
    const r = await post({ token: TOKEN });
    expect(r.status).toBe(200);
    expect((await perms()).checks.map((p: any) => p.name)).toEqual(NAMES);
    // Results measured on another token are never shown for this one.
    await E.DB.prepare("UPDATE settings SET token_permissions_json = ?1 WHERE id = 1").bind(JSON.stringify({ fingerprint: "0000000000000000", checks: [{ name: "x" }] })).run();
    expect((await setup()).token.permissions).toBeNull();
  });

  it("a mutation without the dashboard Origin is refused", async () => {
    expect((await dash("POST", "/api/setup/token", { token: TOKEN }, { origin: null })).status).toBe(403);
    expect((await dash("POST", "/api/setup/test", { to: "a@example.org" }, { origin: null })).status).toBe(403);
  });
});

describe("steps 3 to 5", () => {
  beforeEach(async () => { await connect(); await seedDomain("dom_a", "a.example.com"); await seedDomain("dom_p", "p.example.com", false); });

  it("step 3 takes a sendable domain only and moves to step 4 (the app)", async () => {
    expect((await setup()).step).toBe(3);
    expect((await dash("POST", "/api/setup/domain", { domain_id: "dom_x" })).status).toBe(404);
    const p = await dash("POST", "/api/setup/domain", { domain_id: "dom_p" });
    expect(p.status).toBe(409); expect(p.body.name).toBe("domain_not_sendable");
    const r = await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    expect(r.status).toBe(200); expect(r.body.setup.domain).toEqual({ id: "dom_a", name: "a.example.com" }); expect(r.body.setup.step).toBe(4);
    expect((await settings()).wizard_step).toBe("4");
    expect(await audits("setup.domain")).toBe(1);
  });

  it("step 5 without a first app sends through the system app from ownsend@<domain> with a derived key, locks 60 s, and the outcome is the log's", async () => {
    let r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("domain_required");
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    expect((await dash("POST", "/api/setup/test", { to: "not an address" })).status).toBe(422);
    expect((await dash("POST", "/api/setup/test", { to: "Owner <owner@example.org>" })).status).toBe(422);
    r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.from).toEqual({ address: "ownsend@a.example.com", name: "Ownsend" });
    expect(calls[0].body.subject).toBe("Ownsend test message");
    expect(calls[0].body.text).not.toContain("ownsend.example.com"); // no host in the body: a replay from another host must match
    const t = r.body.setup.test;
    expect(t.to).toBe("owner@example.org"); expect(t.idempotency_key).toMatch(/^setup-test-[0-9a-f]{24}-0$/); expect(t.received_confirmed).toBe(false);
    expect(t.lock_until).toBeTruthy();
    expect(t.outcome).toMatchObject({ address: "owner@example.org", status: "sent", terminal: false, stale: false, submitted: true });
    expect(Array.isArray(t.outcome.evidence)).toBe(true);
    const att = await attemptRows();
    expect(att).toHaveLength(1);
    expect(att[0]).toMatchObject({ app_id: "app_system", idem_key: t.idempotency_key, key_id: null });
    expect(await audits("setup.test")).toBe(1);
    // Locked for 60 s.
    r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("too_soon");
  });

  it("after the lock, the same address replays (same attempt, no mail, nothing rewritten); a new address or a failed outcome is a new message", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const first = (await dash("POST", "/api/setup/test", { to: "owner@example.org" })).body.setup.test;
    await dash("POST", "/api/setup/received", { confirmed: true });
    await unlock();
    let r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(1);
    expect(r.body.setup.test).toMatchObject({ idempotency_key: first.idempotency_key, sent_at: first.sent_at, received_confirmed: true });
    expect((await curTest()).attempt_id).toBe((await attemptRows())[0].id);
    expect(await attemptRows()).toHaveLength(1);
    expect(await audits("setup.test")).toBe(1);
    // Another address: a new key at generation 0, a second mail.
    await unlock();
    r = await dash("POST", "/api/setup/test", { to: "other@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(2); expect(r.body.setup.test.idempotency_key).toMatch(/-0$/); expect(r.body.setup.test.idempotency_key).not.toBe(first.idempotency_key);
    expect(r.body.setup.test.outcome.address).toBe("other@example.org"); expect(r.body.setup.test.received_confirmed).toBe(false);
    // The earlier address bounced: sending to it again moves the generation on and really sends.
    await E.DB.prepare("UPDATE recipients SET status = 'bounced_hard', terminal = 1 WHERE address = 'other@example.org'").run();
    await unlock();
    r = await dash("POST", "/api/setup/test", { to: "other@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(3); expect(r.body.setup.test.idempotency_key).toMatch(/-1$/);
    expect(await attemptRows()).toHaveLength(3);
  });

  it("a replay across hosts is still a replay, and a 202 unknown is retried with a new generation", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    await sendTest(E, { to: "owner@example.org" }, actor, "a.ownsend.test");
    await unlock();
    await sendTest(E, { to: "owner@example.org" }, actor, "b.ownsend.test");
    expect(calls).toHaveLength(1);
    // Cloudflare never answers: 202 unknown; the next send is a new message, not a replay of the unknown.
    cfPlan({ status: 500 });
    await unlock();
    const r = await dash("POST", "/api/setup/test", { to: "unknown@example.org" });
    expect(r.status).toBe(200); expect(r.body.setup.test.outcome.status).toBe("unknown");
    cfPlan({});
    await unlock();
    const again = await dash("POST", "/api/setup/test", { to: "unknown@example.org" });
    expect(again.body.setup.test.idempotency_key).toMatch(/-1$/); expect(calls).toHaveLength(3);
  });

  it("a refused send leaves no claim, no lock and no audit; the next try is allowed at once", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    cfPlan({ status: 400, errors: [{ code: 1001, message: "nope" }] });
    const r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(502); expect(r.body.name).toBe("provider_error");
    const s = await state();
    expect(s.claim).toBeNull(); expect(s.lock_until).toBeNull(); expect((await curTest()).sent_at).toBeNull(); expect((await curTest()).next).toBe(1);
    expect((await setup()).test.outcome).toBeNull();
    expect(await audits("setup.test")).toBe(0);
    cfPlan({});
    expect((await dash("POST", "/api/setup/test", { to: "owner@example.org" })).status).toBe(200);
    expect((await curTest()).idempotency_key).toMatch(/-1$/); // the refused key is burnt for a day; the next try uses the next generation
    expect(calls).toHaveLength(2);
  });

  it("two simultaneous first sends collapse into one mail", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const [a, b] = await Promise.all([dash("POST", "/api/setup/test", { to: "owner@example.org" }), dash("POST", "/api/setup/test", { to: "owner@example.org" })]);
    expect([a.status, b.status].every((x) => x === 200 || x === 409)).toBe(true);
    expect(calls).toHaveLength(1);
    // The loser of the idempotency claim leaves its rejected row in the 7-day log (A14); one attempt went to Cloudflare.
    const live = (await E.DB.prepare("SELECT id FROM attempts WHERE state != 'rejected'").all<any>()).results;
    expect(live).toHaveLength(1);
    const s = await state();
    expect(s.claim).toBeNull(); expect((await curTest()).attempt_id).toBe(live[0].id);
    expect(s.lock_until).toBeTruthy();
    expect(await audits("setup.test")).toBe(1);
  });

  it("step 5 finishes only once Cloudflare reports delivered and the owner ticks received; a swept attempt reopens the step", async () => {
    await chooseA();
    expect((await dash("POST", "/api/setup/received", { confirmed: true })).body.name).toBe("test_required");
    await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    const id = (await attemptRows())[0].id;
    expect((await dash("POST", "/api/setup/received", { confirmed: "yes" })).status).toBe(422);
    let c = await dash("POST", "/api/setup/received", { confirmed: true });
    expect(c.body.setup.test.received_confirmed).toBe(true); expect(c.body.setup.step).toBe(5); expect(c.body.setup.app_skipped).toBe(true); // sent, not delivered
    await E.DB.prepare("UPDATE recipients SET status = 'delivered', terminal = 1, last_event_at = ?1 WHERE attempt_id = ?2").bind(new Date().toISOString(), id).run();
    expect((await setup()).step).toBe(5);
    expect((await settings()).wizard_step).toBe("5");
    c = await dash("POST", "/api/setup/received", { confirmed: false });
    expect(c.body.setup.step).toBe(5);
    await dash("POST", "/api/setup/received", { confirmed: true });
    await E.DB.prepare("DELETE FROM recipients WHERE attempt_id = ?1").bind(id).run(); await E.DB.prepare("DELETE FROM attempts WHERE id = ?1").bind(id).run();
    const s = await setup();
    expect(s.test.outcome).toBeNull(); expect(s.step).toBe(5);
    // The swept test is sent again as a new message.
    await unlock();
    const again = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(again.status).toBe(200); expect(calls).toHaveLength(2); expect(again.body.setup.test.idempotency_key).toMatch(/-1$/);
  });

  it("changing the domain resets the test but keeps the lock; the same domain again changes nothing", async () => {
    await seedDomain("dom_b", "b.example.com");
    await chooseA();
    const t1 = (await dash("POST", "/api/setup/test", { to: "owner@example.org" })).body.setup.test;
    let r = await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    expect(r.body.setup.test).toMatchObject({ sent_at: t1.sent_at, idempotency_key: t1.idempotency_key });
    expect(await audits("setup.domain")).toBe(1);
    r = await dash("POST", "/api/setup/domain", { domain_id: "dom_b" });
    expect(r.body.setup.test.outcome).toBeNull(); expect(r.body.setup.test.sent_at).toBeNull(); expect(r.body.setup.step).toBe(5);
    expect(r.body.setup.test.lock_until).toBe(t1.lock_until);
    expect((await dash("POST", "/api/setup/test", { to: "owner@example.org" })).body.name).toBe("too_soon");
  });

  it("a domain that stopped being sendable drops out of the state: GET says step 3, send and complete refuse", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    await E.DB.prepare("UPDATE domains SET sending_state = 'pending' WHERE id = 'dom_a'").run();
    const s = await setup();
    expect(s.step).toBe(3); expect(s.domain).toBeNull();
    const r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("domain_not_sendable");
    expect(calls).toHaveLength(0);
    expect((await dash("POST", "/api/setup/complete", {})).body.name).toBe("domain_required");
    // The choice is kept: once the domain is sendable again the test is where it was, no re-choose, no reset.
    expect((await state()).domain).toEqual({ id: "dom_a", name: "a.example.com" });
    await E.DB.prepare("UPDATE domains SET sending_state = 'verified' WHERE id = 'dom_a'").run();
    expect((await setup()).step).toBe(4);
  });

  it("a refusal after an earlier success, to a new or the same address, releases the lock and burns only that key", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const a = (await dash("POST", "/api/setup/test", { to: "a@example.org" })).body.setup.test;
    await dash("POST", "/api/setup/received", { confirmed: true });
    await unlock();
    cfPlan({ status: 400, errors: [{ code: 1001, message: "nope" }] });
    let r = await dash("POST", "/api/setup/test", { to: "b@example.org" });
    expect(r.status).toBe(502);
    let s = await state();
    expect(s.lock_until).toBeNull(); expect(s.claim).toBeNull();
    // The screen now shows b (nothing sent yet), a's record is intact.
    let v = await setup();
    expect(v.test.to).toBe("b@example.org"); expect(v.test.outcome).toBeNull(); expect(v.test.sent_at).toBeNull();
    cfPlan({});
    r = await dash("POST", "/api/setup/test", { to: "b@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(3); expect(r.body.setup.test.idempotency_key).toMatch(/-1$/); // the refused call counts too
    // Back to a: a replay of a's attempt, with its tick, no audit.
    await unlock();
    r = await dash("POST", "/api/setup/test", { to: "a@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(3);
    expect(r.body.setup.test).toMatchObject({ to: "a@example.org", idempotency_key: a.idempotency_key, sent_at: a.sent_at, received_confirmed: true });
    expect(await audits("setup.test")).toBe(2);
    // Same address, next generation refused: lock released, next try moves on again.
    await E.DB.prepare("UPDATE recipients SET status = 'bounced_hard', terminal = 1 WHERE address = 'a@example.org'").run();
    await unlock(); cfPlan({ status: 400, errors: [{ code: 1001, message: "nope" }] });
    expect((await dash("POST", "/api/setup/test", { to: "a@example.org" })).status).toBe(502);
    s = await state(); expect(s.lock_until).toBeNull();
    cfPlan({});
    r = await dash("POST", "/api/setup/test", { to: "a@example.org" });
    expect(r.status).toBe(200); expect(r.body.setup.test.idempotency_key).toMatch(/-2$/); expect(calls).toHaveLength(5);
  });

  it("a claim left by a crash is resumed with the same key, and a stale outcome moves the generation on", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    await dash("POST", "/api/setup/test", { to: "a@example.org" });
    const rec = await curTest();
    // Pretend the recording after the send was lost: the claim is back, the record gone.
    const s = await state(); s.claim = { key: rec.idempotency_key, hash: s.current, to: "a@example.org", generation: 0 }; delete s.tests[s.current]; s.lock_until = null; await putState(s);
    const r = await dash("POST", "/api/setup/test", { to: "a@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(1); // the replay
    expect(r.body.setup.test.idempotency_key).toBe(rec.idempotency_key); expect((await curTest()).attempt_id).toBe(rec.attempt_id);
    expect((await state()).claim).toBeNull();
    await E.DB.prepare("UPDATE recipients SET stale = 1 WHERE attempt_id = ?1").bind(rec.attempt_id).run();
    await unlock();
    expect((await dash("POST", "/api/setup/test", { to: "a@example.org" })).body.setup.test.idempotency_key).toMatch(/-1$/);
    expect(calls).toHaveLength(2);
  });

  it("complete needs the token and a domain, validates the app, records it, clears wizard_step and audits once", async () => {
    let r = await dash("POST", "/api/setup/complete", {});
    expect(r.status).toBe(409); expect(r.body.name).toBe("domain_required");
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    expect((await dash("POST", "/api/setup/complete", { app: "app_x" })).status).toBe(422);
    expect((await dash("POST", "/api/setup/complete", { app: { id: 5 } })).status).toBe(422);
    expect((await dash("POST", "/api/setup/complete", { app: { id: "app_nope" } })).status).toBe(404);
    expect((await dash("POST", "/api/setup/complete", { app: { id: "app_system" } })).status).toBe(404);
    const archived = await appWithKey({ name: "old", grants: ["dom_a"] });
    await dash("POST", `/api/apps/${archived.app.id}/archive`);
    expect((await dash("POST", "/api/setup/complete", { app: { id: archived.app.id } })).status).toBe(404);
    expect((await state()).completed_at).toBeNull();
    const { app } = await appWithKey({ name: "billing", grants: ["dom_a"] });
    r = await dash("POST", "/api/setup/complete", { app: { id: app.id, name: "renamed-by-client" } });
    expect(r.status).toBe(200);
    expect(r.body.setup.app).toMatchObject({ id: app.id, name: "billing" });
    expect(r.body.setup.step).toBeNull(); expect(r.body.setup.completed_at).toBeTruthy();
    expect((await settings()).wizard_step).toBeNull();
    expect((await dash("GET", "/api/whoami")).body.setup_step).toBeNull();
    expect(await audits("setup.complete")).toBe(1);
    // Complete again (Skip, or a retry) keeps the first completion time and the app, and audits nothing more.
    const again = await dash("POST", "/api/setup/complete", {});
    expect(again.body.setup.completed_at).toBe(r.body.setup.completed_at); expect(again.body.setup.app).toMatchObject({ id: app.id, name: "billing" });
    expect(await audits("setup.complete")).toBe(1);
    // Completion wins over a token removed later: the dashboard stays open; re-completing needs a token.
    await E.KV.delete("token:v1");
    expect((await setup()).step).toBeNull();
    expect((await dash("POST", "/api/setup/complete", {})).body.name).toBe("token_required");
    // A new token afterwards is accepted (the only rotate path until Settings has one) and keeps the wizard complete.
    expect((await dash("POST", "/api/setup/token", { token: TOKEN })).status).toBe(200);
    expect((await setup()).step).toBeNull();
  });

  it("Skip (complete without an app) ends the wizard with no app recorded", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const r = await dash("POST", "/api/setup/complete", {});
    expect(r.status).toBe(200); expect(r.body.setup.app).toBeNull(); expect(r.body.setup.step).toBeNull();
    expect((await dash("GET", "/api/whoami")).body.setup_step).toBeNull();
  });
});

describe("step 4 (first app and key) and the test sent with it", () => {
  beforeEach(async () => { await connect(); await seedDomain("dom_a", "a.example.com"); await seedDomain("dom_b", "b.example.com"); });
  const keyRows = (appId: string) => E.DB.prepare("SELECT id, prefix, state FROM keys WHERE app_id = ?1").bind(appId).all<any>().then((r) => r.results);
  const grantsOf = (appId: string) => E.DB.prepare("SELECT domain_id FROM grants WHERE app_id = ?1 ORDER BY domain_id").bind(appId).all<any>().then((r) => r.results.map((x) => x.domain_id));

  it("needs the domain; creates the app granted to it with a key shown once; a second create is refused; skip after an app changes nothing", async () => {
    let r = await dash("POST", "/api/setup/app", { name: "Billing" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("domain_required");
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    expect((await setup()).step).toBe(4);
    expect((await dash("POST", "/api/setup/app", { name: "ownsend" })).status).toBe(422);
    r = await dash("POST", "/api/setup/app", { name: "Billing" });
    expect(r.status).toBe(200);
    expect(r.body.key).toMatch(/^os_live_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    const secret = r.body.key as string;
    expect(r.body.app).toEqual({ id: r.body.setup.app.id, name: "Billing" }); expect(r.body.warning).toBeNull();
    const app = r.body.setup.app;
    expect(app).toMatchObject({ name: "Billing", key_prefix: r.body.key.slice(0, 16) });
    expect(r.body.setup.step).toBe(5); expect(r.body.setup.app_skipped).toBe(false);
    expect(r.body.setup.test.from).toEqual({ address: "billing@a.example.com", name: "Billing" });
    expect(await grantsOf(app.id)).toEqual(["dom_a"]);
    expect((await state()).app_key_id).toBe((await keyRows(app.id))[0].id);
    r = await dash("POST", "/api/setup/app", { name: "Other" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("app_exists");
    r = await skipApp();
    expect(r.status).toBe(200); expect(r.body.setup.app.id).toBe(app.id); expect(r.body.setup.app_skipped).toBe(false); expect(r.body.key).toBeNull();
    // GET carries the key's prefix, never the key.
    const got = JSON.stringify((await dash("GET", "/api/setup")).body);
    expect(got).toContain(app.key_prefix); expect(got).not.toContain(secret);
  });

  it("skip moves to the test with no app; the test then goes through the system app", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const r = await skipApp();
    expect(r.body.setup.step).toBe(5); expect(r.body.setup.app).toBeNull(); expect(r.body.setup.app_skipped).toBe(true);
    expect(r.body.setup.test.from).toEqual({ address: "ownsend@a.example.com", name: "Ownsend" });
    await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect((await attemptRows())[0]).toMatchObject({ app_id: "app_system", key_id: null });
  });

  it("with a first app the test is that app's send with its key: From is the app on the domain, the attempt carries app and key, the audit names the app", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const { setup: st } = (await dash("POST", "/api/setup/app", { name: "Shop Mail" })).body;
    const r = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.from).toEqual({ address: "shop-mail@a.example.com", name: "Shop Mail" });
    expect(calls[0].body.text).toContain("sent by the app Shop Mail with its key");
    const keys = await keyRows(st.app.id);
    expect((await attemptRows())[0]).toMatchObject({ app_id: st.app.id, key_id: keys[0].id });
    const au = await E.DB.prepare("SELECT detail_json FROM audit WHERE action = 'setup.test'").first<any>();
    expect(JSON.parse(au.detail_json)).toMatchObject({ app: "Shop Mail", domain: "a.example.com" });
    // A paused app cannot send the test; resumed, the same key replays (no second mail).
    await dash("POST", `/api/apps/${st.app.id}/pause`, { reason: "hold" });
    await unlock();
    let p = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(p.status).toBe(409); expect(p.body.name).toBe("app_paused");
    await dash("POST", `/api/apps/${st.app.id}/resume`);
    p = await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(p.status).toBe(200); expect(calls).toHaveLength(1);
  });

  it("an archived first app drops out: the step goes back to 4, and a new test goes through the system app under its own key", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const { setup: st } = (await dash("POST", "/api/setup/app", { name: "Billing" })).body;
    const first = (await dash("POST", "/api/setup/test", { to: "owner@example.org" })).body.setup.test;
    await dash("POST", `/api/apps/${st.app.id}/archive`);
    const s = await setup();
    expect(s.app).toBeNull(); expect(s.step).toBe(4);
    await skipApp(); await unlock();
    const second = (await dash("POST", "/api/setup/test", { to: "owner@example.org" })).body.setup.test;
    expect(second.idempotency_key).not.toBe(first.idempotency_key);
    expect(calls).toHaveLength(2);
    expect(calls[1].body.from).toEqual({ address: "ownsend@a.example.com", name: "Ownsend" });
  });

  it("choosing another domain grants it to the first app, so the test still sends as the app", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const { setup: st } = (await dash("POST", "/api/setup/app", { name: "Billing" })).body;
    const r = await dash("POST", "/api/setup/domain", { domain_id: "dom_b" });
    expect(r.body.setup.step).toBe(5); expect(r.body.setup.test.from).toEqual({ address: "billing@b.example.com", name: "Billing" });
    expect(await grantsOf(st.app.id)).toEqual(["dom_a", "dom_b"]);
    await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(calls[0].body.from.address).toBe("billing@b.example.com");
  });

  it("a key in grace still sends the test as the app; once revoked the shown sender and the send both fall back to the system app", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const { setup: st } = (await dash("POST", "/api/setup/app", { name: "Billing" })).body;
    const kid = (await keyRows(st.app.id))[0].id;
    await E.DB.prepare("UPDATE keys SET state = 'grace', grace_until = ?1 WHERE id = ?2").bind(new Date(Date.now() + 3600_000).toISOString(), kid).run();
    expect((await setup()).test.from.address).toBe("billing@a.example.com");
    await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect((await attemptRows())[0]).toMatchObject({ app_id: st.app.id, key_id: kid });
    await E.DB.prepare("UPDATE keys SET state = 'revoked', grace_until = NULL WHERE id = ?1").bind(kid).run();
    const s = await setup();
    expect(s.test.from.address).toBe("ownsend@a.example.com"); expect(s.app.key_prefix).toBeNull(); expect(s.step).toBe(5);
    await unlock();
    await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect(calls).toHaveLength(2); expect(calls[1].body.from.address).toBe("ownsend@a.example.com");
  });

  it("complete after the keyed test records the first app without a body; complete needs the claim", async () => {
    await dash("POST", "/api/setup/domain", { domain_id: "dom_a" });
    const { setup: st } = (await dash("POST", "/api/setup/app", { name: "Billing" })).body;
    await dash("POST", "/api/setup/test", { to: "owner@example.org" });
    expect((await attemptRows())[0].app_id).toBe(st.app.id);
    const kv = await state(); const claimedAt = kv.claimed_at; kv.claimed_at = null; await putState(kv);
    const refused = await dash("POST", "/api/setup/complete", {});
    expect(refused.status).toBe(409); expect(refused.body.name).toBe("claim_required");
    kv.claimed_at = claimedAt; await putState(kv);
    const r = await dash("POST", "/api/setup/complete", {});
    expect(r.status).toBe(200); expect(r.body.setup.app).toMatchObject({ id: st.app.id, name: "Billing" }); expect(r.body.setup.step).toBeNull();
    const au = await E.DB.prepare("SELECT detail_json FROM audit WHERE action = 'setup.complete'").first<any>();
    expect(JSON.parse(au.detail_json)).toEqual({ domain: "a.example.com", app: "Billing" });
  });
});
