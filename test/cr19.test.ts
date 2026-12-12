import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { E, resetFake, onCf, onOther } from "./send";
import { INSTALL_TOKEN_PERMISSIONS } from "../src/install";

/**
 * "Set up Access for me" on the pre-Access install page. A fake Cloudflare answers the token, Worker, Access and
 * secrets endpoints; every test checks what was created, what was refused and that the token is never kept.
 */
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const fresh = { ...env, TEAM_DOMAIN: "", POLICY_AUD: "" } as Env;
const HOST = "courier.acme.workers.dev";
const TOKEN = "abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const ACCT = "acct0123456789abcdef";
const IP = "203.0.113.9";

const ok = (result: unknown, extra: Record<string, unknown> = {}) => Response.json({ success: true, errors: [], messages: [], result, ...extra });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });

interface Cfg { notEnabled?: boolean; deny?: RegExp; down?: RegExp; noWorker?: boolean; noOrg?: boolean; apps?: any[]; policies?: Record<string, any[]>; echoToken?: RegExp }
let log: { method: string; path: string; body: any }[] = [];
let cfg: Cfg = {};
function fakeCf() {
  log = []; cfg.apps ??= []; cfg.policies ??= {};
  onCf(async (input, init) => {
    const u = new URL(String(input)); const path = u.pathname.replace("/client/v4", ""); const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : null;
    log.push({ method, path, body });
    if (cfg.down?.test(path)) return err(503, 10000, "down");
    if (cfg.notEnabled && path === `/accounts/${ACCT}/access/organizations`) return err(403, 9999, "access.api.error.not_enabled: Access is not enabled. Visit the Access dashboard at https://dash.cloudflare.com/ and click the 'Enable Access' button.");
    if (cfg.deny?.test(`${method} ${path}`)) return err(403, 10000, "Authentication error");
    if (cfg.echoToken?.test(path)) return err(400, 10000, `bad request for ${(init?.headers as Record<string, string>)?.Authorization ?? ""}`);
    if (path === "/accounts") return ok([{ id: ACCT, name: "Acme" }], { result_info: { total_count: 1, page: 1, per_page: 50 } });
    if (path === "/user/tokens/verify") return ok({ id: "tok1", status: "active" });
    // The real script GET answers with the raw bundle (multipart/javascript), never JSON; only the secrets list is JSON.
    if (path === `/accounts/${ACCT}/workers/scripts/courier`) return cfg.noWorker ? err(404, 10007, "workers.api.error.script_not_found") : new Response("var __defProp = Object.defineProperty;", { headers: { "content-type": "application/javascript" } });
    if (path === `/accounts/${ACCT}/workers/scripts/courier/secrets` && method === "GET") return cfg.noWorker ? err(404, 10007, "workers.api.error.script_not_found") : ok([{ name: "ENCRYPTION_KEY", type: "secret_text" }]);
    if (path === `/accounts/${ACCT}/access/organizations`) return cfg.noOrg ? err(404, 12130, "access.api.error.not_found") : ok({ name: "Acme", auth_domain: "acme.cloudflareaccess.com" });
    if (path === `/accounts/${ACCT}/access/apps` && method === "GET") { const dom = u.searchParams.get("domain"); const list = cfg.apps!.filter((a) => !dom || a.domain === dom || (a.self_hosted_domains ?? []).includes(dom)); return ok(list, { result_info: { total_count: list.length } }); }
    if (path === `/accounts/${ACCT}/access/apps` && method === "POST") { const app = { id: `app_${cfg.apps!.length + 1}`, aud: "a".repeat(64), ...body }; cfg.apps!.push(app); return ok(app, {}); }
    const pm = path.match(new RegExp(`^/accounts/${ACCT}/access/apps/([^/]+)/policies$`));
    if (pm && method === "GET") { const all = cfg.policies![pm[1]] ?? []; const per = Number(u.searchParams.get("per_page") ?? 100), page = Number(u.searchParams.get("page") ?? 1); return ok(all.slice((page - 1) * per, page * per), { result_info: { total_count: all.length } }); }
    if (pm && method === "POST") { (cfg.policies![pm[1]] ??= []).push({ id: `pol_${Date.now()}`, ...body }); return ok({ id: "pol", ...body }); }
    if (path === `/accounts/${ACCT}/workers/scripts/courier/secrets` && method === "PUT") return ok({ name: body.name, type: "secret_text" });
    return err(404, 7000, `no route ${path}`);
  });
  onOther(async () => new Response("no", { status: 404 }));
}
async function post(body: unknown, e: Env = fresh, ip = IP) {
  const r = await worker.fetch(new Request(`https://${HOST}/app/install/access`, { method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify(body) }), e, ctx);
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const secretsPut = () => log.filter((l) => l.method === "PUT" && l.path.endsWith("/secrets")).map((l) => l.body);
const auditRows = () => E.DB.prepare("SELECT action, target, detail_json FROM audit WHERE action = 'install_access'").all<{ action: string; target: string; detail_json: string }>().then((r) => r.results);

beforeEach(async () => {
  resetFake(); cfg = {}; fakeCf(); await E.KV.delete("account:v1"); await E.KV.delete("worker:v1");
  await E.DB.prepare("DELETE FROM audit WHERE action = 'install_access'").run();
  const keys = await E.KV.list({ prefix: "install:rl:" }); for (const k of keys.keys) await E.KV.delete(k.name);
});

describe("set up Access for me", () => {
  it("creates the application for this host, allows the email, sets both secrets, audits, and keeps nothing of the token", async () => {
    const r = await post({ email: "Owner@Example.com", token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, host: HOST, account_id: ACCT, team_domain: "https://acme.cloudflareaccess.com", app_id: "app_1", reused_app: false, email: "owner@example.com" });
    const create = log.find((l) => l.method === "POST" && l.path.endsWith("/access/apps"))!.body;
    expect(create).toMatchObject({ name: "Ownsend", type: "self_hosted", domain: `${HOST}/app`, self_hosted_domains: [`${HOST}/app`, `${HOST}/app/*`], session_duration: "24h", app_launcher_visible: false });
    const policy = log.find((l) => l.method === "POST" && /\/policies$/.test(l.path))!;
    expect(policy.path).toBe(`/accounts/${ACCT}/access/apps/app_1/policies`);
    expect(policy.body).toMatchObject({ decision: "allow", include: [{ email: { email: "owner@example.com" } }] });
    expect(secretsPut()).toEqual([{ name: "TEAM_DOMAIN", text: "https://acme.cloudflareaccess.com", type: "secret_text" }, { name: "POLICY_AUD", text: "a".repeat(64), type: "secret_text" }]);
    // The Worker was checked to belong to the token's account before anything was created.
    const order = log.map((l) => l.path);
    const w = order.indexOf(`/accounts/${ACCT}/workers/scripts/courier/secrets`), o = order.indexOf(`/accounts/${ACCT}/access/organizations`);
    expect(w).toBeGreaterThanOrEqual(0); expect(o).toBeGreaterThan(w);
    expect(log.some((l) => l.path === `/accounts/${ACCT}/workers/scripts/courier`)).toBe(false); // the raw-bundle endpoint is never asked
    const rows = await auditRows();
    expect(rows).toHaveLength(1); expect(rows[0].target).toBe("app_1");
    expect(JSON.parse(rows[0].detail_json)).toMatchObject({ host: HOST, email: "owner@example.com", account_id: ACCT, reused_app: false });
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    expect(await E.KV.get("token:v1")).toBeNull();
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
  });

  it("a renamed project: the script name comes from the workers.dev host, not from WORKER_NAME", async () => {
    const { workerNameFromHost } = await import("../src/attlinks");
    expect(workerNameFromHost("courier-acme.acme-1a2.workers.dev")).toBe("courier-acme");
    expect(workerNameFromHost("courier.example.com")).toBeUndefined();
    expect(workerNameFromHost("abc1234-courier.acme.workers.dev")).toBe("abc1234-courier"); // a preview host names the preview, which is why the template turns previews off
    cfg.noWorker = true; // the fake account has only a script named "courier"
    const r = await worker.fetch(new Request(`https://courier-acme.acme.workers.dev/app/install/access`, { method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": IP }, body: JSON.stringify({ email: "o@example.com", token: TOKEN }) }), fresh, ctx);
    const body = await r.json() as any;
    expect(r.status).toBe(422); expect(body.message).toContain("no Worker named courier-acme");
    expect(log.some((l) => l.path === `/accounts/${ACCT}/workers/scripts/courier-acme/secrets`)).toBe(true);
    // The install page's JSON names it too, and the name is remembered for requests on other hosts.
    const j = await (await worker.fetch(new Request(`https://courier-acme.acme.workers.dev/app/install.json`), fresh, ctx)).json() as any;
    expect(j.worker_name).toBe("courier-acme");
    expect(await fresh.KV.get("worker:v1")).toBe("courier-acme");
  });

  it("a fresh account where Zero Trust was never enabled: says so, not that the token lacks a permission", async () => {
    cfg.notEnabled = true;
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ name: "zero_trust_not_set_up", failure: { step: "organization" } });
    expect(r.body.message).toContain("pick a team name");
    expect(r.body.message).not.toContain("The token needs");
  });

  it("refuses a token whose account does not own this Worker, before any Access call", async () => {
    cfg.noWorker = true;
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ name: "worker_not_found", failure: { step: "worker" } });
    expect(r.body.message).toContain("no Worker named courier");
    expect(log.some((l) => l.path.includes("/access/"))).toBe(false);
    expect(secretsPut()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it("an invalid token, a bad email and a token reaching several accounts are 422 with the step 'token'", async () => {
    expect((await post({ email: "o@example.com", token: "short" })).body).toMatchObject({ statusCode: 422, name: "token_invalid" });
    expect((await post({ email: "nope", token: TOKEN })).body).toMatchObject({ statusCode: 422, name: "validation_error" });
    onCf(async (input) => { const p = new URL(String(input)).pathname; return p.endsWith("/accounts") ? ok([{ id: ACCT, name: "Acme" }, { id: "acct2", name: "Other" }], { result_info: { total_count: 2 } }) : err(404, 7000, "no"); });
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.body).toMatchObject({ statusCode: 422, name: "account_required", failure: { step: "token" } });
    expect(r.body.details.accounts.map((a: any) => a.id)).toContain("acct2");
  });

  it("without a Zero Trust organization it says so and creates nothing", async () => {
    cfg.noOrg = true;
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.body).toMatchObject({ statusCode: 422, name: "zero_trust_not_set_up", failure: { step: "organization" } });
    expect(r.body.message).toContain("one.dash.cloudflare.com");
    expect(log.some((l) => l.method === "POST")).toBe(false);
  });

  it("a refusal names the step and the missing permission; a refusal at the secrets step hands back the team domain and the AUD for the manual steps", async () => {
    cfg.deny = /GET .*\/access\/organizations$/;
    let r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.body).toMatchObject({ statusCode: 422, name: "token_permissions", failure: { step: "organization", permission: expect.stringMatching(/Access: Organizations/) } });
    expect(cfg.apps).toEqual([]);

    cfg.deny = /PUT .*\/secrets$/;
    r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.body).toMatchObject({ statusCode: 422, name: "token_permissions", failure: { step: "secrets", permission: expect.stringMatching(/Workers Scripts/), team_domain: "https://acme.cloudflareaccess.com", aud: "a".repeat(64), app_id: "app_1" } });
    expect(cfg.apps).toHaveLength(1); expect(cfg.policies!.app_1).toHaveLength(1);
    expect(await auditRows()).toEqual([]);

    // The retry after the permission was added reuses the application and its policy: nothing is created twice.
    cfg.deny = undefined; log = [];
    r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, reused_app: true, app_id: "app_1" });
    expect(cfg.apps).toHaveLength(1); expect(cfg.policies!.app_1).toHaveLength(1);
    expect(secretsPut()).toHaveLength(2);
  });

  it("an application already on the domain gets an allow policy for the email unless one admits exactly that email; precedence is unique; Cloudflare 5xx is 502", async () => {
    cfg.apps = [{ id: "app_old", aud: "b".repeat(64), type: "self_hosted", domain: `${HOST}/app`, self_hosted_domains: [`${HOST}/app`, `${HOST}/app/*`] }];
    // A policy that names the email but requires something else does not count; precedences 1 and 3 exist, so the new one is 4.
    cfg.policies = { app_old: [
      { id: "p1", decision: "allow", precedence: 1, include: [{ email: { email: "someone@else.example" } }] },
      { id: "p2", decision: "allow", precedence: 3, include: [{ email: { email: "o@example.com" } }], require: [{ group: { id: "g1" } }] },
    ] };
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ reused_app: true, app_id: "app_old" });
    expect(cfg.policies.app_old).toHaveLength(3);
    expect(cfg.policies.app_old[2]).toMatchObject({ decision: "allow", include: [{ email: { email: "o@example.com" } }], precedence: 4 });
    expect(secretsPut()[1]).toMatchObject({ name: "POLICY_AUD", text: "b".repeat(64) });
    // Exactly-admitting policy present: nothing added.
    cfg.policies.app_old = [{ id: "p3", decision: "allow", precedence: 1, include: [{ email: { email: "O@example.com" } }], require: [], exclude: [] }];
    await post({ email: "o@example.com", token: TOKEN });
    expect(cfg.policies.app_old).toHaveLength(1);

    cfg.down = /\/access\/apps$/;
    const d = await post({ email: "o@example.com", token: TOKEN });
    expect(d.body).toMatchObject({ statusCode: 502, name: "provider_error", failure: { step: "application", team_domain: "https://acme.cloudflareaccess.com" } });
  });

  it("policies are read across pages: an exactly-admitting policy on page two is found and precedence stays unique", async () => {
    cfg.apps = [{ id: "app_big", aud: "d".repeat(64), type: "self_hosted", domain: `${HOST}/app`, self_hosted_domains: [`${HOST}/app`, `${HOST}/app/*`] }];
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, decision: "allow", precedence: i + 1, include: [{ email: { email: `u${i}@else.example` } }] }));
    cfg.policies = { app_big: [...many, { id: "p100", decision: "allow", precedence: 250, include: [{ email: { email: "o@example.com" } }] }] };
    let r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(200); expect(cfg.policies.app_big).toHaveLength(101);
    cfg.policies.app_big[100].include = [{ email: { email: "x@else.example" } }];
    r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(200); expect(cfg.policies.app_big).toHaveLength(102); expect(cfg.policies.app_big[101].precedence).toBe(251);
  });

  it("an application on the domain that also covers other destinations is refused, untouched", async () => {
    cfg.apps = [{ id: "app_shared", aud: "c".repeat(64), type: "self_hosted", domain: `${HOST}/app`, self_hosted_domains: [`${HOST}/app`, `${HOST}/app/*`, "admin.acme.example"] }];
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.body).toMatchObject({ statusCode: 422, name: "application_shared", failure: { step: "application", app_id: "app_shared", team_domain: "https://acme.cloudflareaccess.com" } });
    expect(log.some((l) => l.method === "POST" || l.method === "PUT")).toBe(false);
    expect(cfg.apps).toHaveLength(1);
    // A Worker or private-network destination next to ours is just as shared, even with the same hostnames.
    cfg.apps = [{ id: "app_mixed", aud: "c".repeat(64), type: "self_hosted", domain: `${HOST}/app`, self_hosted_domains: [`${HOST}/app`, `${HOST}/app/*`], destinations: [{ type: "public", uri: `${HOST}/app` }, { type: "private", hostname: "db.internal" }] }];
    expect((await post({ email: "o@example.com", token: TOKEN })).body.name).toBe("application_shared");
  });

  it("the token never comes back, even when Cloudflare echoes it in an error", async () => {
    cfg.echoToken = /\/access\/organizations$/;
    const r = await post({ email: "o@example.com", token: TOKEN });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
    expect(r.body.message).toContain("[token]");
    // Long echoes are redacted before truncation: no prefix of the token survives the cut.
    onCf(async (input, init) => { const p = new URL(String(input)).pathname; if (p.endsWith("/access/organizations")) return err(400, 10000, "x".repeat(590) + ` ${(init?.headers as Record<string, string>).Authorization}`); if (p.endsWith("/accounts")) return ok([{ id: ACCT, name: "Acme" }], { result_info: { total_count: 1 } }); if (p.endsWith("/user/tokens/verify")) return ok({ status: "active" }); if (p.endsWith("/secrets")) return ok([]); return err(404, 7000, "no"); });
    const r2 = await post({ email: "o@example.com", token: TOKEN });
    expect(r2.status).toBe(422);
    expect(r2.body.message).not.toContain(TOKEN.slice(0, 8));
  });

  it("malformed requests are not charged against the limit; over the limit nothing is written", async () => {
    for (let i = 0; i < 10; i++) await post({ email: "nope", token: TOKEN }, fresh, "198.51.100.5");
    expect(await E.KV.get("install:rl:198.51.100.5")).toBeNull();
    cfg.noWorker = true;
    for (let i = 0; i < 6; i++) expect((await post({ email: "o@example.com", token: TOKEN }, fresh, "198.51.100.5")).status).toBe(422);
    expect((await E.KV.get<{ n: number }>("install:rl:198.51.100.5", "json"))!.n).toBe(6);
    expect((await post({ email: "o@example.com", token: TOKEN }, fresh, "198.51.100.5")).status).toBe(429);
    expect((await E.KV.get<{ n: number }>("install:rl:198.51.100.5", "json"))!.n).toBe(6);
    // A corrupt counter counts as fresh instead of failing the request; a KV read failure fails closed with 503.
    await E.KV.put("install:rl:198.51.100.6", "not json");
    expect((await post({ email: "o@example.com", token: TOKEN }, fresh, "198.51.100.6")).status).toBe(422);
    const broken = { ...fresh, KV: { ...fresh.KV, get: async () => { throw new Error("kv down"); } } } as unknown as Env;
    expect((await post({ email: "o@example.com", token: TOKEN }, broken, "198.51.100.7")).body).toMatchObject({ statusCode: 503, name: "rate_limit_unavailable" });
    // Global exhaustion is judged before any write: a new client over the global limit leaves no counter behind.
    await E.KV.put("install:rl:*", JSON.stringify({ n: 30, until: Math.floor(Date.now() / 1000) + 3600 }));
    expect((await post({ email: "o@example.com", token: TOKEN }, fresh, "198.51.100.8")).status).toBe(429);
    expect(await E.KV.get("install:rl:198.51.100.8")).toBeNull();
  });

  it("is rate-limited per client, and absent once Access is configured", async () => {
    let last = 0;
    for (let i = 0; i < 7; i++) { cfg.noWorker = true; last = (await post({ email: "o@example.com", token: TOKEN }, fresh, "198.51.100.1")).status; }
    expect(last).toBe(429);
    expect((await post({ email: "o@example.com", token: TOKEN }, fresh, "198.51.100.2")).status).toBe(422); // another client still gets through
    // With TEAM_DOMAIN and POLICY_AUD set the gate is up: the route needs an Access JWT like everything else.
    const gated = await worker.fetch(new Request(`https://${HOST}/app/install/access`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), env as Env, ctx);
    expect(gated.status).toBe(401);
  });

  it("the page carries the form and the same permission list as the server; install.json names PUBLIC_HOST when set", async () => {
    const st = await worker.fetch(new Request(`https://${HOST}/app/install.json`), { ...fresh, PUBLIC_HOST: "courier.acme.example" } as Env, ctx);
    expect(((await st.json()) as { host: string }).host).toBe("courier.acme.example");
    const page = await worker.fetch(new Request(`https://${HOST}/app/`), fresh, ctx);
    const html = await page.text();
    expect(html).toContain('id="form"'); expect(html).toContain("/app/install/access");
    const m = html.match(/const INSTALL_TOKEN_PERMISSIONS = (\[.*?\]\]);/);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1])).toEqual(INSTALL_TOKEN_PERMISSIONS);
  });
});
