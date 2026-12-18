import { describe, it, expect, beforeEach } from "vitest";
import { handle, type InstallerEnv } from "../installer/src/index";
import { SCOPES } from "../installer/src/install";
import { USTEPS, TOKEN_NAME, MARKER, objectPath, UNINSTALL_SCOPES } from "../installer/src/uninstall";
import { seal } from "../installer/src/session";

/** uninstalling an installer-made Ownsend from the installer, against a fake Cloudflare. */
const ORIGIN = "https://install.ownsend.dev";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const ACCT = "0123456789abcdef0123456789abcdef";
const GRANT = "oauth-access-token-uninstall";
const hex = (n: number) => n.toString(16).padStart(32, "0");
const DB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", OTHER_DB = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
const env: InstallerEnv = { ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher, INSTALLER_KEY: KEY, OAUTH_CLIENT_ID: "client123", PUBLIC_ORIGIN: ORIGIN };

interface Q { queue_id: string; queue_name: string; consumers: { consumer_id: string; script: string; dead_letter_queue?: string }[] }
interface World {
  worker: boolean; marker: boolean; depMarker?: boolean; d1: { uuid: string; name: string }[]; domains: string[]; kv: { id: string; title: string }[]; r2: Map<string, string[]>;
  queues: Q[]; tokens: { id: string; name: string }[]; revoked: string[]; deletes: string[]; failNext: Map<string, number>; badPaths: string[]; workerCreated: string; bucketCreated: string; rebindDb?: string; extraFirst?: boolean; noDb?: boolean;
  dep?: { name: string; created: string; alive: boolean; db: string; tables: number; version: boolean; publicHost?: string; bucketName?: string };
  customDomain?: string; detached?: string[]; domainsTaken?: { hostname: string; service: string }[]; apps: { id: string; name: string; domain: string; type?: string; self_hosted_domains?: string[]; destinations?: any[] }[]; accessOff?: boolean | "off";
}
let w: World;
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], result: null }, { status });

async function cf(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input)); const method = init?.method ?? "GET";
  if (url.host === "dash.cloudflare.com" && url.pathname === "/oauth2/revoke") { w.revoked.push(new URLSearchParams(String(init?.body)).get("token")!); return new Response(null); }
  if (new Headers(init?.headers).get("Authorization") !== `Bearer ${GRANT}`) return err(401, 10000, "Authentication error");
  const raw = url.pathname.replace("/client/v4", ""); const A = `/accounts/${ACCT}`;
  for (const [prefix, status] of w.failNext) if (`${method} ${raw.replace(A, "A")}`.startsWith(prefix)) { w.failNext.delete(prefix); return err(status, 10001, "injected failure"); }
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  if (method === "DELETE") w.deletes.push(raw.replace(A, "A"));
  const path = raw;
  if (path === "/user") return ok({ email: "Owner@Example.com" });
  if (path === "/accounts") return ok([{ id: ACCT, name: "Main" }]);
  if (path === `${A}/workers/subdomain`) return ok({ subdomain: "acme" });
  const ds = w.dep && path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)(\/settings)?$/);
  if (ds && ds[1] === w.dep!.name) {
    const d = w.dep!;
    if (ds[2]) return d.alive ? ok({ bindings: [
      ...(d.version ? [{ type: "plain_text", name: "OWNSEND_VERSION", text: "0.1.8" }] : []),
      ...(d.publicHost ? [{ type: "plain_text", name: "PUBLIC_HOST", text: d.publicHost }] : []),
      { type: "d1", name: "DB", id: d.db }, { type: "kv_namespace", name: "KV", namespace_id: hex(3) }, { type: "r2_bucket", name: "R2", bucket_name: d.bucketName ?? "dep-bucket" },
      { type: "queue", name: "JOBS", queue_name: "dep-jobs" },
    ] }) : err(404, 10007, "not found");
    if (method === "DELETE") { if (!d.alive) return err(404, 10007, "nf"); if (w.customDomain) return err(400, 10021, "the Worker still has custom domains (fake: detach first)"); if (w.queues.some((q) => q.consumers.some((c) => c.script === d.name))) return err(400, 10064, "still a consumer"); d.alive = false; return ok(null); }
  }
  if (path === `${A}/workers/domains/cd1` && method === "DELETE") { if (!w.customDomain) return err(404, 100114, "nf"); w.detached = [...(w.detached ?? []), w.customDomain]; w.customDomain = undefined; return ok(null); }
  if (path === `${A}/workers/domains`) {
    const all = [...(w.customDomain && w.dep ? [{ id: "cd1", hostname: w.customDomain, service: w.dep.name }] : []), ...(w.domainsTaken ?? [])];
    return ok(all); // the service filter is not relied on
  }
  if (path === `${A}/access/apps` && method === "GET") return w.accessOff ? err(403, 12006, w.accessOff === "off" ? "access.api.error.not_enabled: Access is not enabled." : "Access: forbidden") : ok(w.apps);
  const aq = path.match(/^\/accounts\/[^/]+\/access\/apps\/([^/]+)$/);
  if (aq) { const app = w.apps.find((x) => x.id === aq[1]); if (!app) return err(404, 12130, "nf"); if (method === "GET") return ok(app); w.apps = w.apps.filter((x) => x !== app); return ok(null); }
  if (path === `${A}/workers/scripts/ownsend/settings`) return w.worker ? ok({ bindings: [
    { type: "plain_text", name: "OWNSEND_VERSION", text: "0.1.9" },
    ...(w.extraFirst ? [{ type: "d1", name: "OLD_DB", id: OTHER_DB }] : []),
    ...(w.noDb ? [] : [{ type: "d1", name: "DB", id: w.rebindDb ?? DB }]), { type: "kv_namespace", name: "KV", namespace_id: hex(1) }, { type: "r2_bucket", name: "R2", bucket_name: "ownsend" },
    { type: "queue", name: "JOBS", queue_name: "ownsend-jobs" }, { type: "queue", name: "EVENTS", queue_name: "ownsend-events" },
  ] }) : err(404, 10007, "not found");
  if (path === `${A}/workers/scripts` && method === "GET") return ok([...(w.worker ? [{ id: "ownsend", created_on: w.workerCreated }] : []), ...(w.dep?.alive ? [{ id: w.dep.name, created_on: w.dep.created }] : [])]);
  if (path === `${A}/workers/scripts/ownsend` && method === "DELETE") {
    if (url.searchParams.has("force")) w.badPaths.push("force");
    if (!w.worker) return err(404, 10007, "nf");
    if (w.queues.some((q) => q.consumers.some((c) => c.script === "ownsend"))) return err(400, 10064, "still a consumer");
    w.worker = false; return ok(null);
  }
  if (path === `${A}/storage/kv/namespaces/${hex(3)}/values/${encodeURIComponent(MARKER)}`) return w.depMarker ? new Response("{}") : err(404, 10009, "key not found");
  if (path === `${A}/storage/kv/namespaces/${hex(1)}/values/${encodeURIComponent(MARKER)}`) return w.marker && w.kv.some((k) => k.id === hex(1)) ? new Response("{}") : err(404, 10009, "key not found");
  if (path === `${A}/d1/database` && method === "GET") return ok(w.d1);
  const dq = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/]+)(\/query)?$/);
  if (dq && dq[2]) {
    if (!w.d1.some((d) => d.uuid === dq[1])) return err(404, 7404, "nf");
    if (/sqlite_master/.test(body.sql)) return ok([{ results: [{ n: w.dep && dq[1] === w.dep.db ? w.dep.tables : 4 }] }]);
    return ok([{ results: /FROM domains/.test(body.sql) ? w.domains.map((name) => ({ name })) : [] }]);
  }
  if (dq && method === "DELETE") { const n = w.d1.length; w.d1 = w.d1.filter((d) => d.uuid !== dq[1]); return n === w.d1.length ? err(404, 7404, "nf") : ok(null); }
  if (path === `${A}/storage/kv/namespaces` && method === "GET") return ok(w.kv);
  const kq = path.match(/^\/accounts\/[^/]+\/storage\/kv\/namespaces\/([^/]+)$/);
  if (kq && method === "DELETE") { const n = w.kv.length; w.kv = w.kv.filter((k) => k.id !== kq[1]); return n === w.kv.length ? err(404, 10013, "nf") : ok(null); }
  if (path === `${A}/queues` && method === "GET") return ok(w.queues);
  const qq = path.match(/^\/accounts\/[^/]+\/queues\/([0-9a-f]{32})(?:\/consumers\/([^/]+))?$/);
  if (qq) {
    const q = w.queues.find((x) => x.queue_id === qq[1]);
    if (!q) return err(404, 11000, "nf");
    if (qq[2]) { q.consumers = q.consumers.filter((c) => c.consumer_id !== qq[2]); return ok(null); }
    if (method === "GET") return ok(q);
    w.queues = w.queues.filter((x) => x !== q); return ok(null);
  }
  const rq = path.match(/^\/accounts\/[^/]+\/r2\/buckets\/([^/]+)(\/objects(?:\/(.+))?)?$/);
  if (rq) {
    const b = w.r2.get(rq[1]);
    if (!b) return err(404, 10006, "The specified bucket does not exist.");
    if (rq[2] === "/objects") return ok(b.slice(0, Number(url.searchParams.get("per_page") ?? 1000)).map((key) => ({ key })));
    if (rq[3]) {
      // Cloudflare's object path keeps the key's slashes: an encoded slash names another (missing) object.
      if (/%2F/i.test(rq[3])) { w.badPaths.push(rq[3]); return err(404, 10007, "object not found"); }
      const key = rq[3].split("/").map(decodeURIComponent).join("/");
      if (!b.includes(key)) return err(404, 10007, "object not found");
      w.r2.set(rq[1], b.filter((k) => k !== key)); return ok(null);
    }
    if (method === "GET") return ok({ name: rq[1], creation_date: w.bucketCreated });
    if (b.length) return err(409, 10008, "bucket not empty");
    w.r2.delete(rq[1]); return ok(null);
  }
  if (path === `${A}/tokens` && method === "GET") return ok(w.tokens);
  const tq = path.match(/^\/accounts\/[^/]+\/tokens\/([0-9a-f]{32})$/);
  if (tq && method === "DELETE") { const n = w.tokens.length; w.tokens = w.tokens.filter((t) => t.id !== tq[1]); return n === w.tokens.length ? err(404, 1003, "nf") : ok(null); }
  return err(404, 7003, `fake: no route ${method} ${path}`);
}

async function call(path: string, body: unknown, opts: { grant?: boolean; scope?: string } = {}) {
  const headers: Record<string, string> = { Origin: ORIGIN, "Content-Type": "application/json" };
  if (opts.grant !== false) headers.Cookie = `ci_grant=${await seal(KEY, "grant", { access_token: GRANT, scope: opts.scope ?? SCOPES.join(" ") }, 3600)}`;
  const r = await handle(new Request(`${ORIGIN}/install/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env, cf as typeof fetch);
  return { status: r.status, body: await r.json<any>() };
}
const step = (step: string, sealed: string, account_id = ACCT) => call("uninstall-step", { step, account_id, sealed });

async function runAll(sealed: string, from = 0) {
  for (const s of USTEPS.slice(from)) {
    let r = await step(s, sealed);
    for (let i = 0; r.status === 200 && r.body.retry_in_s && i < 50; i++) { sealed = r.body.sealed; r = await step(s, sealed); }
    if (r.status !== 200) return { ...r, failedAt: s, sealed };
    sealed = r.body.sealed;
  }
  return { status: 200, body: {}, failedAt: null, sealed };
}

beforeEach(() => {
  const queue = (i: number, name: string, consumer: string | null = "ownsend"): Q => ({ queue_id: hex(100 + i), queue_name: name, consumers: consumer ? [{ consumer_id: `c${i}`, script: consumer }] : [] });
  w = {
    worker: true, marker: true, d1: [{ uuid: DB, name: "ownsend" }, { uuid: OTHER_DB, name: "other-app" }], domains: [],
    kv: [{ id: hex(1), title: "ownsend" }, { id: hex(2), title: "unrelated" }],
    r2: new Map([["ownsend", [...Array.from({ length: 450 }, (_, i) => `bodies/em_${i}.json`), "inbound/2026/12/08/in_1.eml"]], ["unrelated", ["x"]]]),
    queues: [queue(1, "ownsend-jobs"), queue(2, "ownsend-events"), queue(3, "ownsend-jobs-dlq"), queue(4, "ownsend-events-dlq"), queue(5, "someone-else", null)],
    tokens: [{ id: hex(500), name: TOKEN_NAME }, { id: hex(501), name: "My CI token" }], revoked: [], deletes: [], failNext: new Map(), badPaths: [], workerCreated: "2026-12-08T11:40:00Z", bucketCreated: "2026-12-08T11:39:00Z", apps: [],
  };
});

describe("uninstall from the installer", () => {
  it("plans from the Worker's bindings, proven by the installer's marker, and seals the inventory", async () => {
    const r = await call("uninstall-plan", {});
    expect(r.status).toBe(200);
    expect(r.body.problems).toEqual([]);
    expect(r.body.host).toBe("ownsend.acme.workers.dev");
    expect(r.body.items.join("\n")).toMatch(/token[\s\S]*Worker ownsend[\s\S]*ownsend-jobs[\s\S]*D1 database ownsend[\s\S]*KV namespace ownsend[\s\S]*R2 bucket ownsend/);
    expect(r.body.items.join("\n")).not.toMatch(/other-app|unrelated|someone-else/);
    expect(typeof r.body.sealed).toBe("string");
    expect(r.body.sealed).not.toContain(DB); // opaque to the browser
  });

  it("removes exactly this Ownsend: consumers before the Worker, no force, the bucket emptied with its key slashes; the rest untouched, the sign-in revoked", async () => {
    const plan = await call("uninstall-plan", {});
    const r = await runAll(plan.body.sealed);
    expect(r.status).toBe(200);
    expect(w.worker).toBe(false);
    expect(w.d1.map((d) => d.name)).toEqual(["other-app"]);
    expect(w.kv.map((k) => k.title)).toEqual(["unrelated"]);
    expect([...w.r2.keys()]).toEqual(["unrelated"]);
    expect(w.queues.map((q) => q.queue_name)).toEqual(["someone-else"]);
    expect(w.tokens.map((t) => t.name)).toEqual(["My CI token"]);
    expect(w.revoked).toEqual([GRANT]);
    expect(w.badPaths).toEqual([]);
    const first = (p: string) => w.deletes.findIndex((d) => d.startsWith(p));
    expect(first("A/tokens/")).toBeLessThan(first("A/workers/scripts/ownsend"));
    expect(first("A/queues/")).toBeLessThan(first("A/workers/scripts/ownsend"));
    expect(w.deletes.filter((d) => d.startsWith("A/r2/buckets/ownsend/objects/")).length).toBe(451);
    expect(objectPath("inbound/a b/c.eml")).toBe("inbound/a%20b/c.eml");
  });

  it("acts only on the sealed inventory: a missing, forged, expired or other-account plan deletes nothing", async () => {
    const forged = await seal(btoa(String.fromCharCode(...new Uint8Array(32).fill(1))), `uninstall:${ACCT}`, { account_id: ACCT, db_id: OTHER_DB, kv_id: hex(2), bucket: "unrelated", queues: [hex(105)], host: null }, 3600);
    const expired = await seal(KEY, `uninstall:${ACCT}`, { account_id: ACCT, db_id: OTHER_DB, kv_id: hex(2), bucket: "unrelated", queues: [hex(105)], host: null }, -10);
    const otherAcct = await seal(KEY, `uninstall:${hex(7)}`, { account_id: hex(7), db_id: OTHER_DB, kv_id: hex(2), bucket: null, queues: [], host: null }, 3600);
    for (const s of USTEPS) {
      for (const [sealed, acct] of [[forged, ACCT], [expired, ACCT], [otherAcct, ACCT], ["", ACCT], ["x.y", ACCT]] as const) {
        const r = await step(s, sealed, acct);
        expect(r.status).toBe(422);
        expect(r.body.error.code).toBe("plan_expired");
      }
    }
    // A step body cannot name ids at all: only account_id and sealed are read.
    const plan = await call("uninstall-plan", {});
    await call("uninstall-step", { step: "check", account_id: ACCT, sealed: plan.body.sealed, ctx: { db_id: OTHER_DB }, db_id: OTHER_DB, inv: { db_id: OTHER_DB } });
    expect(w.d1.map((d) => d.name)).toEqual(["ownsend", "other-app"]);
    expect(w.deletes.some((d) => d.includes(OTHER_DB) || d.includes(hex(2)) || d.includes("unrelated") || d.includes(hex(105)) || d.includes(hex(501)))).toBe(false);
  });

  it("refuses while Ownsend still manages a sending domain: in the plan, and at every deleting step even after check passed", async () => {
    w.domains = ["mail.example.com"];
    const blocked = await call("uninstall-plan", {});
    expect(blocked.body.problems).toEqual([expect.objectContaining({ code: "domains_left", blocking: true, link: "https://ownsend.acme.workers.dev/app/settings/system#uninstall" })]);
    expect(blocked.body.sealed).toBeNull();
    w.domains = [];
    const { sealed } = (await call("uninstall-plan", {})).body;
    const checked = await step("check", sealed);
    expect(checked.status).toBe(200);
    w.domains = ["late.example.com"]; // added mid-run
    for (const s of ["check", "token"]) {
      const r = await step(s, checked.body.sealed);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("domains_left");
    }
    expect(w.deletes).toEqual([]);
  });

  it("fails closed when the domains cannot be read", async () => {
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.failNext.set(`POST A/d1/database/${DB}/query`, 500);
    const r = await step("check", sealed);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("domains_unreadable");
    expect(w.deletes).toEqual([]);
  });

  it("refuses when another Worker consumes the queues, naming it, at plan and at every step", async () => {
    w.queues[0].consumers.push({ consumer_id: "cx", script: "ownsend-acme" });
    const plan = await call("uninstall-plan", {});
    expect(plan.body.problems).toEqual([expect.objectContaining({ code: "other_ownsend", message: expect.stringContaining("ownsend-acme") })]);
    expect(plan.body.problems[0].message).not.toMatch(/Worker ownsend,|Worker ownsend /);
    w.queues[0].consumers.pop();
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.queues[0].consumers.push({ consumer_id: "cx", script: "ownsend-acme" });
    expect((await step("check", sealed)).body.error.code).toBe("other_ownsend");
    expect(w.deletes).toEqual([]);
  });

  it("a Worker named ownsend without the installer's marker is a deploy-button install: its account tokens are never touched", async () => {
    w.marker = false;
    const plan = (await call("uninstall-plan", {})).body;
    expect(plan.mode).toBe("deploy");
    expect(plan.items.join("\n")).not.toMatch(/token/);
    expect((await runAll(plan.sealed)).status).toBe(200);
    expect(w.tokens).toHaveLength(2);
  });

  it("with no Worker, things matching the installer's names are only listed for the dashboard, never planned", async () => {
    w.worker = false;
    const r = await call("uninstall-plan", {});
    expect(r.body.sealed).toBeNull();
    expect(r.body.problems.map((p: any) => p.code)).toEqual(["no_worker"]);
    expect(r.body.leftovers).toEqual(expect.arrayContaining(["D1 database ownsend", "KV namespace ownsend", "R2 bucket ownsend", "Queue ownsend-jobs", `API token "${TOKEN_NAME}"`]));
    expect(w.deletes).toEqual([]);
  });

  it("resumes an interrupted run from its sealed plan after the Worker is gone; every step is idempotent", async () => {
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.failNext.set("DELETE A/d1/database/", 500);
    const first = await runAll(sealed);
    expect(first.failedAt).toBe("database");
    expect(first.status).toBe(502);
    expect(w.worker).toBe(false);
    expect(w.d1.map((d) => d.name)).toEqual(["ownsend", "other-app"]); // nothing after the failure ran
    expect(w.kv.some((k) => k.title === "ownsend")).toBe(true);
    const again = await runAll(first.sealed!, USTEPS.indexOf("database")); // resumes where it stopped
    expect(again.status).toBe(200);
    expect(w.d1.map((d) => d.name)).toEqual(["other-app"]);
    expect((await runAll(again.sealed!)).status).toBe(200); // and a full rerun of a finished run finds nothing
  });

  it("an error other than not-found stops the step (nothing is skipped silently)", async () => {
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.failNext.set(`DELETE A/tokens/${hex(500)}`, 403);
    const r = await step("token", (await step("check", sealed)).body.sealed);
    expect(r.status).not.toBe(200);
    expect(w.tokens.some((t) => t.name === TOKEN_NAME)).toBe(true);
  });

  it("a bucket whose listed objects cannot be deleted stops with a message instead of looping", async () => {
    const { sealed } = (await call("uninstall-plan", {})).body;
    const done = await runAll(sealed);
    expect(done.status).toBe(200);
    w.r2.set("ownsend", ["ghost"]); // the same bucket again, listing an object that cannot be deleted
    const realCf = cf;
    const r = await handle(new Request(`${ORIGIN}/install/api/uninstall-step`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json", Cookie: `ci_grant=${await seal(KEY, "grant", { access_token: GRANT }, 3600)}` }, body: JSON.stringify({ step: "r2", account_id: ACCT, sealed: done.sealed }) }), env,
      (async (i: RequestInfo | URL, init?: RequestInit) => (init?.method === "DELETE" && String(i).includes("/objects/") ? err(404, 10007, "object not found") : realCf(i, init))) as typeof fetch);
    expect(r.status).toBe(409);
    expect((await r.json<any>()).error.code).toBe("r2_stuck");
  });

  it("steps run in order: none can be skipped, so KV and R2 never go before the guarded database step", async () => {
    w.domains = [];
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.domains = ["mail.example.com"];
    for (const s of ["token", "worker", "queues", "database", "kv", "r2", "finish"]) {
      const r = await step(s, sealed);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("out_of_order");
    }
    expect(w.deletes).toEqual([]);
    expect(w.revoked).toEqual([]);
    // Each step's state lets only the next one through.
    w.domains = [];
    const checked = await step("check", sealed);
    expect((await step("worker", checked.body.sealed)).body.error.code).toBe("out_of_order");
    expect((await step("kv", checked.body.sealed)).body.error.code).toBe("out_of_order");
    expect((await step("token", checked.body.sealed)).status).toBe(200);
  });

  it("a plan replayed after a reinstall touches nothing new: tokens by sealed id, Worker and bucket by creation date", async () => {
    const plan = (await call("uninstall-plan", {})).body.sealed;
    const done = await runAll(plan);
    expect(done.status).toBe(200);
    // Reinstalled within the hour: same names, new resources.
    w.worker = true; w.workerCreated = "2026-12-08T12:30:00Z"; w.bucketCreated = "2026-12-08T12:29:00Z";
    w.r2.set("ownsend", ["bodies/new.json"]); w.tokens.push({ id: hex(600), name: TOKEN_NAME });
    w.d1.push({ uuid: "11111111-bbbb-cccc-dddd-eeeeeeeeeeee", name: "ownsend" }); w.kv.push({ id: hex(3), title: "ownsend" });
    for (const s of ["token", "worker", "r2"]) {
      const r = await step(s, done.sealed!);
      if (s === "token") expect(r.status).toBe(200); else expect(r.body.error?.code).toBe("replaced");
    }
    expect(w.tokens.some((t) => t.id === hex(600))).toBe(true);
    expect(w.worker).toBe(true);
    expect(w.r2.get("ownsend")).toEqual(["bodies/new.json"]);
  });

  it("a replacement Worker keeps its queue consumers: identity is checked before anything is detached", async () => {
    const done = await runAll((await call("uninstall-plan", {})).body.sealed);
    w.worker = true; w.workerCreated = "2026-12-08T12:30:00Z";
    w.queues.push({ queue_id: hex(200), queue_name: "ownsend-jobs", consumers: [{ consumer_id: "new", script: "ownsend" }] });
    const st = await call("uninstall-plan", {}); // the old run's state, replayed at the worker step
    const r = await step("worker", done.sealed!);
    expect(r.body.error.code).toBe("replaced");
    expect(w.queues.find((q) => q.queue_id === hex(200))!.consumers).toHaveLength(1);
    expect(st.status).toBe(200);
  });

  it("a plan whose Worker identity cannot be pinned is refused, and a rebinding after the plan stops the run", async () => {
    w.workerCreated = undefined as unknown as string;
    expect((await call("uninstall-plan", {})).body.problems.map((p: any) => p.code)).toContain("unpinned");
    w.workerCreated = "2026-12-08T11:40:00Z";
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.d1.push({ uuid: "22222222-bbbb-cccc-dddd-eeeeeeeeeeee", name: "ownsend-b" });
    w.rebindDb = "22222222-bbbb-cccc-dddd-eeeeeeeeeeee"; // the Worker now points at another database, with a live domain
    w.domains = []; // database A is empty; B is not, but the guard must not trust A any more
    const r = await step("check", sealed);
    expect(r.body.error.code).toBe("changed");
    expect(w.deletes).toEqual([]);
  });

  it("a bound bucket missing at plan time is left out, and one created later under its name is never touched", async () => {
    const saved = w.r2.get("ownsend")!; w.r2.delete("ownsend");
    const plan = (await call("uninstall-plan", {})).body;
    expect(plan.items.join("\n")).not.toMatch(/R2 bucket/);
    w.r2.set("ownsend", saved); // created after the plan
    expect((await runAll(plan.sealed)).status).toBe(200);
    expect(w.r2.get("ownsend")).toHaveLength(saved.length);
  });

  it("reads Ownsend's own bindings by name: no DB binding refuses, and an extra database bound first is not mistaken for it", async () => {
    w.extraFirst = true; // OLD_DB (empty) listed before DB
    const plan = (await call("uninstall-plan", {})).body;
    expect(plan.items.join("\n")).toMatch(/D1 database ownsend:/);
    expect(plan.items.join("\n")).not.toMatch(/other-app/);
    w.extraFirst = false; w.noDb = true;
    expect((await call("uninstall-plan", {})).body.problems.map((p: any) => p.code)).toContain("no_database");
  });

  it("a database that went missing before this run deleted it is no proof the domains were removed", async () => {
    const { sealed } = (await call("uninstall-plan", {})).body;
    w.d1 = w.d1.filter((d) => d.uuid !== DB); // deleted by hand
    const r = await step("check", sealed);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("database_missing");
    expect(w.deletes).toEqual([]);
  });

  it("guards: a sign-in, the installer's Origin and a known step", async () => {
    expect((await call("uninstall-plan", {}, { grant: false })).status).toBe(401);
    const bad = await handle(new Request(`${ORIGIN}/install/api/uninstall-plan`, { method: "POST", headers: { Origin: "https://evil.example" }, body: "{}" }), env, cf as typeof fetch);
    expect(bad.status).toBe(403);
    const { sealed } = (await call("uninstall-plan", {})).body;
    expect((await step("everything", sealed)).status).toBe(422);
    expect(w.deletes).toEqual([]);
  });

  it("the uninstall asks Cloudflare only for what removal needs, and checks that list", async () => {
    const r = await handle(new Request(`${ORIGIN}/install/login?then=uninstall`), env, cf as typeof fetch);
    const asked = new URL(r.headers.get("Location")!).searchParams.get("scope")!.split(" ");
    expect(asked.sort()).toEqual(["user-details.read", "account-settings.read", "workers-scripts.admin", "workers-routes.write", "d1.write", "workers-kv-storage.write", "workers-r2.write", "queues.write", "account-api-tokens.write", "access-app.write"].sort());
    // The install still asks for its own, larger list.
    const inst = await handle(new Request(`${ORIGIN}/install/login`), env, cf as typeof fetch);
    expect(new URL(inst.headers.get("Location")!).searchParams.get("scope")!.split(" ")).toEqual(SCOPES);
    // A grant of exactly that list plans without a scope problem; one without Workers Admin is refused, naming it.
    const ok = (await call("uninstall-plan", {}, { scope: UNINSTALL_SCOPES.join(" ") })).body;
    expect(ok.problems.map((p: any) => p.code)).not.toContain("scope_declined");
    for (const s of UNINSTALL_SCOPES.filter((x) => x !== "access-app.write")) {
      const short = (await call("uninstall-plan", {}, { scope: UNINSTALL_SCOPES.filter((x) => x !== s).join(" ") })).body;
      const p = short.problems.find((x: any) => x.code === "scope_declined");
      expect(p?.message, s).toContain(s);
      expect(short.worker, s).toBeNull(); // stops before calling Cloudflare further
    }
    // Access stays optional: without it, no scope problem.
    const noAccess = (await call("uninstall-plan", {}, { scope: UNINSTALL_SCOPES.filter((s) => s !== "access-app.write").join(" ") })).body;
    expect(noAccess.problems.map((p: any) => p.code)).not.toContain("scope_declined");
  });

  it("sign-in for the uninstall page comes back to it", async () => {
    const r = await handle(new Request(`${ORIGIN}/install/login?then=uninstall`), env, cf as typeof fetch);
    const pk = r.headers.get("Set-Cookie")!.match(/ci_pkce=([^;]+)/)![1];
    const cb = await handle(new Request(`${ORIGIN}/install/callback?error=access_denied`, { headers: { Cookie: `ci_pkce=${pk}` } }), env, cf as typeof fetch);
    expect(cb.headers.get("Location")).toMatch(/^\/uninstall\/\?error=/);
    const plain = await handle(new Request(`${ORIGIN}/install/login`), env, cf as typeof fetch);
    const pk2 = plain.headers.get("Set-Cookie")!.match(/ci_pkce=([^;]+)/)![1];
    const cb2 = await handle(new Request(`${ORIGIN}/install/callback?error=access_denied`, { headers: { Cookie: `ci_pkce=${pk2}` } }), env, cf as typeof fetch);
    expect(cb2.headers.get("Location")).toMatch(/^\/install\/\?error=/);
  });
});

describe("uninstall of a deploy-button Ownsend", () => {
  const DEP_DB = "dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee";
  const ACCESS = [...SCOPES, "access-app.write"].join(" ");
  beforeEach(() => {
    // Only a deploy-button Ownsend on the account: Worker ownsend-acme, its own D1/KV/R2/queue, an Access app for its host.
    w.worker = false; w.marker = false;
    w.dep = { name: "ownsend-acme", created: "2026-11-01T10:00:00Z", alive: true, db: DEP_DB, tables: 4, version: true };
    w.d1.push({ uuid: DEP_DB, name: "ownsend-acme-db" });
    w.kv.push({ id: hex(3), title: "ownsend-acme-kv" });
    w.r2.set("dep-bucket", ["bodies/a.json", "b/c/d.eml"]);
    w.queues.push({ queue_id: hex(200), queue_name: "dep-jobs", consumers: [{ consumer_id: "d1", script: "ownsend-acme" }] });
    w.apps = [
      { id: "app-ownsend", name: "Ownsend", domain: "ownsend-acme.acme.workers.dev" },
      { id: "app-shared", name: "Shared", domain: "ownsend-acme.acme.workers.dev", self_hosted_domains: ["ownsend-acme.acme.workers.dev", "intranet.example.com"] },
      { id: "app-other", name: "Other", domain: "intranet.example.com" },
    ];
  });

  it("an installer-made Ownsend under a chosen name is the installer's (its marker), with its own token", async () => {
    w.depMarker = true;
    expect(w.tokens.map((x) => x.name)).toContain(TOKEN_NAME); // the ownsend install's token is there too, and must not be taken
    w.tokens.push({ id: hex(700), name: "Ownsend (ownsend-acme, installer)" });
    const plan = (await call("uninstall-plan", { account_id: ACCT }, { scope: ACCESS })).body;
    expect(plan).toMatchObject({ worker: "ownsend-acme", mode: "installer" });
    expect(plan.items).toContain(`Ownsend's API token "Ownsend (ownsend-acme, installer)"`);
    expect(plan.items.join("\n")).not.toContain(TOKEN_NAME); // not the ownsend install's token
    // The token step deletes this install's token only.
    expect((await step("token", (await step("check", plan.sealed)).body.sealed)).status).toBe(200);
    expect(w.tokens.map((x) => x.name)).toEqual(expect.arrayContaining([TOKEN_NAME]));
    expect(w.tokens.map((x) => x.name)).not.toContain("Ownsend (ownsend-acme, installer)");
    w.tokens.push({ id: hex(700), name: "Ownsend (ownsend-acme, installer)" });
    // With no Ownsend Worker left, any installer token is listed among the leftovers.
    w.dep!.alive = false;
    const none = (await call("uninstall-plan", { account_id: ACCT }, { scope: ACCESS })).body;
    expect(none.leftovers).toEqual(expect.arrayContaining([`API token "Ownsend (ownsend-acme, installer)"`, `API token "${TOKEN_NAME}"`]));
  });

  it("finds it by shape, removes its Cloudflare side and its own Access app only, and leaves tokens and GitHub to the person", async () => {
    const plan = (await call("uninstall-plan", { account_id: ACCT }, { scope: ACCESS })).body;
    expect(plan.problems).toEqual([]);
    expect(plan.worker).toBe("ownsend-acme");
    expect(plan.mode).toBe("deploy");
    const items = plan.items.join("\n");
    expect(items).toMatch(/Access application Ownsend[\s\S]*Worker ownsend-acme[\s\S]*dep-jobs[\s\S]*ownsend-acme-db[\s\S]*ownsend-acme-kv[\s\S]*dep-bucket/);
    expect(items).not.toMatch(/token|Shared|Other|ownsend-events|other-app/);
    expect(plan.manual.join("\n")).toMatch(/Shared[\s\S]*ownsend-acme build token[\s\S]*GitHub/);
    const r = await runAll(plan.sealed);
    expect(r.status).toBe(200);
    expect(w.dep!.alive).toBe(false);
    expect(w.apps.map((x) => x.id)).toEqual(["app-shared", "app-other"]);
    expect(w.d1.map((d) => d.name)).toEqual(["ownsend", "other-app"]);
    expect(w.kv.map((k) => k.title)).toEqual(["ownsend", "unrelated"]);
    expect(w.r2.has("dep-bucket")).toBe(false);
    expect(w.r2.has("ownsend")).toBe(true);
    expect(w.queues.map((q) => q.queue_name)).not.toContain("dep-jobs");
    expect(w.queues.map((q) => q.queue_name)).toContain("ownsend-jobs");
    expect(w.tokens).toHaveLength(2); // account tokens are never touched for a deploy-button install
    expect(w.revoked).toEqual([GRANT]);
  });

  it("a Worker that only looks like Ownsend is refused: no OWNSEND_VERSION, or a database without Ownsend's tables", async () => {
    w.dep!.tables = 2;
    expect((await call("uninstall-plan", { worker: "ownsend-acme" })).body.problems.map((p: any) => p.code)).toEqual(["not_ownsend"]);
    w.dep!.tables = 4; w.dep!.version = false;
    const r = (await call("uninstall-plan", { worker: "ownsend-acme" })).body;
    expect(r.problems.map((p: any) => p.code)).toEqual(["not_ownsend"]);
    expect(r.sealed).toBeNull();
    expect((await call("uninstall-plan", {})).body.problems.map((p: any) => p.code)).toEqual(["no_worker"]); // not offered either
    // The installer's marker in its KV does not make it one.
    w.depMarker = true;
    expect((await call("uninstall-plan", { worker: "ownsend-acme" })).body).toMatchObject({ sealed: null });
  });

  it("asks which one when two Ownsends run, and takes the named one", async () => {
    w.worker = true; w.marker = true;
    const r = (await call("uninstall-plan", {})).body;
    expect(r.candidates.sort()).toEqual(["ownsend", "ownsend-acme"]);
    expect(r.problems.map((p: any) => p.code)).toEqual(["pick_worker"]);
    expect(r.sealed).toBeNull();
    const named = (await call("uninstall-plan", { worker: "ownsend-acme" })).body;
    expect(named.mode).toBe("deploy");
    expect(named.items.join("\n")).not.toMatch(/ownsend-events|Worker ownsend \(/);
    expect((await call("uninstall-plan", { worker: "../ownsend" })).body.problems.map((p: any) => p.code)).toEqual(["bad_worker"]);
  });

  it("an Access app that gains another host after the plan is left and named, and the run finishes", async () => {
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    w.apps[0].self_hosted_domains = ["ownsend-acme.acme.workers.dev", "payroll.example.com"];
    const notes: string[] = [];
    let sealed = plan.sealed;
    for (const st of USTEPS) { let r = await step(st, sealed); while (r.body.retry_in_s) r = await step(st, (sealed = r.body.sealed)); expect(r.status).toBe(200); notes.push(r.body.note); sealed = r.body.sealed; }
    expect(notes.join("\n")).toMatch(/0 Access applications deleted; left[^\n]*Ownsend/);
    expect(w.apps).toHaveLength(3);
    expect(w.d1.some((d) => d.uuid === DEP_DB)).toBe(false);
  });

  it("an Access app that also reaches a private network, or is another kind of app, is never taken for Ownsend's", async () => {
    w.apps = [
      { id: "mixed", name: "Mixed", domain: "ownsend-acme.acme.workers.dev", destinations: [{ type: "public", uri: "ownsend-acme.acme.workers.dev" }, { type: "private", cidr: "10.0.0.0/8" }, { type: "private", hostname: "db.internal" }] },
      { id: "saas", name: "Saas", type: "saas", domain: "ownsend-acme.acme.workers.dev" },
      { id: "plain", name: "Plain", domain: "ownsend-acme.acme.workers.dev", destinations: [{ type: "public", uri: "https://ownsend-acme.acme.workers.dev/app" }] },
    ];
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(plan.items.join("\n")).toMatch(/Access application Plain/);
    expect(plan.items.join("\n")).not.toMatch(/Mixed|Saas/);
    expect(plan.manual.join("\n")).toMatch(/Mixed: it also protects private:10\.0\.0\.0\/8, private:db\.internal/);
    expect((await runAll(plan.sealed)).status).toBe(200);
    expect(w.apps.map((x) => x.id)).toEqual(["mixed", "saas"]);
  });

  it("an app with no host, and an app on another Worker's custom domain, are not Ownsend's", async () => {
    w.domainsTaken = [{ hostname: "shop.example.com", service: "shop" }];
    w.apps = [{ id: "nohost", name: "NoHost", domain: "" }, { id: "shop", name: "Shop", domain: "shop.example.com" }];
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(plan.items.join("\n")).not.toMatch(/NoHost|Shop/);
    await runAll(plan.sealed);
    expect(w.apps).toHaveLength(2);
  });

  it("PUBLIC_HOST alone does not make a host Ownsend's: an app on it is listed, not deleted", async () => {
    w.dep!.publicHost = "intranet.example.com";
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(plan.items.join("\n")).not.toMatch(/Other/);
    expect(plan.manual.join("\n")).toMatch(/Other: it also protects intranet\.example\.com/);
    await runAll(plan.sealed);
    expect(w.apps.map((x) => x.id)).toContain("app-other");
  });

  it("a Worker of the same name redeployed after the Worker step keeps its Access login", async () => {
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    let sealed = plan.sealed;
    for (const st of USTEPS.slice(0, USTEPS.indexOf("access"))) sealed = (await step(st, sealed)).body.sealed;
    w.dep!.alive = true; w.dep!.created = "2026-12-08T14:00:00Z"; w.dep!.db = OTHER_DB; // a fresh Ownsend, same name
    const r = await step("access", sealed);
    expect(r.status).toBe(200);
    expect(r.body.note).toMatch(/0 Access applications deleted; left, because a Worker named ownsend-acme runs again/);
    expect(w.apps.map((x) => x.id)).toContain("app-ownsend");
  });

  it("an Access app whose custom domain now serves another Worker is left", async () => {
    w.customDomain = "mail-admin.example.org";
    w.apps = [{ id: "app-custom", name: "Ownsend admin", domain: "mail-admin.example.org" }];
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(plan.items.join("\n")).toMatch(/Ownsend admin/);
    let sealed = plan.sealed;
    for (const st of USTEPS.slice(0, USTEPS.indexOf("access"))) sealed = (await step(st, sealed)).body.sealed;
    w.domainsTaken = [{ hostname: "mail-admin.example.org", service: "new-thing" }];
    expect((await step("access", sealed)).body.note).toMatch(/left/);
    expect(w.apps).toHaveLength(1);
  });

  it("detaches the Worker's custom domains before deleting it, and says so", async () => {
    w.customDomain = "mail-admin.example.org";
    w.domainsTaken = [{ hostname: "shop.example.org", service: "new-thing" }];
    let sealed = (await call("uninstall-plan", {})).body.sealed;
    let note = "";
    for (const st of USTEPS.slice(0, USTEPS.indexOf("worker") + 1)) { const r = (await step(st, sealed)).body; sealed = r.sealed ?? sealed; note = r.note; }
    expect(w.detached).toEqual(["mail-admin.example.org"]); // another Worker's domain is not touched
    expect(note).toMatch(/Worker deleted \(schedules with it, and mail-admin\.example\.org\)/);
  });

  it("refuses when another Worker binds the same database, KV, bucket or queue", async () => {
    w.worker = true; w.marker = true; w.dep!.db = DB; // ownsend-acme binds the installer Ownsend's database
    const r = (await call("uninstall-plan", { worker: "ownsend" })).body;
    expect(r.problems.map((p: any) => p.code)).toContain("shared");
    expect(r.problems.find((p: any) => p.code === "shared").message).toMatch(/ownsend-acme also uses this Ownsend's database/);
    expect(r.sealed).toBeNull();
  });

  it("a dead-letter queue its consumers point at but nothing reads is listed for the person, never deleted", async () => {
    w.queues = w.queues.map((q) => (q.queue_name === "dep-jobs" ? { ...q, consumers: q.consumers.map((c) => ({ ...c, dead_letter_queue: "ownsend-jobs-dlq-stray" })) } : q));
    w.queues.push({ queue_id: hex(201), queue_name: "ownsend-jobs-dlq-stray", consumers: [] }, { queue_id: hex(202), queue_name: "unrelated-dlq", consumers: [] });
    const plan = (await call("uninstall-plan", {})).body;
    expect(plan.items.join("\n")).not.toMatch(/ownsend-jobs-dlq-stray|unrelated-dlq/);
    expect(plan.manual.join("\n")).toMatch(/The queue ownsend-jobs-dlq-stray: Ownsend's consumers sent failed messages there/);
    expect(plan.manual.join("\n")).not.toMatch(/unrelated-dlq/);
    expect((await runAll(plan.sealed)).status).toBe(200);
    expect(w.queues.map((q) => q.queue_name)).toEqual(expect.arrayContaining(["unrelated-dlq", "ownsend-jobs-dlq-stray"]));
  });

  it("a Worker that binds the bucket after the plan stops the run before the bucket is emptied", async () => {
    w.worker = true; w.marker = true;
    const plan = (await call("uninstall-plan", { worker: "ownsend" })).body;
    expect(plan.problems).toEqual([]);
    let sealed = plan.sealed;
    for (const st of USTEPS.slice(0, USTEPS.indexOf("r2"))) { const r = await step(st, sealed); expect(r.status).toBe(200); sealed = r.body.sealed; }
    w.dep!.bucketName = "ownsend"; // ownsend-acme now binds the installer Ownsend's bucket
    const r = await step("r2", sealed);
    expect(r.body.error.code).toBe("shared");
    expect(w.r2.get("ownsend")).toHaveLength(451);
  });

  it("when Access apps cannot be listed, the person is told to check them; without Zero Trust at all, nothing is said", async () => {
    w.accessOff = true;
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(plan.manual.join("\n")).toMatch(/Cloudflare would not list them/);
    w.accessOff = "off";
    expect((await call("uninstall-plan", {}, { scope: ACCESS })).body.manual.join("\n")).not.toMatch(/Access application/);
  });

  it("without the Access permission, or without Zero Trust, the Access app is listed for the person instead", async () => {
    const plan = (await call("uninstall-plan", {})).body; // SCOPES only
    expect(plan.items.join("\n")).not.toMatch(/Access application/);
    expect(plan.manual.join("\n")).toMatch(/Access application for ownsend-acme\.acme\.workers\.dev/);
    w.accessOff = true;
    const off = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(off.problems).toEqual([]);
    expect(off.items.join("\n")).not.toMatch(/Access application/);
    w.accessOff = false;
    await runAll(plan.sealed);
    expect(w.apps).toHaveLength(3);
  });

  it("an Access app on the Worker's custom domain is found; the Worker goes before it", async () => {
    w.customDomain = "mail-admin.example.org";
    w.apps.push({ id: "app-custom", name: "Ownsend admin", domain: "mail-admin.example.org" });
    const plan = (await call("uninstall-plan", {}, { scope: ACCESS })).body;
    expect(plan.items.join("\n")).toMatch(/Ownsend admin \(mail-admin\.example\.org\)/);
    w.failNext.set("DELETE A/workers/scripts/ownsend-acme", 500);
    const r = await runAll(plan.sealed);
    expect(r.failedAt).toBe("worker");
    expect(w.apps.map((x) => x.id)).toContain("app-custom"); // still protected while the Worker lives
    expect((await runAll(r.sealed, USTEPS.indexOf("worker"))).status).toBe(200);
    expect(w.apps.map((x) => x.id)).toEqual(["app-shared", "app-other"]);
  });

  it("domains still managed and a replaced Worker block a deploy-button run the same way", async () => {
    w.domains = ["mail.example.com"];
    expect((await call("uninstall-plan", {})).body.problems.map((p: any) => p.code)).toEqual(["domains_left"]);
    w.domains = [];
    const plan = (await call("uninstall-plan", {})).body;
    w.dep!.created = "2026-12-08T13:00:00Z";
    const r = await runAll(plan.sealed);
    expect(r.failedAt).toBe("check");
    expect(r.body.error.code).toBe("replaced");
    expect(w.dep!.alive).toBe(true);
  });
});
