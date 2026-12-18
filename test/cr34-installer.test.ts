import { describe, it, expect, beforeEach } from "vitest";
import { handle, type InstallerEnv } from "../installer/src/index";
import { STEPS, UPDATE_STEPS, SCOPES, OWNSEND_GROUPS, type Manifest } from "../installer/src/install";
import { unseal, seal, b64u } from "../installer/src/session";
import { SIGNIN_SCOPES } from "../installer/src/signin";

/** the OAuth installer on install.ownsend.dev, against a fake Cloudflare (OAuth, API) and a fake new Ownsend. */
const ORIGIN = "https://install.ownsend.dev";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const ACCT = "0123456789abcdef0123456789abcdef";
const GRANT = "oauth-access-token-xyz";

const manifest: Manifest = {
  version: "9.9.9", compatibility_date: "2026-11-01", compatibility_flags: ["nodejs_compat"],
  vars: { OWNSEND_VERSION: "9.9.9", D1_DATABASE_NAME: "ownsend" }, crons: ["*/5 * * * *", "17 3 * * *"],
  d1: { binding: "DB", name: "ownsend" }, kv: { binding: "KV", title: "ownsend" }, r2: { binding: "R2", bucket: "ownsend" },
  queues: { producers: [{ binding: "JOBS", queue: "ownsend-jobs" }], consumers: [{ queue: "ownsend-jobs", max_batch_size: 10, max_batch_timeout: 5, max_retries: 3, dead_letter_queue: "ownsend-jobs-dlq" }, { queue: "ownsend-jobs-dlq", max_batch_size: 10 }] },
  assets: { binding: "ASSETS", run_worker_first: true, files: [{ path: "index.html", hash: "a".repeat(32), size: 5, type: "text/html" }, { path: "app.js", hash: "b".repeat(32), size: 3, type: "text/javascript" }] },
  migrations: [{ name: "0001_init.sql", sql: "CREATE TABLE settings (id INTEGER, owner_sub TEXT);" }],
};
const ASSET_FILES: Record<string, string> = { "/install/bundle/manifest.json": JSON.stringify(manifest), "/install/bundle/worker.js": "export default {}", "/install/bundle/files/index.html": "hello", "/install/bundle/files/app.js": "x=1", "/install/": "<html>installer</html>" };
const assets = { fetch: async (r: Request | string) => { const p = new URL(typeof r === "string" ? r : r.url).pathname; return p in ASSET_FILES ? new Response(ASSET_FILES[p]) : new Response("nf", { status: 404 }); } } as unknown as Fetcher;
const env: InstallerEnv = { ASSETS: assets, INSTALLER_KEY: KEY, OAUTH_CLIENT_ID: "client123", PUBLIC_ORIGIN: ORIGIN };

// ---- Fake Cloudflare -----------------------------------------------------------------------------------------------------
interface World { d1Down?: boolean; d1ListHides?: string; kvName?: string; bindingsOf?: Record<string, any[]>; secretValues?: string[]; reenrollCalls?: { auth: string | null; path?: string }[]; reenrollAnswers?: (() => Response)[]; customRedirect?: boolean; passkeyHost?: string; domains?: { hostname: string; service: string; zone_id?: string }[]; dns?: { name: string; type: string }[]; customDown?: number; customFetches?: string[]; workers: Set<string>; d1: { uuid: string; name: string; owner?: boolean; token?: boolean; mode?: string }[]; kv: { id: string; title: string }[]; r2: Set<string>; queues: { queue_id: string; queue_name: string; consumers: string[] }[]; subdomain: string | null; secrets: Set<string>; tokens: any[]; revoked: string[]; uploads: { metadata?: any; assetJwt?: string; name?: string }; crons: any; migrations: string[]; bootstrapCalls: any[]; scope: string; r2Disabled?: boolean; bootstrapAnswers: (() => Response)[]; marker?: boolean; puts?: number }
let w: World;
let tokenSeq = 0;
let lastChallenge: string | null = null;
const pkceOk = (verifier: string | null) => !!verifier && !!lastChallenge && pkceCache.get(verifier) === lastChallenge;
const pkceCache = new Map<string, string>();
const log: string[] = [];
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], result: null }, { status });

async function cf(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input)); const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  if (!headers.get("User-Agent")) return new Response("error 1010", { status: 403 });
  if (url.host === "dash.cloudflare.com") {
    const form = new URLSearchParams(String(init?.body));
    if (url.pathname === "/oauth2/token") return form.get("code") === "good-code" && pkceOk(form.get("code_verifier")) ? Response.json({ access_token: GRANT, expires_in: 3600, scope: w.scope }) : Response.json({ error: "invalid_grant", error_description: "bad code" }, { status: 400 });
    if (url.pathname === "/oauth2/revoke") { w.revoked.push(form.get("token")!); return new Response(null, { status: 200 }); }
  }
  if (url.host !== "api.cloudflare.com" && !url.host.endsWith(".workers.dev")) {
    // A custom domain: answers once its certificate is "issued" (customDown counts the failed probes first).
    (w.customFetches ??= []).push(url.toString());
    if (!(w.domains ?? []).some((d) => d.hostname === url.host)) throw new TypeError("fetch failed");
    if ((w.customDown ?? 0) > 0) { w.customDown!--; return new Response("SSL handshake failed", { status: 525 }); }
    if (w.customRedirect) return init?.redirect === "manual" ? new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.net/" } }) : Response.json({ followed: true });
    return Response.json({ mode: null });
  }
  if (url.host.endsWith(".workers.dev") && (url.pathname === "/app/install/reenroll" || url.pathname === "/app/install/recover")) {
    (w.reenrollCalls ??= []).push({ auth: headers.get("Authorization"), path: url.pathname });
    const next = w.reenrollAnswers?.shift();
    if (next) return next();
    if (headers.get("Authorization") !== `Bearer ${[...w.secretValues ?? []].at(-1)}`) return Response.json({ name: "unauthorized" }, { status: 401 });
    return Response.json({ ok: true, enroll: "ENROLL-FRESH", expires_in_s: 600 });
  }
  if (url.host.endsWith(".workers.dev")) {
    w.bootstrapCalls.push({ url: url.toString(), auth: headers.get("Authorization"), body: JSON.parse(String(init?.body)) });
    const next = w.bootstrapAnswers.shift();
    return next ? next() : Response.json({ ok: true, enroll: "ENROLL-TICKET", expires_in_s: 600 });
  }
  let path = url.pathname.replace("/client/v4", "");
  log.push(`${method} ${path.replace(ACCT, "A")}`);
  // The Worker under any name: its own routes answer as "ownsend"'s did; the name uploaded is remembered.
  const named = path.match(new RegExp(`^/accounts/${ACCT}/workers/scripts/([a-z0-9-]+)(/(?!settings$).*)?$`));
  if (named && named[1] !== "ownsend") { if (method === "PUT" && !named[2]) w.uploads.name = named[1]; path = path.replace(`/scripts/${named[1]}`, "/scripts/ownsend"); }
  const auth = headers.get("Authorization");
  const A = `/accounts/${ACCT}`;
  if (path === `${A}/workers/assets/upload`) { if (auth !== "Bearer upload-jwt") return err(401, 10000, "bad jwt"); return Response.json({ success: true, result: { jwt: "completion-jwt" } }); }
  if (auth !== `Bearer ${GRANT}`) return err(401, 10000, "Authentication error");
  const kvv = path.match(/\/storage\/kv\/namespaces\/[^/]+\/values\/installer%3Aworker$/);
  if (kvv) { if (method === "PUT") { w.kvName = String(init?.body); return ok(null); } return w.kvName ? new Response(w.kvName) : err(404, 10009, "key not found"); }
  const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
  if (path === "/user") return ok({ id: "u1", email: "Owner@Example.com" });
  if (path === "/accounts") return ok([{ id: ACCT, name: "Main" }]);
  const ws = path.match(new RegExp(`^${A}/workers/scripts/([^/]+)/settings$`));
  if (ws && w.bindingsOf?.[ws[1]]) return ok({ bindings: w.bindingsOf[ws[1]] });
  // Cloudflare lists secret bindings by name, without the value; the fake lists the secrets the Worker holds now.
  if (ws) return w.workers.has(ws[1]) ? ok({ bindings: ws[1] === (w.uploads.name ?? "ownsend") ? [...(w.uploads.metadata?.bindings ?? []).filter((b: any) => b.type !== "secret_text"), ...[...w.secrets].map((name) => ({ type: "secret_text", name }))] : [] }) : err(404, 10007, "workers.api.error.script_not_found");
  if (/\/storage\/kv\/namespaces\/[^/]+\/values\/bootstrap%3Av1$/.test(path)) return w.marker ? new Response("1") : new Response("not found", { status: 404 });
  if (path === `${A}/workers/subdomain`) {
    if (method === "PUT") { w.subdomain = body.subdomain; return ok({ subdomain: body.subdomain }); }
    return w.subdomain ? ok({ subdomain: w.subdomain }) : err(404, 10007, "no subdomain");
  }
  if (path === `${A}/r2/buckets` && method === "GET") return w.r2Disabled ? err(403, 10042, "Please enable R2 through the Cloudflare Dashboard.") : ok({ buckets: [] });
  if (path === `${A}/r2/buckets` && method === "POST") { if (w.r2.has(body.name)) return err(409, 10004, "exists"); w.r2.add(body.name); return ok({}); }
  if (path === "/zones" && url.searchParams.get("per_page") !== "50") return err(400, 1001, "per_page must be at most 50");
  if (path === "/zones") return ok([{ id: "z1", name: "example.com" }, { id: "z2", name: "shop.example.com" }]);
  if (path === `${A}/workers/domains` && method === "GET") {
    const h = url.searchParams.get("hostname"), sv = url.searchParams.get("service");
    return ok((w.domains ?? []).filter((d) => (!h || d.hostname === h) && (!sv || d.service === sv)).map((d) => ({ ...d, enabled: true })));
  }
  if (path === `${A}/workers/domains` && method === "PUT") { (w.domains ??= []).push({ hostname: body.hostname, service: body.service, zone_id: body.zone_id }); return ok({ ...body, id: "dom1" }); }
  const dr = path.match(/^\/zones\/([^/]+)\/dns_records$/);
  if (dr) return ok((w.dns ?? []).filter((r) => r.name === url.searchParams.get("name")));
  if (path === `${A}/d1/database` && method === "GET") return ok(w.d1.filter((d) => d.name === url.searchParams.get("name") && d.uuid !== w.d1ListHides));
  const d1one = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/]+)$/);
  if (d1one && method === "GET") { const d = w.d1.find((x) => x.uuid === d1one[1]); return d ? ok(d) : err(404, 7404, "database not found"); }
  if (path === `${A}/d1/database` && method === "POST") { const d = { uuid: `d1-${w.d1.length + 1}`, name: body.name }; w.d1.push(d); return ok(d); }
  const q = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/]+)\/query$/);
  if (q && w.d1Down) return err(500, 7500, "D1 unavailable");
  if (q) {
    const sql: string = body.sql; const db = w.d1.find((d) => d.uuid === q[1])!;
    if (/sqlite_master/.test(sql)) return ok([{ results: [{ n: w.migrations.length ? 1 : 0 }] }]);
    if (/SELECT owner_sub/.test(sql)) return ok([{ results: [{ owner_sub: db.owner ? "pk_x" : null, token_fingerprint: db.owner || db.token ? "fp" : null, auth_mode: db.owner ? db.mode ?? "passkey" : null }] }]);
    if (/FROM passkeys/.test(sql)) return ok([{ results: w.passkeyHost && db.uuid === "d1-1" ? [{ rp_id: w.passkeyHost }] : [] }]);
    if (/SELECT name FROM d1_migrations/.test(sql)) return ok([{ results: w.migrations.map((name) => ({ name })) }]);
    const m = sql.match(/INSERT INTO d1_migrations \(name\) VALUES \('([^']+)'\)/); if (m) w.migrations.push(m[1]);
    return ok([{ results: [] }]);
  }
  if (path === `${A}/storage/kv/namespaces` && method === "GET") return ok(w.kv);
  if (path === `${A}/storage/kv/namespaces` && method === "POST") { const k = { id: `kv${w.kv.length + 1}`, title: body.title }; w.kv.push(k); return ok(k); }
  if (path === `${A}/queues` && method === "GET") return ok(w.queues.map((q) => ({ ...q, consumers: q.consumers.map((script) => ({ script })) })));
  if (path === `${A}/queues` && method === "POST") { const x = { queue_id: `q-${body.queue_name}`, queue_name: body.queue_name, consumers: [] }; w.queues.push(x); return ok(x); }
  const qc = path.match(/^\/accounts\/[^/]+\/queues\/([^/]+)\/consumers$/);
  if (qc) { const x = w.queues.find((y) => y.queue_id === qc[1])!; if (method === "GET") return ok(x.consumers.map((s) => ({ script: s }))); x.consumers.push(body.script_name); return ok({}); }
  if (path === `${A}/workers/scripts/ownsend/assets-upload-session`) return ok({ jwt: "upload-jwt", buckets: [Object.values(body.manifest as Record<string, { hash: string }>).map((f) => f.hash)] });
  if (path === `${A}/workers/scripts/ownsend` && method === "PUT") {
    const form = await new Response(init!.body as FormData, { headers: { "Content-Type": "multipart/form-data; boundary=x" } }).formData().catch(() => init!.body as FormData);
    w.uploads.metadata = JSON.parse(await (form.get("metadata") as File).text());
    w.puts = (w.puts ?? 0) + 1;
    if (!w.uploads.metadata.keep_bindings?.includes("secret_text")) w.secrets.clear();
    w.workers.add(w.uploads.name ?? "ownsend"); for (const b of w.uploads.metadata.bindings) if (b.type === "secret_text") w.secrets.add(b.name);
    return ok({});
  }
  if (path === `${A}/workers/scripts/ownsend/schedules`) { w.crons = body; return ok({}); }
  if (path === `${A}/workers/scripts/ownsend/subdomain`) return ok({ enabled: true });
  if (path === `${A}/workers/scripts/ownsend/secrets` && method === "PUT") { w.secrets.add(body.name); (w.secretValues ??= []).push(body.text); return ok({ name: body.name, type: body.type }); }
  if (path === `${A}/workers/scripts/ownsend/secrets/INSTALL_SECRET` && method === "DELETE") { w.secrets.delete("INSTALL_SECRET"); return ok({}); }
  if (path === `${A}/tokens/permission_groups`) return ok([...OWNSEND_GROUPS.map((n, i) => ({ id: `g${i}`, name: n, scopes: [/^(DNS|Zone|Email Routing Rules)/.test(n) ? "com.cloudflare.api.account.zone" : "com.cloudflare.api.account"] })), { id: "gx", name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"] }]);
  if (path === `${A}/tokens` && method === "POST") { const id = `tok${++tokenSeq}`; w.tokens.push({ ...body, id }); return ok({ id, value: "OWNSEND-TOKEN-VALUE" }); }
  if (path === `${A}/tokens` && method === "GET") return ok(w.tokens.map((t) => ({ id: t.id, name: t.name })));
  const td = path.match(/^\/accounts\/[^/]+\/tokens\/([^/]+)$/);
  if (td && method === "DELETE") { w.tokens = w.tokens.filter((t) => t.id !== td[1]); return ok({}); }
  return err(404, 7000, `no route ${method} ${path}`);
}

const fetcher = ((i: RequestInfo | URL, init?: RequestInit) => cf(i, init)) as typeof fetch;
const jar = new Map<string, string>();
async function req(method: string, path: string, body?: unknown, origin: string | null = ORIGIN) {
  const headers: Record<string, string> = {};
  if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await handle(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, fetcher);
  for (const sc of r.headers.getSetCookie()) { const [kv, ...attrs] = sc.split(";"); const i = kv.indexOf("="); const k = kv.slice(0, i), v = kv.slice(i + 1); if (attrs.some((a) => /max-age=0/i.test(a))) jar.delete(k.trim()); else jar.set(k.trim(), v); }
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, headers: r.headers };
}
async function signIn(then?: string) {
  const login = await req("GET", `/install/login${then ? `?then=${then}` : ""}`, undefined, null);
  const u = new URL(login.headers.get("Location")!);
  const state = u.searchParams.get("state");
  lastChallenge = u.searchParams.get("code_challenge");
  const p = await unseal<{ verifier: string }>(KEY, "pkce", jar.get("ci_pkce"));
  if (p) pkceCache.set(p.verifier, b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p.verifier)))));
  return req("GET", `/install/callback?code=good-code&state=${state}`, undefined, null);
}
async function install(ctx = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" }) {
  const notes: string[] = []; let c: any = ctx; let enroll: any = null;
  for (let i = 0; i < STEPS.length;) {
    const r = await req("POST", "/install/api/step", { step: STEPS[i], ctx: c });
    if (r.status !== 200) return { failed: STEPS[i], r, notes };
    c = r.json.ctx; notes.push(`${STEPS[i]}: ${r.json.note}`);
    if (r.json.retry_in_s) continue;
    if (r.json.enroll) enroll = r.json.enroll;
    i++;
  }
  return { ctx: c, notes, enroll };
}

beforeEach(() => {
  jar.clear(); log.length = 0; tokenSeq = 0;
  w = { workers: new Set(), d1: [], kv: [], r2: new Set(), queues: [], subdomain: "acme", secrets: new Set(), tokens: [], revoked: [], uploads: {}, crons: null, migrations: [], bootstrapCalls: [], scope: SCOPES.join(" "), bootstrapAnswers: [] };
});

describe("sign-in", () => {
  it("login sends PKCE (S256) and every scope to Cloudflare, with a sealed state cookie", async () => {
    const r = await req("GET", "/install/login", undefined, null);
    expect(r.status).toBe(302);
    const u = new URL(r.headers.get("Location")!);
    expect(u.origin + u.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
    expect(u.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/install/callback`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")!.split(" ")).toEqual(SCOPES);
    expect(u.searchParams.get("scope")).not.toMatch(/openid|offline_access/);
    expect(jar.get("ci_pkce")).toMatch(/^[\w-]+\.[\w-]+$/);
  });

  it("the callback refuses a state from another tab, and keeps the token only in a sealed cookie", async () => {
    await req("GET", "/install/login", undefined, null);
    const bad = await req("GET", "/install/callback?code=good-code&state=other", undefined, null);
    expect(bad.headers.get("Location")).toMatch(/^\/install\/\?error=/);
    expect(jar.has("ci_grant")).toBe(false);
    const good = await signIn();
    expect(good.headers.get("Location")).toBe("/install/?signed-in");
    expect(jar.get("ci_grant")).not.toContain(GRANT);
    expect(await unseal(KEY, "grant", jar.get("ci_grant"))).toMatchObject({ access_token: GRANT });
    expect(await unseal(KEY, "pkce", jar.get("ci_grant"))).toBeNull(); // purpose-bound
  });

  it("Cloudflare's refusal on the consent screen comes back as a message", async () => {
    await req("GET", "/install/login", undefined, null);
    const r = await req("GET", "/install/callback?error=access_denied&error_description=The+user+denied", undefined, null);
    expect(decodeURIComponent(r.headers.get("Location")!)).toContain("The user denied");
  });
});

describe("sealing and cookies", () => {
  it("cookies are HttpOnly, Secure, Lax and scoped to /install", async () => {
    const r = await handle(new Request(ORIGIN + "/install/login"), env, fetcher);
    const c = r.headers.get("Set-Cookie")!;
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/install;"]) expect(c).toContain(attr);
  });

  it("an expired seal opens nothing; a missing PKCE cookie sends back to the start", async () => {
    const old = await seal(KEY, "grant", { access_token: GRANT }, -5);
    expect(await unseal(KEY, "grant", old)).toBeNull();
    const r = await req("GET", "/install/callback?code=good-code&state=x", undefined, null);
    expect(r.status).toBe(302); expect(r.headers.get("Location")).toMatch(/error=/);
    expect(jar.has("ci_grant")).toBe(false);
  });
});

describe("API guards", () => {
  it("needs the installer's Origin and a sign-in; the bundle is not served", async () => {
    await signIn();
    expect((await req("POST", "/install/api/preflight", {}, "https://evil.example")).status).toBe(403);
    expect((await req("POST", "/install/api/preflight", {}, null)).status).toBe(403);
    jar.clear();
    expect((await req("POST", "/install/api/preflight", {})).json.error.code).toBe("signed_out");
    expect((await req("GET", "/install/bundle/worker.js", undefined, null)).status).toBe(404);
    expect((await req("GET", "/install/bundle/manifest.json", undefined, null)).status).toBe(404);
  });

  it("refuses a context that names another Worker or a malformed account", async () => {
    await signIn();
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "Not_a-name", email: "a@b.co" } })).json.error.code).toBe("bad_context");
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "-ownsend", email: "a@b.co" } })).json.error.code).toBe("bad_context");
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend-", email: "a@b.co" } })).json.error.code).toBe("bad_context");
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "a".repeat(64), email: "a@b.co" } })).json.error.code).toBe("bad_context");
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: "../zones", worker: "ownsend", email: "a@b.co" } })).json.error.code).toBe("bad_context");
    expect((await req("POST", "/install/api/step", { step: "rm", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } })).json.error.code).toBe("bad_step");
  });
});

describe("preflight", () => {
  it("a clean account: email, one account picked, zones, address, the plan note only", async () => {
    await signIn();
    const r = await req("POST", "/install/api/preflight", {});
    expect(r.json).toMatchObject({ email: "owner@example.com", account: { id: ACCT }, zones: ["example.com", "shop.example.com"], subdomain: "acme", worker: "ownsend", version: "9.9.9" });
    expect(r.json.worker_fixed).toBeUndefined(); // a new install: the page lets the owner choose the name
    expect(r.json.problems.map((p: any) => [p.code, p.blocking])).toEqual([["workers_paid", false]]);
  });

  it("blocks on an existing Ownsend, R2 not enabled, or a declined scope", async () => {
    w.workers.add("ownsend"); w.bindingsOf = { ownsend: [{ type: "plain_text", name: "OWNSEND_VERSION", text: "0.1.30" }] }; // not this installer's
    w.r2Disabled = true; w.scope = SCOPES.filter((s) => s !== "account-api-tokens.write").join(" ");
    await signIn();
    const p = (await req("POST", "/install/api/preflight", {})).json.problems;
    expect(p.filter((x: any) => x.blocking).map((x: any) => x.code).sort()).toEqual(["r2_disabled", "scope_declined", "worker_exists"]);
    expect(p.find((x: any) => x.code === "scope_declined").message).toContain("account-api-tokens.write");
  });

  it("finds the Ownsend already here by its queues, under any name; blocks a second one beside it", async () => {
    // A deploy-button Ownsend named ownsend-acme consumes the queues: it is the one on the account, not the installer's.
    w.workers.add("ownsend-acme");
    w.queues.push({ queue_id: "q1", queue_name: "ownsend-jobs", consumers: ["ownsend-acme"] });
    await signIn();
    let r = (await req("POST", "/install/api/preflight", {})).json;
    expect(r).toMatchObject({ worker: "ownsend-acme", worker_fixed: true });
    expect(r.problems.find((x: any) => x.code === "worker_exists")).toMatchObject({ blocking: true, message: expect.stringContaining("ownsend-acme") });
    // Two Workers on the same queues: the second is named as another Ownsend.
    w.queues[0].consumers.push("ownsend-two"); w.workers.add("ownsend-two");
    r = (await req("POST", "/install/api/preflight", {})).json;
    expect(r.problems.find((x: any) => x.code === "other_ownsend")).toMatchObject({ blocking: true, message: expect.stringContaining("ownsend-two") });
  });

  it("a Worker bound to its own database is not this install's, whatever database id the context sends", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-victim", name: "billing-db" });
    w.workers.add("billing-api"); w.bindingsOf = { "billing-api": [{ type: "d1", name: "DB", id: "d1-victim" }, { type: "kv_namespace", name: "KV", namespace_id: "kv-victim" }] };
    w.tokens.push({ id: "tokV", name: "Ownsend (billing-api, installer)" });
    const before = log.length;
    for (const mode of [undefined, "update", "enroll", "recover"]) {
      for (const step of ["assets", "worker", "consumers", "crons", "address", "domain", "token", "bootstrap", "reenroll", "finish"]) {
        const r = await req("POST", "/install/api/step", { step, ctx: { account_id: ACCT, worker: "billing-api", email: "a@b.co", db_id: "d1-victim", kv_id: "kv-victim", assets_jwt: "j", custom_host: "x.example.com", ...(mode ? { mode } : {}) } });
        expect(r.status, `${mode} ${step}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
    expect(w.tokens.map((t) => t.id)).toContain("tokV");
    expect(w.secrets.size).toBe(0);
  });

  // a new install's steps act on Ownsend's resources as Cloudflare names them, whatever ids the context carries.
  it("a new install migrates, binds and attaches to Ownsend's own database, KV and queues, never to the ids the page sends", async () => {
    await signIn();
    w.d1.push({ uuid: "deadbeef-0000-4000-8000-000000000001", name: "billing-db" }); w.kv.push({ id: "kv-victim", title: "billing" });
    w.queues.push({ queue_id: "q-victim", queue_name: "billing-jobs", consumers: [] });
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" };
    for (const st of STEPS.slice(0, STEPS.indexOf("consumers") + 1)) {
      // Every step after the first gets a context pointing at another app's resources (a real-looking D1 id, so it is looked up).
      const ctx = st === "database" ? c : { ...c, db_id: "deadbeef-0000-4000-8000-000000000001", kv_id: "kv-victim", queues: Object.fromEntries(Object.keys(c.queues ?? { "ownsend-jobs": 1 }).map((k) => [k, "q-victim"])) };
      const r = await req("POST", "/install/api/step", { step: st, ctx });
      expect(r.status, st).toBe(200);
      c = { ...r.json.ctx, db_id: c.db_id ?? r.json.ctx.db_id, kv_id: c.kv_id ?? r.json.ctx.kv_id, queues: c.queues ?? r.json.ctx.queues };
    }
    // The page's id may be looked up (a read that checks its name); nothing runs on that database.
    expect(log.filter((l) => l.includes("deadbeef-0000-4000-8000-000000000001") && !l.startsWith("GET "))).toEqual([]);
    expect(w.queues.find((q) => q.queue_id === "q-victim")!.consumers).toEqual([]);
    const own = w.d1.find((x) => x.name === "ownsend")!.uuid;
    const binds = w.uploads.metadata.bindings;
    expect(binds.find((b: any) => b.type === "d1").id).toBe(own);
    expect(binds.find((b: any) => b.type === "kv_namespace").namespace_id).toBe(w.kv.find((x) => x.title === "ownsend")!.id);
    expect(w.queues.filter((q) => q.queue_name.startsWith("ownsend-") && !q.queue_name.endsWith("-dlq")).every((q) => q.consumers.includes("ownsend"))).toBe(true);
    expect(w.migrations.length).toBeGreaterThan(0);
  });

  it("a new install's later steps under an unused name refuse while Ownsend is set up on the account, whatever the run skipped", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend", owner: true }); w.kv.push({ id: "kv1", title: "ownsend" }); w.migrations.push("0001_init.sql");
    w.queues.push({ queue_id: "q1", queue_name: "ownsend-jobs", consumers: ["mail-one"] }); w.workers.add("mail-one");
    w.bindingsOf = { "mail-one": [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }] };
    const before = log.length;
    for (const step of ["migrate", "kv", "r2", "queues", "assets", "worker", "consumers", "crons", "address", "domain", "token", "bootstrap", "finish"]) {
      const r = await req("POST", "/install/api/step", { step, ctx: { account_id: ACCT, worker: "nope", email: "a@b.co", assets_jwt: "j" } });
      expect(r.status, step).toBeGreaterThanOrEqual(400);
    }
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
    // Without another Worker on the queues, the database's owner alone refuses.
    w.queues[0].consumers = []; w.workers.delete("mail-one");
    const r = await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "nope", email: "a@b.co", assets_jwt: "j" } });
    expect(r.json.error.code).toBe("already_installed");
    expect(w.uploads.metadata).toBeUndefined();
    // At finish the token is expected (bootstrap stored it): the owner alone refuses.
    expect((await req("POST", "/install/api/step", { step: "finish", ctx: { account_id: ACCT, worker: "nope", email: "a@b.co" } })).json.error.code).toBe("already_installed");
    // Nobody's yet, but another Worker runs on Ownsend's queues: that Ownsend is completed, not installed beside.
    w.d1[0].owner = false; w.workers.add("mail-one"); w.queues[0].consumers = ["mail-one"];
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "nope", email: "a@b.co", assets_jwt: "j" } })).json.error.code).toBe("other_install");
    expect(w.uploads.metadata).toBeUndefined();
  });

  it("a deploy-button ownsend on Ownsend's database, before it consumes the queues, still refuses an install beside it", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" });
    w.workers.add("ownsend"); w.bindingsOf = { ownsend: [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }, { type: "secret_text", name: "ENCRYPTION_KEY" }] };
    const before = log.length;
    for (const step of ["kv", "worker", "consumers"]) expect((await req("POST", "/install/api/step", { step, ctx: { account_id: ACCT, worker: "nope", email: "a@b.co", assets_jwt: "j" } })).json.error.code, step).toBe("other_install");
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
  });

  it("the guard checks the same database the step writes to, even when Cloudflare's list leaves it out", async () => {
    await signIn();
    const id = "deadbeef-0000-4000-8000-0000000000aa";
    w.d1.push({ uuid: id, name: "ownsend", owner: true }); w.migrations.push("0001_init.sql"); w.d1ListHides = id;
    const r = await req("POST", "/install/api/step", { step: "migrate", ctx: { account_id: ACCT, worker: "nope", email: "a@b.co", db_id: id } });
    expect(r.json.error.code).toBe("already_installed");
    expect(w.migrations).toEqual(["0001_init.sql"]); // nothing applied: only the guard's two reads ran
  });

  it("an older installer ownsend keeps its proof after finish removed INSTALL_SECRET: the marker counts", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend", token: true }); w.kv.push({ id: "kv1", title: "ownsend" }); w.migrations.push("0001_init.sql");
    w.workers.add("ownsend"); w.marker = true;
    w.bindingsOf = { ownsend: [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }, { type: "secret_text", name: "ENCRYPTION_KEY" }] };
    const r = await req("POST", "/install/api/step", { step: "finish", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } });
    expect(r.json.error?.code).not.toBe("not_this_install");
    expect(r.json.error?.code).not.toBe("already_installed");
  });

  it("only ownsend counts by INSTALL_SECRET, and another secret does not count", async () => {
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" });
    const base = [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }];
    // A deploy-button ownsend always lists its ENCRYPTION_KEY secret: that is not the installer's.
    w.workers.add("ownsend"); w.bindingsOf = { ownsend: [...base, { type: "secret_text", name: "ENCRYPTION_KEY" }] };
    await signIn();
    expect((await req("POST", "/install/api/preflight", {})).json.problems.find((x: any) => x.code === "worker_exists")).toBeTruthy();
    // INSTALL_SECRET under another name, with no name recorded in KV: not this installer's either.
    w.workers.delete("ownsend"); w.workers.add("mailer"); w.bindingsOf = { mailer: [...base, { type: "secret_text", name: "INSTALL_SECRET" }] };
    w.queues.push({ queue_id: "q1", queue_name: "ownsend-jobs", consumers: ["mailer"] });
    const p = (await req("POST", "/install/api/preflight", {})).json.problems;
    expect(p.find((x: any) => x.code === "unfinished")).toBeUndefined();
  });

  it("a deploy-button Ownsend under the template's name (no owner yet) is not taken for this installer's unfinished install", async () => {
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" });
    w.workers.add("ownsend"); w.bindingsOf = { ownsend: [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }] };
    await signIn();
    const p = (await req("POST", "/install/api/preflight", {})).json.problems;
    expect(p.find((x: any) => x.code === "unfinished")).toBeUndefined();
    expect(p.find((x: any) => x.code === "worker_exists")).toMatchObject({ blocking: true });
    const before = log.length;
    expect((await req("POST", "/install/api/step", { step: "database", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } })).json.error.code).toBe("worker_in_use");
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", assets_jwt: "j" } })).json.error.code).toBe("not_this_install");
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
    // The same Worker carrying the installer's INSTALL_SECRET is an interrupted install of this installer: offered to complete.
    w.bindingsOf.ownsend.push({ type: "secret_text", name: "INSTALL_SECRET" });
    expect((await req("POST", "/install/api/preflight", {})).json.problems.find((x: any) => x.code === "unfinished")).toMatchObject({ blocking: false });
  });

  it("an installer Worker bound to another database is not an unfinished install: preflight says so instead of a dead end at the database step", async () => {
    w.d1.push({ uuid: "d1-1", name: "ownsend" }, { uuid: "d1-other", name: "other" }); w.kv.push({ id: "kv1", title: "ownsend" });
    w.workers.add("ownsend"); w.bindingsOf = { ownsend: [{ type: "d1", name: "DB", id: "d1-other" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }, { type: "secret_text", name: "INSTALL_SECRET" }] };
    await signIn();
    const p = (await req("POST", "/install/api/preflight", {})).json.problems;
    expect(p.find((x: any) => x.code === "unfinished")).toBeUndefined();
    expect(p.find((x: any) => x.code === "worker_exists")).toMatchObject({ blocking: true });
  });

  it("on Ownsend's own database, a new install's context may name only this installer's unclaimed Worker", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" });
    const binds = [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }];
    // The installer's ownsend carries INSTALL_SECRET (its worker step puts it on); the deploy-button one does not.
    w.workers.add("ownsend-acme"); w.workers.add("ownsend"); w.bindingsOf = { "ownsend-acme": binds, ownsend: [...binds, { type: "secret_text", name: "INSTALL_SECRET" }] };
    const ctx = (worker: string) => ({ account_id: ACCT, worker, email: "a@b.co", db_id: "d1-1", kv_id: "kv1", assets_jwt: "j" });
    const before = log.length;
    // A deploy-button Ownsend on that database (no name recorded by the installer): not this install's.
    expect((await req("POST", "/install/api/step", { step: "crons", ctx: ctx("ownsend-acme") })).json.error.code).toBe("not_this_install");
    // The installer's ownsend once someone owns it: not a new install's either.
    w.d1[0].owner = true;
    expect((await req("POST", "/install/api/step", { step: "crons", ctx: ctx("ownsend") })).json.error.code).toBe("not_this_install");
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
    // Unowned, but the database does not answer: refused, not assumed unowned.
    w.d1[0].owner = false; w.d1Down = true;
    expect((await req("POST", "/install/api/step", { step: "crons", ctx: ctx("ownsend") })).json.error.code).toBe("db_unreachable");
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
    w.d1Down = false;
    // Unowned, it is the unfinished install this run completes.
    expect((await req("POST", "/install/api/step", { step: "crons", ctx: ctx("ownsend") })).status).toBe(200);
  });

  it("a new install under another name beside this installer's Ownsend is refused before anything is made", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" });
    w.workers.add("foo"); w.queues.push({ queue_id: "q1", queue_name: "ownsend-jobs", consumers: ["foo"] });
    const db = (worker: string) => req("POST", "/install/api/step", { step: "database", ctx: { account_id: ACCT, worker, email: "a@b.co" } });
    const before = log.length;
    expect((await db("bar")).json.error.code).toBe("other_install");
    // The same when only its recorded name says so (stopped before its queues were attached).
    w.queues = []; w.kvName = "foo";
    expect((await db("bar")).json.error.code).toBe("other_install");
    expect(log.slice(before).filter((l) => !l.startsWith("GET "))).toEqual([]);
    // A recorded name with no Worker left is no install.
    w.workers.delete("foo");
    expect((await db("bar")).status).toBe(200);
  });

  it("on Ownsend's database, an update needs the installer's marker, and a new run never uploads over a token", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" });
    w.workers.add("ownsend"); w.bindingsOf = { ownsend: [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }, { type: "secret_text", name: "INSTALL_SECRET" }] };
    const ctx = { account_id: ACCT, worker: "ownsend", email: "a@b.co", db_id: "d1-1", kv_id: "kv1", assets_jwt: "j" };
    const before = log.length;
    w.marker = false;
    for (const step of ["consumers", "crons"]) expect((await req("POST", "/install/api/step", { step, ctx: { ...ctx, mode: "update" } })).json.error.code, step).toBe("not_this_install");
    // No owner, but Ownsend has its token: set up, so a new run's upload (a new encryption key) is refused.
    w.d1[0].token = true;
    expect((await req("POST", "/install/api/step", { step: "worker", ctx })).json.error.code).toBe("worker_in_use");
    expect(log.slice(before).filter((l) => !l.startsWith("GET ") && !/\/query$/.test(l))).toEqual([]);
  });

  it("a queue consumer whose Worker is gone is not an install", async () => {
    await signIn();
    w.queues.push({ queue_id: "q1", queue_name: "ownsend-jobs", consumers: ["gone-worker"] });
    const r = (await req("POST", "/install/api/preflight", {})).json;
    expect(r.worker).toBe("ownsend"); expect(r.worker_fixed).toBeUndefined();
    expect(r.problems.some((x: any) => x.blocking)).toBe(false);
  });

  it("an install stopped before its queues were attached is found again under the name it chose", async () => {
    await signIn();
    w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.kv.push({ id: "kv1", title: "ownsend" }); w.kvName = "mail-hub";
    w.workers.add("mail-hub"); w.bindingsOf = { "mail-hub": [{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }] };
    const r = (await req("POST", "/install/api/preflight", {})).json;
    expect(r).toMatchObject({ worker: "mail-hub", worker_fixed: true });
    expect(r.problems.map((x: any) => x.code)).toContain("unfinished");
    expect(r.problems.some((x: any) => x.blocking)).toBe(false);
    // The same Worker without the recorded name (a deploy-button Ownsend nobody claimed) is not completed over.
    w.kvName = undefined; w.queues.push({ queue_id: "q1", queue_name: "ownsend-jobs", consumers: ["mail-hub"] });
    const r2 = (await req("POST", "/install/api/preflight", {})).json;
    expect(r2.problems.find((x: any) => x.code === "worker_exists")).toMatchObject({ blocking: true });
    expect(r2.problems.map((x: any) => x.code)).not.toContain("unfinished");
  });

  it("a context naming another of the account's Workers changes nothing on it, in any mode and step", async () => {
    await signIn();
    w.workers.add("billing"); // someone else's Worker: no Ownsend database bound
    w.tokens.push({ id: "tokB", name: "Ownsend (billing, installer)" });
    const before = log.length;
    for (const mode of [undefined, "update", "enroll", "recover"]) {
      for (const step of ["assets", "worker", "consumers", "crons", "address", "domain", "token", "bootstrap", "reenroll", "finish"]) {
        const r = await req("POST", "/install/api/step", { step, ctx: { account_id: ACCT, worker: "billing", email: "a@b.co", db_id: "d1-mine", kv_id: "kv1", assets_jwt: "j", custom_host: "x.example.com", ...(mode ? { mode } : {}) } });
        expect(r.status, `${mode} ${step}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(log.slice(before).filter((l) => !l.startsWith("GET "))).toEqual([]);
    expect(w.tokens.map((t) => t.id)).toContain("tokB");
    expect(w.secrets.size).toBe(0);
    // The Ownsend this installer made is not a new install's either: a fresh-install context naming it changes nothing.
    w.workers.add("ownsend"); w.marker = true; w.secrets.add("INSTALL_SECRET");
    w.uploads.metadata = { bindings: [{ type: "d1", name: "DB", id: "d1-real" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }] };
    const mid = log.length;
    for (const step of ["assets", "consumers", "crons", "address", "token", "finish"]) {
      const r = await req("POST", "/install/api/step", { step, ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", db_id: "d1-mine", kv_id: "kv1", assets_jwt: "j" } });
      expect(r.json.error?.code, step).toBe("not_this_install");
    }
    expect(log.slice(mid).filter((l) => !l.startsWith("GET "))).toEqual([]);
    expect(w.secrets.has("INSTALL_SECRET")).toBe(true);
  });

  it("a taken default name is flagged, and a taken chosen name is refused before anything is made", async () => {
    w.workers.add("ownsend");
    await signIn();
    const p = (await req("POST", "/install/api/preflight", {})).json.problems;
    expect(p.find((x: any) => x.code === "name_taken")).toMatchObject({ blocking: false, message: expect.stringContaining("ownsend") });
    const r = await req("POST", "/install/api/step", { step: "database", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } });
    expect(r.json.error.code).toBe("worker_in_use");
    expect(w.d1).toEqual([]);
    // A free name installs under it: Worker, workers.dev address, WORKER_NAME, consumers, token name and hand-over.
    const out = await install({ account_id: ACCT, worker: "mail-hub", email: "owner@example.com" });
    expect(out.failed).toBeUndefined();
    expect(w.uploads.name).toBe("mail-hub");
    const b = Object.fromEntries(w.uploads.metadata.bindings.map((x: any) => [x.name, x]));
    expect(b.WORKER_NAME).toMatchObject({ text: "mail-hub" });
    expect(w.queues.find((q) => q.queue_name === "ownsend-jobs")!.consumers).toEqual(["mail-hub"]);
    expect(w.tokens.map((t) => t.name)).toEqual(["Ownsend (mail-hub, installer)"]);
    expect(w.bootstrapCalls[0].url).toBe("https://mail-hub.acme.workers.dev/app/install/bootstrap");
    expect(out.enroll.url).toBe("https://mail-hub.acme.workers.dev/app/install/enroll");
    // The next check (a new sign-in: finishing revoked the grant) finds it by its queues, under its name, for an update.
    w.d1[0].owner = true; w.marker = true; // the owner registered; the hand-over wrote the installer's marker
    await signIn();
    const pf = (await req("POST", "/install/api/preflight", {})).json;
    expect(pf).toMatchObject({ worker: "mail-hub", worker_fixed: true, update: { host: "mail-hub.acme.workers.dev" } });
  });
});

describe("install", () => {
  it("runs every step: resources, schema, upload with bindings and secrets, consumers, crons, token, hand-over, clean-up", async () => {
    await signIn();
    const out = await install();
    expect(out.failed).toBeUndefined();
    expect(w.d1.map((d) => d.name)).toEqual(["ownsend"]);
    expect(w.migrations).toEqual(["0001_init.sql"]);
    expect(w.kv.map((k) => k.title)).toEqual(["ownsend"]);
    expect([...w.r2]).toEqual(["ownsend"]);
    expect(w.queues.map((q) => q.queue_name).sort()).toEqual(["ownsend-jobs", "ownsend-jobs-dlq"]);
    const md = w.uploads.metadata;
    expect(md.main_module).toBe("index.js");
    expect(md.assets).toEqual({ jwt: "completion-jwt", config: { run_worker_first: true } });
    const b = Object.fromEntries(md.bindings.map((x: any) => [x.name, x]));
    expect(b.DB).toMatchObject({ type: "d1", id: "d1-1" });
    expect(b.KV).toMatchObject({ type: "kv_namespace", namespace_id: "kv1" });
    expect(b.JOBS).toMatchObject({ type: "queue", queue_name: "ownsend-jobs" });
    expect(b.WORKER_NAME).toMatchObject({ type: "plain_text", text: "ownsend" });
    expect(atob(b.ENCRYPTION_KEY.text).length).toBe(32);
    expect(b.INSTALL_SECRET.text.length).toBeGreaterThanOrEqual(32);
    expect(b.PUBLIC_HOST).toBeUndefined(); expect(b.TEAM_DOMAIN).toBeUndefined();
    expect(w.queues.find((q) => q.queue_name === "ownsend-jobs")!.consumers).toEqual(["ownsend"]);
    expect(w.crons).toEqual([{ cron: "*/5 * * * *" }, { cron: "17 3 * * *" }]);
    // Ownsend's token: every group, account groups on the account, zone groups on its zones.
    const pol = w.tokens[0].policies;
    expect(pol[0].resources).toEqual({ [`com.cloudflare.api.account.${ACCT}`]: "*" });
    expect(pol[1].resources).toEqual({ [`com.cloudflare.api.account.${ACCT}`]: { "com.cloudflare.api.account.zone.*": "*" } });
    expect(pol.flatMap((p: any) => p.permission_groups).length).toBe(OWNSEND_GROUPS.length);
    expect(pol.flatMap((p: any) => p.permission_groups)).not.toContainEqual({ id: "gx" });
    // The hand-over: the new Worker's address, its secret, the token in the body; never the OAuth grant.
    const call = w.bootstrapCalls[0];
    expect(call.url).toBe("https://ownsend.acme.workers.dev/app/install/bootstrap");
    expect(call.auth).toBe(`Bearer ${b.INSTALL_SECRET.text}`);
    expect(call.body).toEqual({ email: "owner@example.com", token: "OWNSEND-TOKEN-VALUE", account_id: ACCT });
    expect(JSON.stringify(w.bootstrapCalls)).not.toContain(GRANT);
    // Clean-up: the secret deleted, the grant revoked and its cookie cleared; the browser gets the enrollment.
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
    expect(w.revoked).toEqual([GRANT]);
    expect(jar.has("ci_grant")).toBe(false);
    expect(out.enroll).toEqual({ url: "https://ownsend.acme.workers.dev/app/install/enroll", ticket: "ENROLL-TICKET" });
  });

  it("no secret or token reaches the browser in the clear", async () => {
    await signIn();
    const seen: string[] = []; let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" };
    for (const s of STEPS.slice(0, -1)) { const r = await req("POST", "/install/api/step", { step: s, ctx: c }); seen.push(r.text); c = r.json.ctx; }
    const secret = w.uploads.metadata.bindings.find((x: any) => x.name === "INSTALL_SECRET").text;
    const ek = w.uploads.metadata.bindings.find((x: any) => x.name === "ENCRYPTION_KEY").text;
    for (const t of seen) for (const s of [secret, ek, "OWNSEND-TOKEN-VALUE", GRANT, "ENROLL-TICKET"]) expect(t).not.toContain(s);
  });

  it("is idempotent: a second run finds the database, KV, bucket and queues instead of making more", async () => {
    await signIn();
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" };
    for (const s of ["database", "migrate", "kv", "r2", "queues"]) c = (await req("POST", "/install/api/step", { step: s, ctx: c })).json.ctx;
    c = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" };
    const notes = [];
    for (const s of ["database", "migrate", "kv", "r2", "queues"]) { const r = await req("POST", "/install/api/step", { step: s, ctx: c }); c = r.json.ctx; notes.push(r.json.note); }
    expect(notes).toEqual(["Database found (an earlier attempt)", "Schema up to date", "KV namespace found", "R2 bucket found", "Queues found"]);
    expect([w.d1.length, w.kv.length, w.queues.length, w.migrations.length]).toEqual([1, 1, 2, 1]);
  });

  it("refuses to reuse a database that already has an owner", async () => {
    w.d1.push({ uuid: "d1-live", name: "ownsend", owner: true }); w.migrations.push("0001_init.sql");
    await signIn();
    const r = await req("POST", "/install/api/step", { step: "database", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } });
    expect(r.status).toBe(409); expect(r.json.error.code).toBe("database_in_use");
  });

  it("the hand-over waits for the new address, and for the new token to take effect, then fails plainly", async () => {
    w.bootstrapAnswers = [() => new Response("nf", { status: 404 }), () => Response.json({ name: "token_permissions", message: "Email Sending: Write failed" }, { status: 422 })];
    await signIn();
    const out = await install();
    expect(out.failed).toBeUndefined();
    expect(out.notes.filter((n) => n.startsWith("bootstrap:"))).toEqual(["bootstrap: Waiting for the new address to answer", "bootstrap: Waiting for Ownsend's new token to take effect", "bootstrap: Ownsend set up: token checked, alerts to owner@example.com"]);
    jar.clear(); w = { ...w, bootstrapAnswers: Array.from({ length: 20 }, () => () => Response.json({ name: "owner_exists", message: "This Ownsend already has an owner." }, { status: 409 })) };
    await signIn();
    const c = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", host: "ownsend.acme.workers.dev" };
    const tok = (await req("POST", "/install/api/step", { step: "worker", ctx: { ...c, db_id: "d1-1", kv_id: "kv1", assets_jwt: "j" } })).json.ctx;
    const t2 = (await req("POST", "/install/api/step", { step: "token", ctx: tok })).json.ctx;
    const r = await req("POST", "/install/api/step", { step: "bootstrap", ctx: t2 });
    expect(r.status).toBe(409); expect(r.json.error).toMatchObject({ code: "owner_exists" });
  });

  it("a Cloudflare refusal of the grant asks for a new sign-in; other errors name the call without the account id", async () => {
    await signIn();
    jar.set("ci_grant", jar.get("ci_grant")!); // still sealed
    const r1 = await handle(new Request(ORIGIN + "/install/api/step", { method: "POST", headers: { Origin: ORIGIN, Cookie: `ci_grant=${jar.get("ci_grant")}`, "Content-Type": "application/json" }, body: JSON.stringify({ step: "kv", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } }) }), env, (async () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 })) as unknown as typeof fetch);
    expect(r1.status).toBe(401);
    const r2 = await handle(new Request(ORIGIN + "/install/api/step", { method: "POST", headers: { Origin: ORIGIN, Cookie: `ci_grant=${jar.get("ci_grant")}`, "Content-Type": "application/json" }, body: JSON.stringify({ step: "kv", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co" } }) }), env, (async (i: any) => String(i).includes("manifest") ? new Response("{}") : Response.json({ success: false, errors: [{ code: 10013, message: "quota" }] }, { status: 400 })) as unknown as typeof fetch);
    const j = await r2.json<any>();
    expect(r2.status).toBe(502); expect(j.error.message).toContain("{account}"); expect(j.error.message).not.toContain(ACCT);
  });

  it("the hand-over goes to the account's own workers.dev address, whatever host the browser's context names", async () => {
    await signIn();
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" };
    for (const st of STEPS.slice(0, STEPS.indexOf("bootstrap"))) c = (await req("POST", "/install/api/step", { step: st, ctx: c })).json.ctx;
    const r = await req("POST", "/install/api/step", { step: "bootstrap", ctx: { ...c, host: "evil.example" } });
    expect(r.status).toBe(200);
    expect(w.bootstrapCalls.map((x) => new URL(x.url).host)).toEqual(["ownsend.acme.workers.dev"]);
    const f = await req("POST", "/install/api/step", { step: "finish", ctx: { ...r.json.ctx, host: "evil.example" } });
    expect(f.json.enroll.url).toBe("https://ownsend.acme.workers.dev/app/install/enroll");
  });

  it("sealed values are bound to their account: a context replayed for another account opens nothing", async () => {
    await signIn();
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com" };
    for (const st of STEPS.slice(0, STEPS.indexOf("bootstrap"))) c = (await req("POST", "/install/api/step", { step: st, ctx: c })).json.ctx;
    const r = await req("POST", "/install/api/step", { step: "bootstrap", ctx: { ...c, account_id: "f".repeat(32) } });
    expect(r.json.error.code).toMatch(/^(context_lost|cloudflare_error)$/); // refused before anything is sent, by the account check or by Cloudflare for an account the grant does not reach
    expect(w.bootstrapCalls).toEqual([]);
  });

  it("never uploads over a Ownsend in use (it would replace its encryption key)", async () => {
    await signIn();
    w.workers.add("ownsend"); w.d1.push({ uuid: "d1-live", name: "ownsend", owner: true });
    const r = await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", db_id: "d1-live", kv_id: "kv1", assets_jwt: "j" } });
    expect(r.json.error.code).toMatch(/^(worker_in_use|not_this_install)$/);
    expect(w.uploads.metadata).toBeUndefined();
    const r2 = await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", kv_id: "kv1", assets_jwt: "j" } });
    expect(r2.json.error.code).toMatch(/^(worker_in_use|not_this_install)$/);
    // A Worker under the name that is bound to no database, or another one, is not this install's: refused, owner or not.
    w.d1[0].owner = false;
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", db_id: "d1-live", kv_id: "kv1", assets_jwt: "j" } })).json.error.code).toMatch(/^(worker_in_use|not_this_install)$/);
    w.uploads.metadata = { bindings: [{ type: "d1", name: "DB", id: "d1-elsewhere" }] };
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", db_id: "d1-live", kv_id: "kv1", assets_jwt: "j" } })).json.error.code).toMatch(/^(worker_in_use|not_this_install)$/);
    // An unfinished install (bound to this database, no owner, no token, put up by this installer) is replaced.
    w.d1[0].owner = false; w.kv.push({ id: "kv1", title: "ownsend" }); w.secrets.add("INSTALL_SECRET");
    w.uploads.metadata = { bindings: [{ type: "d1", name: "DB", id: "d1-live" }] };
    expect((await req("POST", "/install/api/step", { step: "worker", ctx: { account_id: ACCT, worker: "ownsend", email: "a@b.co", db_id: "d1-live", kv_id: "kv1", assets_jwt: "j" } })).status).toBe(200);
  });

  it("a retried token step removes the token an earlier attempt made", async () => {
    await signIn();
    const c = { account_id: ACCT, worker: "ownsend", email: "a@b.co" };
    await req("POST", "/install/api/step", { step: "token", ctx: c });
    await req("POST", "/install/api/step", { step: "token", ctx: c }); // the first answer was lost
    expect(w.tokens.map((t) => t.id)).toEqual(["tok2"]);
    expect(w.tokens[0].name).toBe("Ownsend (ownsend, installer)");
  });

  it("a new run completes an unfinished install (Worker there, no owner, no token) instead of refusing it", async () => {
    w.workers.add("ownsend"); w.d1.push({ uuid: "d1-1", name: "ownsend" }); w.migrations.push("0001_init.sql");
    w.uploads.metadata = { bindings: [{ type: "d1", name: "DB", id: "d1-1" }] }; w.secrets.add("INSTALL_SECRET"); // put on by the interrupted run
    await signIn();
    const p = (await req("POST", "/install/api/preflight", {})).json.problems;
    expect(p.find((x: any) => x.code === "unfinished")).toMatchObject({ blocking: false });
    expect(p.find((x: any) => x.code === "worker_exists")).toBeUndefined();
    expect((await install()).failed).toBeUndefined();
  });

  it("the bootstrap gives up after a minute of token_permissions answers", async () => {
    w.bootstrapAnswers = Array.from({ length: 30 }, () => () => Response.json({ name: "token_permissions", message: "x" }, { status: 422 }));
    await signIn();
    const out = await install();
    expect(out.failed).toBe("bootstrap");
    expect(w.bootstrapCalls.length).toBe(13);
  });
});
describe("update", () => {
  /** A finished install: owner registered, the installer's marker written by the hand-over. */
  async function installed() {
    await signIn();
    const r = await install();
    expect(r.enroll).toBeTruthy();
    w.d1[0].owner = true; w.marker = true; w.secrets.add("TEAM_DOMAIN");
    await signIn(); // finish revoked the first sign-in
  }
  async function update(ctx: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "update" }) {
    const notes: string[] = []; let c: any = ctx;
    for (const step of UPDATE_STEPS) {
      const r = await req("POST", "/install/api/step", { step, ctx: c });
      if (r.status !== 200) return { failed: step, r, notes };
      c = r.json.ctx; notes.push(`${step}: ${r.json.note}`);
    }
    return { ctx: c, notes };
  }
  const withRelease = (version: string, extra: { name: string; sql: string }[]) => {
    const m = { ...manifest, version, vars: { ...manifest.vars, OWNSEND_VERSION: version }, migrations: [...manifest.migrations, ...extra] };
    ASSET_FILES["/install/bundle/manifest.json"] = JSON.stringify(m);
  };
  const restore = () => { ASSET_FILES["/install/bundle/manifest.json"] = JSON.stringify(manifest); };

  it("preflight offers the update for a Ownsend this installer made, with the installed version, and does not block", async () => {
    await installed();
    withRelease("10.0.0", []);
    try {
      const pf = (await req("POST", "/install/api/preflight", {})).json;
      expect(pf.update).toEqual({ installed: "9.9.9", host: "ownsend.acme.workers.dev" });
      expect(pf.problems.filter((p: any) => p.blocking)).toEqual([]);
      expect(pf.problems.find((p: any) => p.code === "update").message).toMatch(/Ownsend 9\.9\.9 is installed here.*uploads Ownsend 10\.0\.0/);
      expect(pf.problems.some((p: any) => p.code === "workers_paid")).toBe(false);
    } finally { restore(); }
  });

  it("a Ownsend the installer did not make (no marker) is still refused, with how to update it", async () => {
    await installed();
    w.marker = false;
    const pf = (await req("POST", "/install/api/preflight", {})).json;
    expect(pf.update).toBeUndefined();
    const p = pf.problems.find((x: any) => x.code === "worker_exists");
    expect(p.blocking).toBe(true);
    expect(p.message).toMatch(/not made by this installer/);
  });

  it("uploads the new release with the same resources, keeps every secret, applies only new migrations, makes no token", async () => {
    await installed();
    const tokensBefore = w.tokens.length, bootstrapsBefore = w.bootstrapCalls.length, putsBefore = w.puts!;
    const secretsBefore = [...w.secrets].sort();
    withRelease("10.0.0", [{ name: "0002_more.sql", sql: "ALTER TABLE settings ADD COLUMN x TEXT;" }]);
    try {
      const r = await update();
      expect(r.failed).toBeUndefined();
      expect(w.migrations).toEqual(["0001_init.sql", "0002_more.sql"]);
      expect(w.puts).toBe(putsBefore + 1);
      const meta = w.uploads.metadata;
      expect(meta.keep_bindings).toEqual(expect.arrayContaining(["secret_text", "secret_key"]));
      expect(meta.bindings.filter((b: any) => b.type === "secret_text")).toEqual([]);
      expect(meta.bindings).toEqual(expect.arrayContaining([{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }, { type: "plain_text", name: "OWNSEND_VERSION", text: "10.0.0" }]));
      expect(meta.assets.jwt).toBe("completion-jwt");
      expect([...w.secrets].sort()).toEqual(secretsBefore);
      expect(w.secrets.has("ENCRYPTION_KEY")).toBe(true);
      expect(w.tokens.length).toBe(tokensBefore);
      expect(w.bootstrapCalls.length).toBe(bootstrapsBefore);
      expect(w.d1.length).toBe(1); expect(w.kv.length).toBe(1);
      expect(r.ctx).toMatchObject({ mode: "update", host: "ownsend.acme.workers.dev" });
      expect(r.notes.at(-1)).toMatch(/Ownsend 10\.0\.0 is running/);
      expect(w.revoked).toContain(GRANT);
      expect(jar.has("ci_grant")).toBe(false);
    } finally { restore(); }
  });

  it("an update refuses the install-only steps, and a Worker without the marker is never replaced", async () => {
    await installed();
    const t = await req("POST", "/install/api/step", { step: "token", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "update" } });
    expect(t.status).toBe(409); expect(t.json.error.code).toBe("bad_step");
    w.marker = false;
    const putsBefore = w.puts;
    withRelease("10.0.0", [{ name: "0002_more.sql", sql: "SELECT 1;" }]);
    try {
      const r = await update();
      expect(r.failed).toBe("database"); // refused before anything is migrated
      expect(r.r!.json.error.code).toBe("not_installer");
      expect(w.migrations).toEqual(["0001_init.sql"]);
      expect(w.puts).toBe(putsBefore);
    } finally { restore(); }
  });

  it("uses the database and KV the Worker is bound to, whatever ids the browser sends or the namespace is called now", async () => {
    await installed();
    w.kv[0].title = "renamed-in-dashboard";
    const kvBefore = w.kv.length;
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "update" };
    log.length = 0;
    for (const step of UPDATE_STEPS) {
      const r = await req("POST", "/install/api/step", { step, ctx: { ...c, db_id: "d1-forged", kv_id: "kv-forged" } });
      expect(r.status).toBe(200);
      c = r.json.ctx;
    }
    expect(w.kv.length).toBe(kvBefore);
    expect(w.uploads.metadata.bindings).toEqual(expect.arrayContaining([{ type: "d1", name: "DB", id: "d1-1" }, { type: "kv_namespace", name: "KV", namespace_id: "kv1" }]));
    expect(log.some((l) => l.includes("d1-forged"))).toBe(false);
  });

  it("the Worker is not uploaded over a schema it does not expect, or without this run's files", async () => {
    await installed();
    const putsBefore = w.puts;
    const ctx = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "update", assets_jwt: "completion-jwt" };
    withRelease("10.0.0", [{ name: "0002_more.sql", sql: "SELECT 1;" }]);
    try {
      const r = await req("POST", "/install/api/step", { step: "worker", ctx });
      expect(r.json.error.code).toBe("migrations_pending");
    } finally { restore(); }
    const r2 = await req("POST", "/install/api/step", { step: "worker", ctx: { ...ctx, assets_jwt: undefined } });
    expect(r2.json.error.code).toBe("assets_missing");
    expect(w.puts).toBe(putsBefore);
  });

  it("a stale install run (finished in another tab) cannot delete the running Ownsend's token", async () => {
    await installed();
    const tokens = w.tokens.map((t) => t.id);
    const r = await req("POST", "/install/api/step", { step: "token", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", db_id: "d1-1" } });
    expect(r.status).toBe(409); expect(r.json.error.code).toMatch(/^(already_installed|not_this_install)$/);
    expect(w.tokens.map((t) => t.id)).toEqual(tokens);
  });

  it("an update on an account without Ownsend fails at the database, before anything is created or uploaded", async () => {
    await signIn();
    const r = await update();
    expect(r.failed).toBe("database");
    expect(r.r!.json.error.code).toBe("not_installed");
    expect(w.d1.length).toBe(0); expect(w.puts).toBeUndefined();
  });

  it("refuses an unknown mode in the context", async () => {
    await signIn();
    const r = await req("POST", "/install/api/step", { step: "database", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "replace" } });
    expect(r.status).toBe(422); expect(r.json.error.code).toBe("bad_context");
  });

  it("a custom domain: checked first, attached before the hand-over, waited for, and the passkey link goes there", async () => {
    await signIn();
    const check = (hostname: string) => req("POST", "/install/api/host-check", { account_id: ACCT, hostname, worker: "ownsend" });
    expect((await req("POST", "/install/api/host-check", { account_id: ACCT, hostname: "ownsend.example.com", worker: "Bad" })).json.error.code).toBe("bad_worker");
    expect((await check("ownsend.example.com")).json).toMatchObject({ ok: true, zone_id: "z1", attached: false });
    // The longest matching zone wins; the apex, other accounts' names, junk and taken names are refused with a sentence.
    expect((await check("mail.shop.example.com")).json).toMatchObject({ ok: true, zone_id: "z2" });
    expect((await check("shop.example.com")).json).toMatchObject({ ok: false, message: expect.stringContaining("the domain itself") });
    expect((await check("example.com")).json).toMatchObject({ ok: false, message: expect.stringContaining("ownsend.example.com") });
    expect((await check("ownsend.other.net")).json).toMatchObject({ ok: false, message: expect.stringContaining("not on a domain of this account") });
    expect((await check("bad host.example.com")).json.ok).toBe(false);
    w.dns = [{ name: "www.example.com", type: "CNAME" }];
    expect((await check("www.example.com")).json).toMatchObject({ ok: false, message: expect.stringContaining("CNAME") });
    w.domains = [{ hostname: "api.example.com", service: "billing" }];
    expect((await check("api.example.com")).json).toMatchObject({ ok: false, message: expect.stringContaining("billing") });

    w.customDown = 2;
    const run = await install({ account_id: ACCT, worker: "ownsend", email: "owner@example.com", custom_host: "ownsend.example.com" } as any);
    expect(run.failed).toBeUndefined();
    // Attached once, though the step ran three times (retries find it attached).
    expect(w.domains!.filter((x) => x.service === "ownsend")).toEqual([{ hostname: "ownsend.example.com", service: "ownsend", zone_id: "z1" }]);
    expect(run.notes.filter((n) => n.startsWith("domain:"))).toEqual(["domain: Waiting for ownsend.example.com to answer (certificate)", "domain: Waiting for ownsend.example.com to answer (certificate)", "domain: ownsend.example.com attached and answering"]);
    // The hand-over still goes to workers.dev (the secret never leaves the account's own address); the passkey link does not.
    expect(w.bootstrapCalls[0].url).toBe("https://ownsend.acme.workers.dev/app/install/bootstrap");
    expect(run.enroll.url).toBe("https://ownsend.example.com/app/install/enroll");
    expect(run.ctx.host).toBe("ownsend.example.com");
  });

  it("a custom domain the browser names but Cloudflare does not have is never used for the passkey link", async () => {
    await signIn();
    // Skipping the domain step: finish asks Cloudflare, finds nothing attached, and stays on workers.dev.
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", custom_host: "evil.example.com" };
    let enroll: any = null;
    for (const s of STEPS.filter((x) => x !== "domain")) { const r = await req("POST", "/install/api/step", { step: s, ctx: c }); expect(r.status).toBe(200); c = r.json.ctx; if (r.json.enroll) enroll = r.json.enroll; }
    expect(enroll.url).toBe("https://ownsend.acme.workers.dev/app/install/enroll");
    // A malformed name is refused before any step runs (finish revoked the sign-in: sign in again).
    await signIn();
    const bad = await req("POST", "/install/api/step", { step: "database", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", custom_host: "https://x.example.com/" } });
    expect(bad.status).toBe(422); expect(bad.json.error.code).toBe("bad_context");
  });

  it("a custom domain that redirects is not taken as answering", async () => {
    await signIn();
    w.domains = [{ hostname: "ownsend.example.com", service: "ownsend" }]; w.customRedirect = true;
    const r = await req("POST", "/install/api/step", { step: "domain", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", custom_host: "ownsend.example.com" } });
    expect(r.json.note).toBe("Waiting for ownsend.example.com to answer (certificate)");
  });

  it("the domain step refuses a name taken since the check, before attaching anything", async () => {
    await signIn();
    w.dns = [{ name: "ownsend.example.com", type: "A" }];
    const run = await install({ account_id: ACCT, worker: "ownsend", email: "owner@example.com", custom_host: "ownsend.example.com" } as any);
    expect(run.failed).toBe("domain"); expect(run.r!.json.error.code).toBe("host_taken");
    expect(w.domains ?? []).toEqual([]);
  });

  it("an update's Open Ownsend goes to the custom domain Ownsend has", async () => {
    await signIn();
    await install();
    await signIn();
    w.marker = true; w.domains = [{ hostname: "ownsend.example.com", service: "ownsend" }];
    const update = async () => { let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "update" }; for (const s of UPDATE_STEPS) { const r = await req("POST", "/install/api/step", { step: s, ctx: c }); expect(r.status, `${s}: ${r.text}`).toBe(200); c = r.json.ctx; } return c.host; };
    expect(await update()).toBe("ownsend.example.com");
    // The check before updating names the same address, not workers.dev.
    await signIn(); w.d1[0].owner = true;
    expect((await req("POST", "/install/api/preflight", {})).json.update.host).toBe("ownsend.example.com");
    w.d1[0].owner = false;
    // Several domains: the one the owner's last passkey was made on, not the first in the alphabet.
    await signIn(); w.domains.push({ hostname: "admin.example.com", service: "ownsend" }); w.passkeyHost = "ownsend.example.com";
    expect(await update()).toBe("ownsend.example.com");
    await signIn(); w.d1[0].owner = true;
    expect((await req("POST", "/install/api/preflight", {})).json.update.host).toBe("ownsend.example.com");
    w.d1[0].owner = false;
    // Several, and the passkey is on workers.dev: there.
    await signIn(); w.passkeyHost = "ownsend.acme.workers.dev";
    expect(await update()).toBe("ownsend.acme.workers.dev");
    await signIn(); w.d1[0].owner = true;
    expect((await req("POST", "/install/api/preflight", {})).json.update.host).toBe("ownsend.acme.workers.dev");
    w.d1[0].owner = false;
  });

  it("an installed Ownsend with no owner is offered a fresh passkey link, not an update", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true; w.d1[0].token = true; // bootstrapped: Ownsend's token is stored, no owner yet
    const pf = (await req("POST", "/install/api/preflight", { account_id: ACCT })).json;
    expect(pf.finish).toEqual({ host: "ownsend.acme.workers.dev", needs_update: false, installed: "9.9.9" });
    expect(pf.update).toBeUndefined();
    expect(pf.problems.find((p: any) => p.code === "finish")).toMatchObject({ blocking: false, message: expect.stringContaining("nobody has registered a passkey") });
    // With an owner it is the usual update offer.
    w.d1[0].owner = true;
    const pf2 = (await req("POST", "/install/api/preflight", { account_id: ACCT })).json;
    expect(pf2.finish).toBeUndefined(); expect(pf2.update).toBeTruthy();
  });

  it("finishing: a fresh secret on the Worker, a new ticket from Ownsend once it takes the secret, the secret removed, the link to its address", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true; w.domains = [{ hostname: "ownsend.example.com", service: "ownsend" }];
    w.reenrollAnswers = [() => Response.json({ name: "unauthorized" }, { status: 401 })]; // the secret is not there yet
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" };
    const notes: string[] = []; let enroll: any = null;
    for (let i = 0; i < 2;) {
      const r = await req("POST", "/install/api/step", { step: ["reenroll", "finish"][i], ctx: c });
      expect(r.status, r.text).toBe(200);
      c = r.json.ctx; notes.push(r.json.note);
      if (r.json.retry_in_s) continue;
      if (r.json.enroll) enroll = r.json.enroll;
      i++;
    }
    expect(notes).toEqual(["Waiting for Ownsend to take the new secret", "Fresh passkey link made", "Done"]);
    expect(w.secretValues).toHaveLength(1); // one secret, not one per retry
    expect(w.reenrollCalls!.map((x) => x.auth)).toEqual([`Bearer ${w.secretValues![0]}`, `Bearer ${w.secretValues![0]}`]);
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
    expect(enroll).toEqual({ url: "https://ownsend.example.com/app/install/enroll", ticket: "ENROLL-FRESH", fallback_url: "https://ownsend.acme.workers.dev/app/install/enroll" });
    expect(w.revoked).toContain(GRANT);
  });

  it("finishing stops when Ownsend already has an owner, and its steps stay apart from install and update", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true;
    w.reenrollAnswers = [() => Response.json({ name: "owner_exists", message: "This Ownsend already has an owner." }, { status: 409 })];
    const r = await req("POST", "/install/api/step", { step: "reenroll", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" } });
    expect(r.status).toBe(409); expect(r.json.error.code).toBe("owner_exists");
    expect((await req("POST", "/install/api/step", { step: "token", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" } })).json.error.code).toBe("bad_step");
    expect((await req("POST", "/install/api/step", { step: "reenroll", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com" } })).json.error.code).toBe("bad_step");
    expect((await req("POST", "/install/api/step", { step: "reenroll", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "update" } })).json.error.code).toBe("bad_step");
  });

  it("a Worker the installer did not make is never given a secret", async () => {
    await signIn(); await install(); await signIn();
    w.marker = false;
    const r = await req("POST", "/install/api/step", { step: "reenroll", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" } });
    expect(r.status).toBe(409); expect(r.json.error.code).toMatch(/^(not_installer|not_this_install)$/);
    expect(w.secretValues ?? []).toEqual([]);
  });

  it("a fresh install's hand-over also names workers.dev when the passkey link goes to a custom domain", async () => {
    await signIn();
    const run = await install({ account_id: ACCT, worker: "ownsend", email: "owner@example.com", custom_host: "ownsend.example.com" } as any);
    expect(run.enroll.fallback_url).toBe("https://ownsend.acme.workers.dev/app/install/enroll");
  });

  it("finishing a Ownsend older than this release updates it first, then makes the link", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true; w.d1[0].token = true;
    w.uploads.metadata.bindings = w.uploads.metadata.bindings.map((b: any) => (b.name === "OWNSEND_VERSION" ? { ...b, text: "0.1.12" } : b));
    const pf = (await req("POST", "/install/api/preflight", { account_id: ACCT })).json;
    expect(pf.finish).toMatchObject({ needs_update: true, installed: "0.1.12" });
    expect(pf.problems.find((p: any) => p.code === "finish").message).toContain("first updates it to 9.9.9");
    const puts = w.puts ?? 0;
    let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" }; let enroll: any = null;
    const steps = [...UPDATE_STEPS.filter((x) => x !== "finish"), "reenroll", "finish"];
    for (let i = 0; i < steps.length;) {
      const r = await req("POST", "/install/api/step", { step: steps[i], ctx: c });
      expect(r.status, `${steps[i]}: ${r.text}`).toBe(200);
      c = r.json.ctx; if (r.json.retry_in_s) continue; if (r.json.enroll) enroll = r.json.enroll; i++;
    }
    expect(w.puts).toBe(puts + 1); // the Worker was uploaded once, as an update
    expect(enroll.ticket).toBe("ENROLL-FRESH");
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
    // Install-only steps stay out of finishing.
    await signIn();
    expect((await req("POST", "/install/api/step", { step: "address", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" } })).json.error.code).toBe("bad_step");
  });

  it("a stopped finish leaves no secret behind, and Try again puts a new one", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true;
    w.reenrollAnswers = [() => Response.json({ name: "owner_exists" }, { status: 409 })];
    const ctx = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "enroll" };
    expect((await req("POST", "/install/api/step", { step: "reenroll", ctx })).status).toBe(409);
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
    const r = await req("POST", "/install/api/step", { step: "reenroll", ctx });
    expect(r.json.note).toBe("Fresh passkey link made");
    expect(w.secretValues).toHaveLength(2);
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false); // gone as soon as the ticket is in hand
  });

  it("an owned Ownsend is offered recovery beside the update, unless Access protects it", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true; w.d1[0].owner = true;
    const pf = (await req("POST", "/install/api/preflight", { account_id: ACCT })).json;
    expect(pf.update).toBeTruthy(); expect(pf.recover).toEqual({ needs_update: false });
    w.d1[0].mode = "access";
    expect((await req("POST", "/install/api/preflight", { account_id: ACCT })).json.recover).toBeUndefined();
  });

  it("recovering: Ownsend's recover endpoint, the secret removed, the link to the address the owner came from", async () => {
    await signIn(); await install(); await signIn();
    // Two custom domains, and one on another Worker: only this Worker's addresses receive the ticket.
    w.marker = true; w.d1[0].owner = true; w.domains = [{ hostname: "ownsend.example.com", service: "ownsend" }, { hostname: "mail.example.com", service: "ownsend" }, { hostname: "shop.example.com", service: "shop" }];
    const go = async (return_host?: string) => {
      let c: any = { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "recover", ...(return_host ? { return_host } : {}) }; let enroll: any = null;
      for (let i = 0; i < 2;) {
        const r = await req("POST", "/install/api/step", { step: ["reenroll", "finish"][i], ctx: c });
        expect(r.status, r.text).toBe(200);
        c = r.json.ctx; if (r.json.retry_in_s) continue; if (r.json.enroll) enroll = r.json.enroll; i++;
      }
      return enroll;
    };
    // Came from workers.dev: back there, no fallback.
    expect(await go("ownsend.acme.workers.dev")).toEqual({ url: "https://ownsend.acme.workers.dev/app/install/enroll", ticket: "ENROLL-FRESH" });
    expect(w.reenrollCalls!.at(-1)!.path).toBe("/app/install/recover");
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
    await signIn();
    expect((await go("mail.example.com")).url).toBe("https://mail.example.com/app/install/enroll");
    // An address that is not this Worker's never receives the ticket: Ownsend's own choice instead (workers.dev with two domains).
    for (const h of ["ownsend.attacker.example.net", "shop.example.com"]) {
      await signIn();
      expect((await go(h)).url).toBe("https://ownsend.acme.workers.dev/app/install/enroll");
    }
    // Install-only steps stay out of recovery.
    await signIn();
    expect((await req("POST", "/install/api/step", { step: "bootstrap", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "recover" } })).json.error.code).toBe("bad_step");
  });

  it("Ownsend's refusal reaches the page in its own words", async () => {
    await signIn(); await install(); await signIn();
    w.marker = true; w.d1[0].owner = true;
    w.reenrollAnswers = [() => Response.json({ name: "mode_is_access", message: "This Ownsend is protected by Cloudflare Access: sign in through Access; passkeys are not used." }, { status: 409 })];
    const r = await req("POST", "/install/api/step", { step: "reenroll", ctx: { account_id: ACCT, worker: "ownsend", email: "owner@example.com", mode: "recover" } });
    expect(r.json.error).toMatchObject({ code: "mode_is_access", message: expect.stringContaining("Cloudflare Access") });
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
  });
});

describe("Sign in with Cloudflare (/signin/: a narrow grant that only gets Ownsend a sign-in link)", () => {
  const DEV = "ownsend.acme.workers.dev";
  const ownsend = (version = "0.1.15") => { w.workers.add("ownsend"); w.uploads.metadata = { bindings: [{ type: "plain_text", name: "OWNSEND_VERSION", text: version }] }; };
  const call = (host: unknown, state?: string, origin: string | null = ORIGIN) => req("POST", "/install/api/signin", { host, ...(state ? { state } : {}) }, origin);

  it("asks Cloudflare for three scopes only, returns to /signin/, and keeps that grant apart from an install's", async () => {
    const login = await req("GET", "/install/login?then=signin", undefined, null);
    expect(new URL(login.headers.get("Location")!).searchParams.get("scope")!.split(" ")).toEqual(["user-details.read", "account-settings.read", "workers-scripts.edit"]);
    expect(SIGNIN_SCOPES).not.toContain("account-api-tokens.write");
    jar.clear();
    const cb = await signIn("signin");
    expect(cb.headers.get("Location")).toBe("/signin/?signed-in");
    expect(jar.has("ci_signin")).toBe(true); expect(jar.has("ci_grant")).toBe(false);
    // The narrow grant is not an installer grant, and the installer's is not a sign-in.
    expect((await req("POST", "/install/api/preflight", {})).status).toBe(401);
    jar.clear(); await signIn();
    expect((await call(DEV)).status).toBe(401);
  });

  it("puts a one-time secret, waits for Ownsend to take it, hands back its link, then removes the secret and revokes the grant", async () => {
    ownsend(); await signIn("signin");
    w.reenrollAnswers = [() => Response.json({ name: "unauthorized" }, { status: 401 })]; // the secret is not there yet
    const first = await call(DEV);
    expect(first.status).toBe(200); expect(first.json.retry_in_s).toBe(5); expect(typeof first.json.state).toBe("string");
    expect(w.secrets.has("INSTALL_SECRET")).toBe(true); expect(w.revoked).toEqual([]);
    const done = await call(DEV, first.json.state);
    expect(done.status, done.text).toBe(200);
    expect(done.json.enroll).toEqual({ url: `https://${DEV}/app/install/enroll`, ticket: "ENROLL-FRESH" });
    expect(w.secretValues).toHaveLength(1); // retries reuse the secret
    expect(w.reenrollCalls!.map((c) => c.path)).toEqual(["/app/install/recover", "/app/install/recover"]);
    expect(w.secrets.has("INSTALL_SECRET")).toBe(false);
    expect(w.revoked).toEqual([GRANT]); expect(jar.has("ci_signin")).toBe(false);
    // A state for another host is not taken: it starts over (and finds nothing, since the grant is gone).
    expect((await call("other.example.com", first.json.state)).status).toBe(401);
  });

  it("finds an Ownsend under the name it chose, by its address, and never secrets a Worker that is not one", async () => {
    w.workers.add("mail-hub"); w.bindingsOf = { "mail-hub": [{ type: "plain_text", name: "OWNSEND_VERSION", text: "0.1.30" }], storefront: [] };
    w.workers.add("storefront"); w.domains = [{ hostname: "mail.example.com", service: "mail-hub" }];
    await signIn("signin");
    const dev = await call("mail-hub.acme.workers.dev");
    expect(dev.status, dev.text).toBe(200);
    expect(dev.json.enroll.url).toBe("https://mail-hub.acme.workers.dev/app/install/enroll");
    expect(log.filter((l) => l.startsWith("PUT ") && l.includes("/secrets"))).toEqual(["PUT /accounts/A/workers/scripts/mail-hub/secrets"]);
    jar.clear(); w.revoked = []; w.secretValues = []; await signIn("signin");
    expect((await call("mail.example.com")).json.enroll.url).toBe("https://mail.example.com/app/install/enroll");
    jar.clear(); w.revoked = []; w.secretValues = []; await signIn("signin");
    const before = log.length;
    const other = await call("storefront.acme.workers.dev"); // a Worker of the account, but not a Ownsend
    expect(other.json.error.code).toBe("not_found");
    expect(log.slice(before).filter((l) => !l.startsWith("GET "))).toEqual([]);
  });

  it("returns to a custom domain only if it is attached to this Worker", async () => {
    ownsend(); w.domains = [{ hostname: "mail.example.com", service: "ownsend" }, { hostname: "shop.example.com", service: "storefront" }];
    await signIn("signin");
    const ok = await call("mail.example.com");
    expect(ok.json.enroll.url).toBe("https://mail.example.com/app/install/enroll");
    jar.clear(); w.revoked = []; w.secretValues = []; await signIn("signin");
    const other = await call("shop.example.com");
    expect(other.status).toBe(409); expect(other.json.error.code).toBe("not_found");
    expect(w.secretValues).toEqual([]); expect(w.revoked).toEqual([GRANT]);
  });

  it("an older Ownsend is not updated from here: it is sent to the installer, and nothing is put on it", async () => {
    ownsend("0.1.14"); await signIn("signin");
    const r = await call(DEV);
    expect(r.status).toBe(409); expect(r.json.error).toMatchObject({ code: "needs_update", link: "/install/" });
    expect(w.secretValues ?? []).toEqual([]); expect(w.puts ?? 0).toBe(0);
    expect(w.revoked).toEqual([GRANT]);
  });

  it("Ownsend's own refusals end it with the secret removed: Access mode, no owner", async () => {
    ownsend(); await signIn("signin");
    w.reenrollAnswers = [() => Response.json({ name: "mode_is_access", message: "Access." }, { status: 409 })];
    const r = await call(DEV);
    expect(r.json.error.code).toBe("mode_is_access"); expect(w.secrets.has("INSTALL_SECRET")).toBe(false); expect(w.revoked).toEqual([GRANT]);
    jar.clear(); await signIn("signin");
    w.reenrollAnswers = [() => Response.json({ name: "no_owner", message: "No owner." }, { status: 409 })];
    expect((await call(DEV)).json.error).toMatchObject({ code: "no_owner", link: "/install/" });
  });

  it("each retry finds the Ownsend again: a domain detached meanwhile gets no link", async () => {
    ownsend(); w.domains = [{ hostname: "mail.example.com", service: "ownsend" }];
    await signIn("signin");
    w.reenrollAnswers = [() => Response.json({ name: "unauthorized" }, { status: 401 })];
    const first = await call("mail.example.com");
    expect(first.json.retry_in_s).toBe(5);
    w.domains = [];
    const r = await call("mail.example.com", first.json.state);
    expect(r.status).toBe(409); expect(r.json.error.code).toBe("not_found"); expect(r.json).not.toHaveProperty("enroll");
    expect(w.reenrollCalls).toHaveLength(1);
  });

  it("a retry state does not carry authority: a grant that cannot see the account gets nothing from it", async () => {
    ownsend(); await signIn("signin");
    w.reenrollAnswers = [() => Response.json({ name: "unauthorized" }, { status: 401 })];
    const first = await call(DEV);
    w.workers.clear(); // this grant no longer sees a Ownsend there
    const r = await call(DEV, first.json.state);
    expect(r.json.error.code).toBe("not_found"); expect(w.reenrollCalls).toHaveLength(1);
  });

  it("any failure ends the sign-in: a body that is not an object is refused and the grant revoked", async () => {
    ownsend(); await signIn("signin");
    const r = await req("POST", "/install/api/signin", null);
    expect(r.status).toBe(409); expect(r.json.error.code).toBe("bad_host");
    expect(w.revoked).toEqual([GRANT]); expect(jar.has("ci_signin")).toBe(false);
  });

  it("refuses another origin, a missing or bad host, and an account without Ownsend", async () => {
    ownsend(); await signIn("signin");
    expect((await call(DEV, undefined, "https://evil.example.com")).status).toBe(403);
    expect((await call("not a host")).json.error.code).toBe("bad_host");
    jar.clear(); await signIn("signin"); w.workers.clear();
    expect((await call(DEV)).json.error.code).toBe("not_found");
  });
});
