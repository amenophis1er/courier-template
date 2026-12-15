import { api, pages, CfError, type Api } from "./cf";
import { StepError, DEFAULT_WORKER, type Deps, type Grant } from "./install";
import { seal, unseal } from "./session";

/**
 * Uninstall: removes a Ownsend with a fresh Cloudflare sign-in. Ownsend's own token cannot do it (it
 * reaches email, DNS and a few reads, never its own Worker or storage), and should not be able to.
 *
 * Two kinds of install:
 *  - installer: proven by the installer's marker (bootstrap:v1) in its KV, under any name.
 *  - deploy: a deploy-button install under any Worker name, proven by its shape: Ownsend's COURIER_VERSION variable, its
 *    database bound as DB holding Ownsend's tables, its KV bound as KV. The person also types the Worker's name.
 *
 * Safety, server-side, never on the browser's word:
 *  - Inventory: what to delete is found from that Worker's bindings and sealed with the run's progress (AES-GCM under
 *    INSTALLER_KEY, bound to the account, one hour). Steps act only on it, in order, never skipped.
 *  - Pinned: the Worker by created_on, the bucket by creation_date, tokens and Access applications by id. Unpinnable → refuse.
 *  - Guards on every deleting step until the database is gone: no live sending domain (Ownsend alone knows which DNS
 *    records and routing it created; unreadable or missing = refuse), no other Worker consuming the queues, and the
 *    Worker still the pinned one bound to the same DB and KV.
 *  - Nothing is deleted on a name match alone: with the Worker gone, leftovers are listed for the dashboard.
 */

export type Mode = "installer" | "deploy";
/** What the plan proved is this Ownsend's, pinned so a later install with the same names never matches. */
export interface Inventory {
  account_id: string; mode: Mode; worker: string; worker_created: string | null; db_id: string | null; kv_id: string;
  bucket: string | null; bucket_created: string | null; queues: string[]; queue_names?: string[]; token_ids: string[]; access_apps: string[]; hosts: string[]; host: string | null;
}
/** The sealed run state: the inventory and the next step the run may take. */
export interface RunState { inv: Inventory; next: number }
export interface UPlan {
  email: string; accounts: { id: string; name: string }[]; account: { id: string; name: string } | null;
  worker: string | null; mode: Mode | null; candidates: string[];
  host: string | null; items: string[]; keeps: string[]; manual: string[]; leftovers: string[];
  problems: { code: string; message: string; link?: string; blocking: boolean }[]; sealed: string | null;
}

const INSTALLER_WORKER = "courier";
// Kept from before the rename: the installer names its token after the Worker this way, so it must not change.
export const tokenName = (worker: string) => `Courier (${worker}, installer)`;
export const TOKEN_NAME = tokenName(INSTALLER_WORKER);
const ANY_TOKEN = /^Courier \([a-z0-9][a-z0-9_-]*, installer\)$/;
export const MARKER = "bootstrap:v1";
/** What removal calls, and nothing more, by the permissions Cloudflare's API lists per endpoint:
 *  /user and /accounts; Workers Admin for the Worker's settings and deletion, its workers.dev subdomain and custom domains
 *  (Workers Editor cannot delete a Worker); Workers Routes Write as well to detach a custom domain (Workers docs,
 *  "Routes and Custom Domains", though the API spec lists only Workers Admin); D1, KV, R2 and Queues writes for the
 *  storage (Workers roles do not cover them); Account API Tokens Write for the installer's token. No DNS, zone settings,
 *  email or analytics: domains are removed from Ownsend itself first. */
export const UNINSTALL_REQUIRED = ["user-details.read", "account-settings.read", "workers-scripts.admin", "workers-routes.write", "d1.write", "workers-kv-storage.write", "workers-r2.write", "queues.write", "account-api-tokens.write"];
/** Optional: removes an Access application in front of this Ownsend. Without it the plan lists the application to delete by hand. */
export const ACCESS_SCOPE = "access-app.write";
export const UNINSTALL_SCOPES = [...UNINSTALL_REQUIRED, ACCESS_SCOPE];
const TEMPLATE = { d1: "courier", kv: "courier", r2: "courier", queues: ["courier-events", "courier-jobs", "courier-events-dlq", "courier-jobs-dlq"] };
const COURIER_TABLES = ["settings", "domains", "apps", "attempts"];
const SEAL_TTL_S = 3600;
const MAX_SCAN = 25;
const MAX_SHARED_SCAN = 200;
const purpose = (acct: string) => `uninstall:${acct}`;
const is404 = (e: unknown) => e instanceof CfError && e.status === 404;
const DB_BINDING = "DB", KV_BINDING = "KV", R2_BINDING = "R2";
export const validWorker = (w: unknown): w is string => typeof w === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(w);

interface Binding { type: string; name: string; id?: string; database_id?: string; namespace_id?: string; bucket_name?: string; queue_name?: string; text?: string }
interface QueueRow { queue_id: string; queue_name: string; consumers?: { consumer_id?: string; script?: string; script_name?: string; dead_letter_queue?: string; settings?: { dead_letter_queue?: string } }[] }
interface AccessApp { id: string; name?: string; type?: string; domain?: string; self_hosted_domains?: string[]; destinations?: ({ type?: string; uri?: string; hostname?: string; cidr?: string } | string)[] }

async function workerBindings(a: Api, A: string, worker: string): Promise<Binding[] | null> {
  try { return (await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${worker}/settings`))?.bindings ?? []; }
  catch (e) { if (is404(e)) return null; throw e; }
}
const dbOf = (b: Binding[]) => { const x = b.find((y) => y.type === "d1" && y.name === DB_BINDING); return x?.id ?? x?.database_id ?? null; };
const kvOf = (b: Binding[]) => b.find((y) => y.type === "kv_namespace" && y.name === KV_BINDING)?.namespace_id ?? null;
const varOf = (b: Binding[], name: string) => b.find((y) => (y.type === "plain_text" || y.type === "json") && y.name === name)?.text ?? null;

async function hasMarker(d: Deps, token: string, A: string, kvId: string): Promise<boolean> {
  // KV values are raw bodies, not the JSON envelope: read directly.
  const r = await d.fetch(`https://api.cloudflare.com/client/v4${A}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(MARKER)}`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "courier-installer/1 (+https://install.ownsend.dev/install/)" } });
  if (r.status === 404) return false;
  if (!r.ok) throw new CfError(r.status, null, `Could not read the installer's marker (HTTP ${r.status})`, `${A}/storage/kv`);
  return true;
}

async function hasCourierTables(a: Api, A: string, dbId: string): Promise<boolean> {
  const r = await a.call<{ results: { n: number }[] }[]>("POST", `${A}/d1/database/${dbId}/query`, { sql: `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${COURIER_TABLES.map((t) => `'${t}'`).join(", ")})` });
  return (r?.[0]?.results?.[0]?.n ?? 0) === COURIER_TABLES.length;
}

/** Every host an Access application protects, lower-cased, without paths. What cannot be read as a public host (a
 *  private network destination, another kind of application) comes back as a "?"-entry that is never Ownsend's, so the
 *  application is never taken for Ownsend's alone. */
function appHosts(app: AccessApp): string[] {
  const raw: string[] = [app.domain ?? "", ...(app.self_hosted_domains ?? [])];
  if (app.type && app.type !== "self_hosted") raw.push(`?type:${app.type}`);
  for (const x of app.destinations ?? []) {
    if (typeof x === "string") raw.push(x);
    else if (x && (x.type === undefined || x.type === "public") && x.uri) raw.push(x.uri);
    else raw.push(`?${x?.type ?? "unknown"}:${x?.hostname ?? x?.cidr ?? ""}`);
  }
  return [...new Set(raw.filter(Boolean).map((x) => (x.startsWith("?") ? x : x.replace(/^https?:\/\//, "").split("/")[0].toLowerCase())))];
}
const foreign = (h: string[], hosts: string[]) => h.filter((x) => !hosts.includes(x)).map((x) => (x.startsWith("?") ? x.slice(1) : x));

/** The guards every deleting step runs: refuses with a StepError. */
async function guard(a: Api, A: string, inv: Inventory, dbDone = false, workerDone = false) {
  if (!workerDone) {
    const now = (await pages<{ id: string; created_on?: string }>(a, `${A}/workers/scripts`, 20)).find((x) => x.id === inv.worker);
    if (now) {
      if (now.created_on !== inv.worker_created) throw new StepError("replaced", `The Worker ${inv.worker} on the account is not the one this plan found (it was created since). Nothing is removed; check the account again.`);
      const b = (await workerBindings(a, A, inv.worker)) ?? [];
      if (dbOf(b) !== inv.db_id || kvOf(b) !== inv.kv_id) throw new StepError("changed", `The Worker ${inv.worker} is now bound to another database or KV than when the plan was made. Nothing is removed; check the account again.`);
    }
  }
  if (inv.db_id) {
    let left: string[] = [];
    try {
      const r = await a.call<{ results: { name: string }[] }[]>("POST", `${A}/d1/database/${inv.db_id}/query`, { sql: "SELECT name FROM domains WHERE removed_at IS NULL ORDER BY name" });
      left = (r?.[0]?.results ?? []).map((x) => x.name);
    } catch (e) {
      if (!is404(e)) throw new StepError("domains_unreadable", `Could not read Ownsend's domains (${e instanceof Error ? e.message : String(e)}), so nothing is removed.`);
      if (!dbDone) throw new StepError("database_missing", "Ownsend's database is gone, so there is no proof its sending domains were removed. Nothing is removed here: delete what is left in the dashboard after checking the domains' DNS and Email Routing.");
    }
    if (left.length) throw new StepError("domains_left", `Ownsend still manages ${left.join(", ")}. Start in Ownsend: Settings › System › Uninstall archives the apps and removes the domains, so Ownsend deletes exactly the DNS records and routing it created, then brings you back here.`, inv.host ? `https://${inv.host}/app/settings/system#uninstall` : undefined);
  }
  const qs = await pages<QueueRow>(a, `${A}/queues`);
  const others = [...new Set(qs.filter((q) => inv.queues.includes(q.queue_id)).flatMap((q) => (q.consumers ?? []).map((c) => c.script ?? c.script_name)).filter((s): s is string => !!s && s !== inv.worker))];
  if (others.length) throw new StepError("other_courier", `The queues are also used by the Worker ${others.join(", ")}, another Ownsend. Nothing is removed.`);
}

/** Other Workers binding what the inventory deletes: its database, KV, bucket, or a queue it produces to. Re-run before
 *  each step that deletes storage, so a binding added after the plan stops the run. */
async function sharedUse(a: Api, A: string, inv: Pick<Inventory, "worker" | "db_id" | "kv_id" | "bucket" | "queue_names">): Promise<string[]> {
  const others = (await pages<{ id: string }>(a, `${A}/workers/scripts`, 20)).filter((x) => x.id !== inv.worker);
  if (others.length > MAX_SHARED_SCAN) throw new StepError("shared_unchecked", `There are ${others.length} other Workers on the account, too many to check that none uses this Ownsend's database, KV, bucket or queues. Nothing is removed; delete it by hand.`);
  const qn = new Set(inv.queue_names ?? []); const out: string[] = [];
  for (const o of others) {
    const uses = ((await workerBindings(a, A, o.id)) ?? []).filter((b) => (b.type === "d1" && !!inv.db_id && (b.id ?? b.database_id) === inv.db_id) || (b.type === "kv_namespace" && b.namespace_id === inv.kv_id) || (b.type === "r2_bucket" && !!inv.bucket && b.bucket_name === inv.bucket) || (b.type === "queue" && !!b.queue_name && qn.has(b.queue_name)));
    if (uses.length) out.push(`The Worker ${o.id} also uses this Ownsend's ${[...new Set(uses.map((b) => (b.type === "d1" ? "database" : b.type === "kv_namespace" ? "KV" : b.type === "r2_bucket" ? "bucket" : `queue ${b.queue_name}`)))].join(", ")}. Nothing is removed.`);
  }
  return out;
}

/** Workers on the account that look like a Ownsend (they carry COURIER_VERSION), for the page to offer. */
async function courierWorkers(a: Api, A: string): Promise<string[]> {
  const scripts = (await pages<{ id: string }>(a, `${A}/workers/scripts`, 20)).map((s) => s.id);
  // The installer's names first, then names that look like one, then the rest.
  const looks = (s: string) => /courier|ownsend/i.test(s);
  const preferred = [...new Set([INSTALLER_WORKER, DEFAULT_WORKER, ...scripts.filter(looks), ...scripts.filter((s) => !looks(s))])].filter((s) => scripts.includes(s));
  const out: string[] = [];
  for (const s of preferred.slice(0, MAX_SCAN)) {
    const b = await workerBindings(a, A, s).catch(() => null);
    // The installer's own Worker is always offered (its marker proves it later); any other needs Ownsend's variable and a DB.
    if (b && (s === INSTALLER_WORKER || (varOf(b, "COURIER_VERSION") !== null && dbOf(b)))) out.push(s);
  }
  return out;
}

export async function uninstallPlan(d: Deps, g: Grant, accountId?: string, workerArg?: string): Promise<UPlan> {
  const a = api(d.fetch, g.access_token);
  const user = await a.call<{ email?: string }>("GET", "/user");
  const accounts = (await pages<{ id: string; name: string }>(a, "/accounts")).map((x) => ({ id: x.id, name: x.name }));
  const account = accounts.find((x) => x.id === accountId) ?? (accounts.length === 1 ? accounts[0] : null);
  const out: UPlan = { email: (user?.email ?? "").toLowerCase(), accounts, account, worker: null, mode: null, candidates: [], host: null, items: [], keeps: [], manual: [], leftovers: [], problems: [], sealed: null };
  if (!account) return out;
  const A = `/accounts/${account.id}`;
  const problem = (code: string, message: string, blocking = true, link?: string) => out.problems.push({ code, message, blocking, ...(link ? { link } : {}) });
  const have = g.scope !== undefined ? new Set(g.scope.split(/\s+/)) : null;
  if (have) {
    const missing = UNINSTALL_REQUIRED.filter((s) => !have.has(s));
    // Stop here: Cloudflare answers the calls below with a 403 for a missing scope, which would hide this message.
    if (missing.length) { problem("scope_declined", `The sign-in did not grant ${missing.join(", ")}. Keep every permission on, including "Account API Tokens Write" under Sensitive scopes, then sign in again.`); return out; }
  }
  let sub: string | null = null;
  try { sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`))?.subdomain ?? null; } catch (e) { if (!is404(e)) throw e; }
  const dash = `https://dash.cloudflare.com/${account.id}`;

  // Which Worker: the one named (Ownsend's Settings link names it), else the only Ownsend-shaped one, else ask.
  out.candidates = await courierWorkers(a, A);
  const worker = workerArg !== undefined ? (validWorker(workerArg) ? workerArg : null) : out.candidates.length === 1 ? out.candidates[0] : null;
  if (workerArg !== undefined && !worker) { problem("bad_worker", "That is not a Worker name."); return out; }
  if (!worker) {
    if (out.candidates.length > 1) problem("pick_worker", "More than one Ownsend runs on this account. Choose the one to remove.");
    else {
      // No Ownsend Worker: nothing is provably Ownsend's. What the installer's names match is listed for the dashboard.
      const [dbs, nss, qs] = await Promise.all([pages<{ uuid: string; name: string }>(a, `${A}/d1/database`), pages<{ id: string; title: string }>(a, `${A}/storage/kv/namespaces`), pages<QueueRow>(a, `${A}/queues`)]);
      if (dbs.some((x) => x.name === TEMPLATE.d1)) out.leftovers.push(`D1 database ${TEMPLATE.d1}`);
      if (nss.some((x) => x.title === TEMPLATE.kv)) out.leftovers.push(`KV namespace ${TEMPLATE.kv}`);
      try { await a.call("GET", `${A}/r2/buckets/${TEMPLATE.r2}`); out.leftovers.push(`R2 bucket ${TEMPLATE.r2}`); } catch (e) { if (!(is404(e) || (e instanceof CfError && e.code === 10006))) throw e; }
      for (const q of qs) if (TEMPLATE.queues.includes(q.queue_name)) out.leftovers.push(`Queue ${q.queue_name}`);
      for (const t of (await pages<{ name: string }>(a, `${A}/tokens`)).filter((t) => ANY_TOKEN.test(t.name))) out.leftovers.push(`API token "${t.name}"`);
      problem("no_worker", out.leftovers.length
        ? `No Ownsend Worker on ${account.name}, so nothing here can be proven to be Ownsend's and nothing is deleted. If these are what an interrupted uninstall left, delete them in the dashboard:`
        : `No Ownsend was found on ${account.name}.`, true, out.leftovers.length ? dash : undefined);
    }
    return out;
  }
  out.worker = worker;
  const bindings = await workerBindings(a, A, worker);
  if (!bindings) { problem("no_worker", `There is no Worker named ${worker} on ${account.name}.`); return out; }
  const host = sub ? `${worker}.${sub}.workers.dev` : null;
  const publicHost = (varOf(bindings, "PUBLIC_HOST") ?? "").trim().toLowerCase() || null;
  out.host = publicHost ?? host;

  // Provenance.
  const dbId = dbOf(bindings), kvId = kvOf(bindings);
  if (!dbId) { problem("no_database", `The Worker ${worker} has no database bound as ${DB_BINDING}, so it is not a Ownsend this page can check. Nothing is removed.`); return out; }
  if (!kvId) { problem("not_courier", `The Worker ${worker} has no KV bound as ${KV_BINDING}: it is not a Ownsend. Nothing is removed.`); return out; }
  let mode: Mode;
  // The installer's marker in its KV proves it, under any name.
  if (varOf(bindings, "COURIER_VERSION") !== null && (await hasMarker(d, g.access_token, A, kvId))) mode = "installer";
  else {
    let tables = false;
    try { tables = varOf(bindings, "COURIER_VERSION") !== null && (await hasCourierTables(a, A, dbId)); } catch (e) { if (!is404(e)) throw e; }
    if (!tables) { problem("not_courier", `The Worker ${worker} is not a Ownsend (no COURIER_VERSION, or its database lacks Ownsend's tables). Nothing is removed.`); return out; }
    mode = "deploy";
  }
  out.mode = mode;

  const scripts = await pages<{ id: string; created_on?: string }>(a, `${A}/workers/scripts`, 20);
  const workerCreated = scripts.find((x) => x.id === worker)?.created_on ?? null;
  if (!workerCreated) problem("unpinned", `Could not read when the Worker ${worker} was created, which the uninstall needs to tell it from a later install. Nothing is removed; try again.`);
  let bucket = bindings.find((b) => b.type === "r2_bucket" && b.name === R2_BINDING)?.bucket_name ?? null;
  let bucketCreated: string | null = null;
  if (bucket) {
    try { bucketCreated = (await a.call<{ creation_date?: string }>("GET", `${A}/r2/buckets/${encodeURIComponent(bucket)}`))?.creation_date ?? null; if (!bucketCreated) problem("unpinned", `Could not read when the bucket ${bucket} was created. Nothing is removed; try again.`); }
    catch (e) { if (is404(e) || (e instanceof CfError && e.code === 10006)) bucket = null; else throw e; }
  }
  const tokenIds = mode === "installer" ? (await pages<{ id: string; name: string }>(a, `${A}/tokens`)).filter((t) => t.name === tokenName(worker)).map((t) => t.id) : [];
  const qs = await pages<QueueRow>(a, `${A}/queues`);
  const produced = new Set(bindings.filter((b) => b.type === "queue").map((b) => b.queue_name));
  const queues = qs.filter((q) => produced.has(q.queue_name) || (q.consumers ?? []).some((c) => (c.script ?? c.script_name) === worker));
  // A dead-letter queue its consumers point at but nothing consumes (the deploy form leaves those under the template's
  // name): possibly Ownsend's, but a dead-letter queue can be shared or fed over HTTP, which nothing here can see. Listed
  // for the person, never deleted.
  const dlqNames = new Set(queues.flatMap((q) => (q.consumers ?? []).filter((c) => (c.script ?? c.script_name) === worker).map((c) => c.dead_letter_queue ?? c.settings?.dead_letter_queue)).filter((x): x is string => !!x));
  for (const q of qs) if (dlqNames.has(q.queue_name) && !queues.includes(q)) out.manual.push(`The queue ${q.queue_name}: Ownsend's consumers sent failed messages there, but nothing reads it. Delete it (Queues) unless something else uses it.`);

  // Access applications that protect only this Ownsend's hosts. Optional: without the scope, or without Zero Trust, they
  // are listed for the dashboard instead.
  // Its custom domains too (Workers › Domains): an Access application usually sits on one of those.
  let custom: string[] = [];
  try { custom = (await pages<{ hostname?: string; service?: string }>(a, `${A}/workers/domains?service=${encodeURIComponent(worker)}`)).filter((x) => x.service === worker && x.hostname).map((x) => x.hostname!.toLowerCase()); }
  catch (e) { if (!(e instanceof CfError)) throw e; }
  // PUBLIC_HOST is only a variable: it counts as Ownsend's only when it is one of the Worker's custom domains.
  const hosts = [...new Set([host, ...custom].filter((x): x is string => !!x))];
  const accessApps: AccessApp[] = [];
  if (!have || have.has(ACCESS_SCOPE)) {
    try {
      for (const app of await pages<AccessApp>(a, `${A}/access/apps`)) {
        const h = appHosts(app);
        if (h.length && h.every((x) => hosts.includes(x))) accessApps.push(app);
        else if (h.some((x) => hosts.includes(x)) || (publicHost && h.includes(publicHost))) out.manual.push(`The Access application ${app.name ?? app.id}: it also protects ${foreign(h, hosts).join(", ")}, so it is left for you to edit.`);
      }
    } catch (e) {
      if (!(e instanceof CfError)) throw e;
      // Zero Trust never enabled: there is no Access application to remove or to mention.
      if (!/access\.api\.error\.not_enabled/.test(e.message)) out.manual.push(`Any Access application for ${hosts.join(" or ")} (Zero Trust › Access › Applications): Cloudflare would not list them (${e.message}).`);
    }
  } else out.manual.push(`Any Access application for ${hosts.join(" or ")} (Zero Trust › Access › Applications): the sign-in did not include Access.`);

  // Nothing it deletes may be used by another Worker: its database, KV or bucket bound there, or its queues produced to.
  try { for (const m of await sharedUse(a, A, { worker, db_id: dbId, kv_id: kvId, bucket, queue_names: queues.map((q) => q.queue_name) })) problem("shared", m); }
  catch (e) { if (e instanceof StepError) problem(e.code, e.message); else throw e; }

  const inv: Inventory = { account_id: account.id, mode, worker, worker_created: workerCreated, db_id: dbId, kv_id: kvId, bucket, bucket_created: bucketCreated, queues: queues.map((q) => q.queue_id), queue_names: queues.map((q) => q.queue_name), token_ids: tokenIds, access_apps: accessApps.map((x) => x.id), hosts, host: out.host };
  try { await guard(a, A, inv); } catch (e) { if (e instanceof StepError) problem(e.code, e.message, true, e.link); else throw e; }

  const dbs = await pages<{ uuid: string; name: string }>(a, `${A}/d1/database`);
  const nss = await pages<{ id: string; title: string }>(a, `${A}/storage/kv/namespaces`);
  if (tokenIds.length) out.items.push(`Ownsend's API token "${tokenName(worker)}"`);
  for (const app of accessApps) out.items.push(`The Access application ${app.name ?? app.id} (${appHosts(app).join(", ")})`);
  out.items.push(`The Worker ${worker}${host ? ` (${host})` : ""}, its schedules and queue consumers`);
  for (const q of queues) out.items.push(`Queue ${q.queue_name}`);
  out.items.push(`D1 database ${dbs.find((x) => x.uuid === dbId)?.name ?? dbId}: the log, apps, keys and settings`);
  out.items.push(`KV namespace ${nss.find((x) => x.id === kvId)?.title ?? kvId}`);
  if (bucket) out.items.push(`R2 bucket ${bucket}, emptied first: stored message bodies and attachments`);
  if (mode === "deploy") {
    out.manual.push(
      `The personal API token you made for Ownsend, named "Ownsend (${out.host ?? host ?? worker})" or, before the rename, "Courier (${out.host ?? host ?? worker})" (My Profile › API Tokens): personal tokens cannot be deleted with this sign-in.`,
      `If you made it with the deploy button: the token "${worker} build token" (same page), and your GitHub copy of the Ownsend template (usually github.com/<you>/${worker}: Settings › Danger Zone › Delete this repository; nothing deploys it once the Worker is gone). From a clone, your local copy is all that is left.`,
    );
  }
  out.keeps.push("Suppressions and verified destination addresses: they belong to the account and are harmless.", "The workers.dev subdomain, R2 and the Workers plan: account settings other things may use.");
  if (!out.problems.some((p) => p.blocking)) out.sealed = await sealState(d.key, { inv, next: 0 });
  return out;
}

// Access after the Worker: a run stopped in between never leaves a live Ownsend without its Access login.
export const USTEPS = ["check", "token", "worker", "access", "queues", "database", "kv", "r2", "finish"] as const;
export type UStep = (typeof USTEPS)[number];
export interface UResult { note: string; retry_in_s?: number; sealed?: string }
const R2_BATCH = 200;
/** R2 object keys keep their slashes in the path; each segment is encoded. */
export const objectPath = (key: string) => key.split("/").map(encodeURIComponent).join("/");

const sealState = (secret: string, st: RunState) => seal(secret, purpose(st.inv.account_id), st, SEAL_TTL_S);
export async function openState(secret: string, accountId: unknown, sealed: unknown): Promise<RunState | null> {
  if (typeof accountId !== "string" || !/^[0-9a-f]{32}$/.test(accountId) || typeof sealed !== "string") return null;
  const st = await unseal<RunState>(secret, purpose(accountId), sealed);
  return st && st.inv?.account_id === accountId && Number.isInteger(st.next) && validWorker(st.inv.worker) ? st : null;
}

/** One step of a sealed run: refuses a step ahead of the run, runs it, and returns the run state advanced past it. */
export async function advance(d: Deps, g: Grant, step: UStep, st: RunState): Promise<UResult> {
  const idx = USTEPS.indexOf(step);
  if (idx > st.next) throw new StepError("out_of_order", `"${step}" comes after "${USTEPS[st.next]}", which has not run yet.`);
  const r = await runUninstall(d, g, step, st.inv, st.next > USTEPS.indexOf("database"), st.next > USTEPS.indexOf("worker"));
  const next = r.retry_in_s ? st.next : Math.max(st.next, idx + 1);
  return { ...r, sealed: await sealState(d.key, { inv: st.inv, next }) };
}

async function runUninstall(d: Deps, g: Grant, step: UStep, inv: Inventory, dbDone: boolean, workerDone: boolean): Promise<UResult> {
  const a = api(d.fetch, g.access_token);
  const A = `/accounts/${inv.account_id}`;
  const W = inv.worker;
  const gone = async (f: () => Promise<unknown>) => { try { await f(); return true; } catch (e) { if (is404(e)) return false; throw e; } };
  if (step !== "kv" && step !== "r2" && step !== "finish") await guard(a, A, inv, dbDone, workerDone);
  if (step === "queues" || step === "database" || step === "kv" || step === "r2") { const m = await sharedUse(a, A, inv); if (m.length) throw new StepError("shared", m[0]); }
  switch (step) {
    case "check":
      return { note: "Checked: no sending domain left" };
    case "token": {
      if (inv.mode !== "installer") return { note: "Ownsend's token is a personal token: delete it by hand (listed below)" };
      const mine = (await pages<{ id: string; name: string }>(a, `${A}/tokens`)).filter((t) => t.name === tokenName(inv.worker) && inv.token_ids.includes(t.id));
      let n = 0;
      for (const t of mine) if (await gone(() => a.call("DELETE", `${A}/tokens/${t.id}`))) n++;
      return { note: n ? "Ownsend's token deleted: Ownsend stops here" : "No token left" };
    }
    case "access": {
      // The pinned applications, only while they still protect nothing but this Ownsend's hosts, and only while nothing
      // serves those hosts again (a Worker of the same name redeployed, or a custom domain moved to another Worker): a
      // live service never loses its login. One that changed is left and named, and the run goes on.
      if (!inv.access_apps.length) return { note: "No Access application" };
      const back = (await pages<{ id: string }>(a, `${A}/workers/scripts`, 20)).some((x) => x.id === W);
      let served: string[] = [];
      if (!back) {
        // A domain still attached to the deleted Worker's name serves nothing; one moved to another Worker does.
        try { served = (await pages<{ hostname?: string; service?: string }>(a, `${A}/workers/domains`)).filter((x) => x.service !== W).map((x) => (x.hostname ?? "").toLowerCase()).filter((x) => inv.hosts.includes(x)); }
        catch (e) { if (!(e instanceof CfError)) throw e; served = inv.hosts; }
      }
      let n = 0; const left: string[] = [];
      for (const id of inv.access_apps) {
        let app: AccessApp | null = null;
        try { app = await a.call<AccessApp>("GET", `${A}/access/apps/${id}`); } catch (e) { if (!is404(e)) throw e; }
        if (!app) continue;
        const h = appHosts(app);
        if (back || !h.length || !h.every((x) => inv.hosts.includes(x)) || h.some((x) => served.includes(x))) { left.push(app.name ?? id); continue; }
        if (await gone(() => a.call("DELETE", `${A}/access/apps/${id}`))) n++;
      }
      const why = back ? `a Worker named ${W} runs again` : "it changed since the plan or its host is served again";
      return { note: `${n} Access ${n === 1 ? "application" : "applications"} deleted${left.length ? `; left, because ${why}: ${left.join(", ")}. Check it in Zero Trust › Access › Applications` : ""}` };
    }
    case "worker": {
      // The pinned Worker only, checked here too (a replayed run skips the guard's check once past this step), and before
      // anything is detached. Then detach it from its queues and delete without force.
      const now = (await pages<{ id: string; created_on?: string }>(a, `${A}/workers/scripts`, 20)).find((x) => x.id === W);
      if (!now) return { note: "Worker already gone" };
      if (now.created_on !== inv.worker_created) throw new StepError("replaced", `The Worker ${W} on the account is not the one this plan found (it was created since). Nothing is removed; check the account again.`);
      for (const id of inv.queues) {
        let q: QueueRow | null = null;
        try { q = await a.call<QueueRow>("GET", `${A}/queues/${id}`); } catch (e) { if (!is404(e)) throw e; }
        for (const c of q?.consumers ?? []) if ((c.script ?? c.script_name) === W && c.consumer_id) await gone(() => a.call("DELETE", `${A}/queues/${id}/consumers/${c.consumer_id}`));
      }
      // Its custom domains are detached first, explicitly (Cloudflare then removes the DNS records it made for them), rather
      // than trusting the Worker's deletion to take them along.
      const doms = (await pages<{ id: string; hostname?: string; service?: string }>(a, `${A}/workers/domains?service=${encodeURIComponent(W)}`)).filter((x) => x.service === W); // a failed read stops the step (retryable), never skips the detach
      for (const dm of doms) await gone(() => a.call("DELETE", `${A}/workers/domains/${dm.id}`));
      try { return { note: (await gone(() => a.call("DELETE", `${A}/workers/scripts/${W}`))) ? `Worker deleted (schedules with it${doms.length ? `, and ${doms.map((x) => x.hostname).join(", ")}` : ""})` : "Worker already gone" }; }
      catch (e) { if (e instanceof CfError) throw new StepError("worker_in_use", `Cloudflare refused to delete the Worker ${W}: ${e.message}. Remove what depends on it, then try again.`); throw e; }
    }
    case "queues": {
      let n = 0;
      for (const id of inv.queues) if (await gone(() => a.call("DELETE", `${A}/queues/${id}`))) n++;
      return { note: `${n} ${n === 1 ? "queue" : "queues"} deleted` };
    }
    case "database":
      if (!inv.db_id) return { note: "No database" };
      return { note: (await gone(() => a.call("DELETE", `${A}/d1/database/${inv.db_id}`))) ? "Database deleted" : "Database already gone" };
    case "kv":
      return { note: (await gone(() => a.call("DELETE", `${A}/storage/kv/namespaces/${inv.kv_id}`))) ? "KV namespace deleted" : "KV namespace already gone" };
    case "r2": {
      if (!inv.bucket) return { note: "No bucket" };
      const B = `${A}/r2/buckets/${encodeURIComponent(inv.bucket)}`;
      let created: string | null = null;
      try { created = (await a.call<{ creation_date?: string }>("GET", B))?.creation_date ?? null; }
      catch (e) { if (is404(e) || (e instanceof CfError && e.code === 10006)) return { note: "Bucket already gone" }; throw e; }
      if (!inv.bucket_created || created !== inv.bucket_created) throw new StepError("replaced", `The bucket ${inv.bucket} is not the one this plan found (it was created since). Nothing is removed; check the account again.`);
      let objects: { key: string }[];
      try { objects = ((await a.call<{ key: string }[]>("GET", `${B}/objects?per_page=${R2_BATCH}`)) ?? []).slice(0, R2_BATCH); }
      catch (e) { if (is404(e) || (e instanceof CfError && e.code === 10006)) return { note: "Bucket already gone" }; throw e; }
      if (objects.length) {
        let n = 0;
        for (const o of objects) if (await gone(() => a.call("DELETE", `${B}/objects/${objectPath(o.key)}`))) n++;
        if (!n) throw new StepError("r2_stuck", `The bucket ${inv.bucket} lists objects that cannot be deleted (first: ${objects[0].key.slice(0, 80)}). Empty it in the dashboard, then try again.`);
        return { note: `Emptying the bucket: ${n} ${n === 1 ? "object" : "objects"} removed`, retry_in_s: 1 };
      }
      return { note: (await gone(() => a.call("DELETE", B))) ? "Bucket emptied and deleted" : "Bucket already gone" };
    }
    case "finish":
      return { note: "Done. The sign-in is revoked" };
  }
}
