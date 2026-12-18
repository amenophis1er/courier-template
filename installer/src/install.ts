import { api, pages, CfError, API, DASH, UA, type Api, type Fetch } from "./cf";
import { seal, unseal, random } from "./session";

/**
 * The OAuth installer's work, one step per request so each stays short and the page shows progress. A step is
 * idempotent: it finds what an earlier (interrupted) run made before it creates anything. The browser carries the
 * context between steps; the two secrets in it (the bootstrap secret and Ownsend's own token) are sealed.
 */

export interface Manifest {
  version: string;
  compatibility_date: string;
  compatibility_flags: string[];
  vars: Record<string, string>;
  crons: string[];
  d1: { binding: string; name: string };
  kv: { binding: string; title: string };
  r2: { binding: string; bucket: string };
  queues: { producers: { binding: string; queue: string }[]; consumers: { queue: string; max_batch_size?: number; max_batch_timeout?: number; max_retries?: number; dead_letter_queue?: string }[] };
  assets: { binding: string; run_worker_first: boolean; files: { path: string; hash: string; size: number; type: string }[] };
  migrations: { name: string; sql: string }[];
}

export interface Deps { fetch: Fetch; asset: (path: string) => Promise<Response>; key: string }
export interface Grant { access_token: string; scope?: string }
export interface Ctx {
  account_id: string; worker: string; email: string;
  db_id?: string; kv_id?: string; queues?: Record<string, string>; assets_jwt?: string;
  secret?: string; ownsend_token?: string; host?: string; enroll?: string; tries?: number;
  /** A hostname on one of the account's zones, chosen on the page; checked at Cloudflare before it is used (hostCheck). */
  custom_host?: string;
  /** "update": the Ownsend on the account was made by this installer and is replaced with this bundle.
   *  "enroll": it was made by this installer but has no owner yet: only a fresh passkey link is made ("Finish with Cloudflare").
   *  "recover": it has an owner who lost their passkeys (or moved address): a link that adds one ("Recover with Cloudflare"). */
  mode?: "update" | "enroll" | "recover";
  /** Recovery: the address the owner came from, where the new passkey is made. Used only if it is one of the Worker's. */
  return_host?: string;
}

/** Ownsend's own token: what its token check (src/setup.ts testPermissions) and its jobs need. The OAuth grant can only
 *  mint groups whose scopes it holds, so the installer's client asks for each of these (see SCOPES). */
export const OWNSEND_GROUPS = ["Email Sending Write", "Email Routing Rules Write", "Email Routing Addresses Write", "Zone Settings Write", "Queues Write", "DNS Write", "Zone Read", "Account Analytics Read", "D1 Read"];

/** The OAuth scopes: building the install, plus one per group of Ownsend's token. */
export const SCOPES = [
  "user-details.read", "account-settings.read", "zone.read", "dns.write", "zone-settings.write",
  "workers-scripts.admin", "workers-scripts.edit", "workers-routes.write", "d1.write", "workers-kv-storage.write", "workers-r2.write", "queues.write",
  "email-sending.write", "email-routing-rule.write", "email-routing-address.write", "account-analytics.read", "account-api-tokens.write",
];

export class StepError extends Error {
  constructor(public code: string, message: string, public link?: string) { super(message); this.name = "StepError"; }
}

const manifestOf = async (d: Deps): Promise<Manifest> => {
  const r = await d.asset("/install/bundle/manifest.json");
  if (!r.ok) throw new StepError("bundle_missing", "The installer has no Ownsend build to install. This is a problem on ownsend.dev, not your account.");
  return r.json();
};

// ---- Preflight ---------------------------------------------------------------------------------------------------------------

export interface Preflight {
  email: string; accounts: { id: string; name: string }[]; account: { id: string; name: string } | null;
  zones: string[]; subdomain: string | null; worker: string; version: string;
  /** The Worker name is the running Ownsend's (an update, finish or recovery keeps it); else the page lets the owner choose it. */
  worker_fixed?: boolean;
  /** Set when the account runs a Ownsend this installer made: the page offers to update it instead. */
  update?: { installed: string | null; host: string | null };
  /** Set when that Ownsend has no owner yet: the page offers a fresh passkey link instead of an update. */
  /** needs_update: the running Ownsend predates this release (no fresh-link endpoint); finishing updates it first. */
  finish?: { host: string | null; needs_update: boolean; installed: string | null };
  /** An owned Ownsend this installer made, protected by passkeys: a passkey can be added for its owner (lost devices). */
  recover?: { needs_update: boolean };
  problems: { code: string; message: string; link?: string; blocking: boolean }[];
}

export async function preflight(d: Deps, g: Grant, accountId?: string): Promise<Preflight> {
  const a = api(d.fetch, g.access_token);
  const m = await manifestOf(d);
  const user = await a.call<{ email?: string; id?: string }>("GET", "/user");
  const accounts = (await pages<{ id: string; name: string }>(a, "/accounts")).map((x) => ({ id: x.id, name: x.name }));
  const account = accounts.find((x) => x.id === accountId) ?? (accounts.length === 1 ? accounts[0] : null);
  const out: Preflight = { email: (user?.email ?? "").toLowerCase(), accounts, account, zones: [], subdomain: null, worker: DEFAULT_WORKER, version: m.version, problems: [] };
  if (!account) {
    if (!accounts.length) out.problems.push({ code: "no_account", message: "The sign-in gave access to no account. Sign in again and pick one account on Cloudflare's screen.", blocking: true });
    return out;
  }
  const A = `/accounts/${account.id}`;
  const problem = (code: string, message: string, blocking = true, link?: string) => out.problems.push({ code, message, blocking, ...(link ? { link } : {}) });
  if (g.scope !== undefined) {
    const have = new Set(g.scope.split(/\s+/));
    const missing = SCOPES.filter((s) => !have.has(s));
    if (missing.length) problem("scope_declined", `The sign-in did not grant ${missing.join(", ")}. On Cloudflare's screen, switch on "Account API Tokens Write" under Sensitive scopes (it starts off), then sign in again.`);
  }
  // The Ownsend already here, under whatever name it was given: the Worker consuming Ownsend's queues, else one
  // interrupted before its consumers were attached.
  const queueNames = new Set(m.queues.consumers.map((c) => c.queue));
  const consumers = [...new Set((await pages<{ queue_name: string; consumers?: { script?: string; script_name?: string }[] }>(a, `${A}/queues`))
    .filter((q) => queueNames.has(q.queue_name)).flatMap((q) => (q.consumers ?? []).map((c) => c.script ?? c.script_name)).filter((s): s is string => !!s))];
  const exists = async (w: string) => { try { await a.call("GET", `${A}/workers/scripts/${w}/settings`); return true; } catch (e) { if (e instanceof CfError && e.status === 404) return false; throw e; } };
  // A consumer whose Worker is gone is stale, not an install; among live ones, the default name first.
  const live: string[] = [];
  for (const c of [...consumers].sort((x, y) => Number(y === DEFAULT_WORKER) - Number(x === DEFAULT_WORKER))) if (await exists(c)) live.push(c);
  let existing: string | null = live[0] ?? null;
  if (!existing) {
    // An install stopped before its consumers were attached: the name its KV recorded, else a Worker under the default
    // name that is bound the way Ownsend is. Any other Worker of that name only takes the name.
    const kv = (await pages<{ id: string; title: string }>(a, `${A}/storage/kv/namespaces`)).find((x) => x.title === m.kv.title);
    const recorded = kv ? await kvValue(d, g.access_token, A, kv.id, NAME_KEY) : null;
    const shaped = async () => {
      const b = await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${DEFAULT_WORKER}/settings`).then((x) => x?.bindings ?? [], (e) => { if (e instanceof CfError && e.status === 404) return [] as Binding[]; throw e; });
      return b.some((y) => (y.type === "d1" && y.name === m.d1.binding) || (y.type === "plain_text" && y.name === "OWNSEND_VERSION") || (y.type === "secret_text" && y.name === "INSTALL_SECRET"));
    };
    existing = recorded && validWorkerName(recorded) && (await exists(recorded)) ? recorded : (await shaped()) ? DEFAULT_WORKER : null;
  }
  if (existing) { out.worker = existing; out.worker_fixed = true; }
  else {
    try { await a.call("GET", `${A}/workers/scripts/${DEFAULT_WORKER}/settings`); problem("name_taken", `A Worker named ${DEFAULT_WORKER} already runs on this account: choose another name below.`, false); }
    catch (e) { if (!(e instanceof CfError && e.status === 404)) throw e; }
  }
  if (existing) try {
    const bindings = (await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${out.worker}/settings`))?.bindings ?? [];
    // An install the installer left unfinished (no owner, no token yet) is completed by a new run, not refused.
    const db = (await pages<{ uuid: string; name: string }>(a, `${A}/d1/database?name=${encodeURIComponent(m.d1.name)}`)).find((x) => x.name === m.d1.name);
    const row = db ? (await a.call<{ results: { owner_sub: string | null; token_fingerprint: string | null; auth_mode?: string | null }[] }[]>("POST", `${A}/d1/database/${db.uuid}/query`, { sql: "SELECT owner_sub, token_fingerprint, auth_mode FROM settings WHERE id = 1" }).catch(() => null))?.[0]?.results?.[0] : undefined;
    // Bound to Ownsend's database too, as the database step will require: otherwise it is not an install to complete.
    const boundDb = bindings.find((y) => y.type === "d1" && y.name === m.d1.binding);
    if (row && db && (boundDb?.id ?? boundDb?.database_id) === db.uuid && !row.owner_sub && !row.token_fingerprint && (await installerWorker(d, g.access_token, A, out.worker, bindings))) out.problems.push({ code: "unfinished", message: `An unfinished install of Ownsend is on this account; installing completes it.`, blocking: false });
    else if (row && !row.owner_sub && (await madeByInstaller(d, g.access_token, A, bindings))) {
      // Made by this installer, set up, but nobody registered a passkey (the link expired, or the address was not
      // reachable in time): finish it with a fresh link rather than an update.
      const installed = varOf(bindings, "OWNSEND_VERSION");
      out.finish = { host: await ownsendHost(a, A, out.worker), needs_update: installed !== m.version, installed };
      out.problems.push({ code: "finish", blocking: false, message: `Ownsend is installed here${out.finish.host ? ` at ${out.finish.host}` : ""}, but nobody has registered a passkey yet. The installer ${out.finish.needs_update ? `first updates it to ${m.version} (your data and secrets are kept), then gets` : "gets"} Ownsend a fresh passkey link.` });
    }
    else if (await madeByInstaller(d, g.access_token, A, bindings)) {
      // A Ownsend this installer made: offered for update. Anything else is updated the way it was installed.
      const installed = varOf(bindings, "OWNSEND_VERSION");
      // The address shown is the one Ownsend is opened on: its custom domain when one is attached, else workers.dev.
      // As the update step does, the database is the one the Worker is bound to (for the passkey's address).
      const bound = bindings.find((y) => y.type === "d1" && y.name === m.d1.binding);
      out.update = { installed, host: await ownsendHost(a, A, out.worker, undefined, bound?.id ?? bound?.database_id) };
      // Passkeys lost, or a new address: the same sign-in adds one for the owner (Access-protected Ownsends use Access).
      if (row?.owner_sub && row.auth_mode !== "access") out.recover = { needs_update: installed !== m.version };
      out.problems.push({ code: "update", blocking: false, message: installed === m.version
        ? `Ownsend ${m.version} is installed here, made by this installer, and is up to date. Updating uploads the same version again.`
        : `Ownsend ${installed ?? "(unknown version)"} is installed here, made by this installer. Updating uploads Ownsend ${m.version} and applies its database changes; your data, passkeys, secrets and Ownsend's token are kept.` });
    }
    else problem("worker_exists", `This account already runs a Worker named ${out.worker}, not made by this installer. One Ownsend per account: update it the way it was installed (the deploy button's GitHub copy, or npm run deploy), remove it first, or use another account.`);
  } catch (e) { if (!(e instanceof CfError && e.status === 404)) throw e; }
  // A second Worker on Ownsend's queues (a deploy-button install beside this one) shares its queues, database and bucket.
  const busy = live.filter((s) => s !== out.worker);
  if (busy.length) problem("other_ownsend", `Another Ownsend runs on this account (Worker ${busy.join(", ")}) and uses the same queues, database and bucket. One Ownsend per account: remove it first, or use another account.`);
  try { out.subdomain = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`))?.subdomain ?? null; }
  catch (e) { if (!(e instanceof CfError && (e.status === 404 || e.code === 10007))) throw e; }
  try { await a.call("GET", `${A}/r2/buckets?per_page=1`); }
  catch (e) { if (e instanceof CfError && (e.code === 10042 || /enable r2|not enabled/i.test(e.message))) problem("r2_disabled", "R2 is not enabled on this account. Enable it once (free within the allowance): R2 Object Storage → Purchase R2 Plan.", true, `https://dash.cloudflare.com/${account.id}/r2/plans`); else throw e; }
  out.zones = (await pages<{ name: string }>(a, `/zones?account.id=${account.id}`, 10, 50)).map((z) => z.name); // zones list 50 a page at most
  if (!out.zones.length) problem("no_zone", "Ownsend sends from a domain on this account, and the account has none. Add a domain to Cloudflare first.", true, `https://dash.cloudflare.com/${account.id}/add-site`);
  if (!out.update) problem("workers_paid", "Ownsend needs the Workers Paid plan (5 USD a month) to send to anyone: on Workers Free, Cloudflare only delivers to verified addresses. The installer cannot read your plan; the first send tells.", false, `https://dash.cloudflare.com/${account.id}/workers/plans`);
  return out;
}

// ---- Custom domain -------------------------------------------------------------------------------------------------------------

/** New installs are named this unless the owner chooses another name. It is also the template's name, which a deploy-button install keeps. */
export const DEFAULT_WORKER = "ownsend";
/** A Worker name the installer gives: also the workers.dev label, so lowercase letters, digits and inner hyphens, ≤ 63. */
export const validWorkerName = (w: unknown): w is string => typeof w === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(w);

/** A hostname the page may ask for: lowercase labels of letters, digits and inner hyphens, at most 253 characters. */
export function validHost(h: unknown): h is string {
  return typeof h === "string" && h.length <= 253 && /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/.test(h);
}

export interface HostCheck { ok: boolean; hostname: string; zone_id?: string; zone?: string; attached?: boolean; message?: string }

/** Whether Ownsend can take `hostname` as its custom domain on this account: a subdomain (not the apex) of one of the
 *  account's zones, not attached to another Worker, with no DNS record of its own. Re-run by the domain step, so the page's
 *  answer is never trusted on its own. */
export async function hostCheck(a: Api, accountId: string, hostname: string, worker: string): Promise<HostCheck> {
  const no = (message: string): HostCheck => ({ ok: false, hostname, message });
  if (!validHost(hostname)) return no("That is not a valid hostname: letters, digits and hyphens, separated by dots.");
  const zones = await pages<{ id: string; name: string }>(a, `/zones?account.id=${accountId}`, 10, 50);
  // A zone's own name is refused even when a parent zone also matches (shop.example.com beside example.com).
  if (zones.some((z) => z.name === hostname)) return no(`${hostname} is the domain itself; give Ownsend a subdomain of it, such as ownsend.${hostname}.`);
  const zone = zones.filter((z) => hostname.endsWith(`.${z.name}`)).sort((x, y) => y.name.length - x.name.length)[0];
  if (!zone) return no(`${hostname} is not on a domain of this account.`);
  const attached = (await pages<{ hostname?: string; service?: string }>(a, `/accounts/${accountId}/workers/domains?hostname=${encodeURIComponent(hostname)}`))
    .filter((x) => (x.hostname ?? "").toLowerCase() === hostname);
  const other = attached.find((x) => x.service !== worker);
  if (other) return no(`${hostname} already serves the Worker ${other.service}. Pick another name.`);
  if (attached.length) return { ok: true, hostname, zone_id: zone.id, zone: zone.name, attached: true };
  const records = await pages<{ type: string; name: string }>(a, `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`);
  if (records.length) return no(`${hostname} already has DNS records (${[...new Set(records.map((r) => r.type))].join(", ")}). Pick another name, or delete them in the ${zone.name} DNS settings first.`);
  return { ok: true, hostname, zone_id: zone.id, zone: zone.name, attached: false };
}

/** Ownsend's workers.dev address, which the installer always turns on. */
async function devHost(a: Api, A: string, worker: string): Promise<string | null> {
  const sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`).catch(() => null))?.subdomain;
  return sub ? `${worker}.${sub}.workers.dev` : null;
}

/** The address Ownsend is opened on: its custom domain when Cloudflare says one is attached to it, else workers.dev. Read at
 *  Cloudflare, never taken from the browser's context. */
async function ownsendHost(a: Api, A: string, worker: string, wanted?: string, dbId?: string): Promise<string | null> {
  const custom = (await pages<{ hostname?: string; service?: string; enabled?: boolean }>(a, `${A}/workers/domains?service=${encodeURIComponent(worker)}`).catch(() => []))
    .filter((x) => x.service === worker && x.enabled !== false && x.hostname).map((x) => x.hostname!.toLowerCase());
  const sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`).catch(() => null))?.subdomain;
  const dev = sub ? `${worker}.${sub}.workers.dev` : null;
  if (wanted) return custom.includes(wanted) ? wanted : dev;
  // An update opens Ownsend where the owner's passkey works: the host of the passkey used last, when Ownsend still has it.
  if (dbId) {
    const rp = (await a.call<{ results: { rp_id: string }[] }[]>("POST", `${A}/d1/database/${dbId}/query`, { sql: "SELECT rp_id FROM passkeys ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 1" }).catch(() => null))?.[0]?.results?.[0]?.rp_id?.toLowerCase();
    if (rp && (custom.includes(rp) || rp === dev)) return rp;
  }
  return custom.length === 1 ? custom[0] : dev;
}

// ---- Steps ---------------------------------------------------------------------------------------------------------------------

export const STEPS = ["database", "migrate", "kv", "r2", "queues", "assets", "worker", "consumers", "crons", "address", "domain", "token", "bootstrap", "finish"] as const;
export const ENROLL_STEPS = ["reenroll", "finish"] as const;
/** The steps that act on the running Ownsend's own resources (an update, or the update part of finishing). */
const updating = (ctx: Ctx) => ctx.mode === "update" || ctx.mode === "enroll" || ctx.mode === "recover";
/** Finishing and recovery: the update steps when the Ownsend is older than this release, then a passkey link. */
const linking = (ctx: Ctx) => ctx.mode === "enroll" || ctx.mode === "recover";
export const ALL_STEPS: readonly string[] = [...STEPS, "reenroll"];
export type Step = (typeof STEPS)[number] | "reenroll";
/** An update: the same steps without the address, the token and the hand-over; finish only reports. */
export const UPDATE_STEPS: readonly Step[] = ["database", "migrate", "kv", "r2", "queues", "assets", "worker", "consumers", "crons", "finish"];

interface Binding { type: string; name: string; id?: string; database_id?: string; namespace_id?: string; text?: string }
const varOf = (b: Binding[], name: string) => b.find((y) => (y.type === "plain_text" || y.type === "json") && y.name === name)?.text ?? null;

/** Proof that this installer made the Ownsend: its marker (bootstrap:v1, written at hand-over) in the Worker's own KV. */
/** The name a new install chose, kept in Ownsend's KV by the kv step: how the installer knows a Worker
 *  as its own, finished or not (a deploy-button Ownsend's KV has no such key). */
const NAME_KEY = "installer:worker";
async function kvValue(d: Deps, token: string, A: string, kvId: string, key: string): Promise<string | null> {
  const r = await d.fetch(`${API}${A}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": UA } });
  if (r.status === 404) return null;
  if (!r.ok) throw new CfError(r.status, null, `Could not read Ownsend's KV (HTTP ${r.status})`, `${A}/storage/kv`);
  return (await r.text()).trim();
}
/**
 * This installer's Worker: the name its KV records, or, under the default name, a Worker that carries INSTALL_SECRET, which
 * this installer's worker step puts on with the upload, or the installer's marker. A deploy-button Ownsend has the same
 * name but none of the three, so it is not taken for an unfinished install. (Sign in with Cloudflare also puts INSTALL_SECRET on, briefly, and removes it once Ownsend
 * answers: a deploy-button Ownsend with no owner and no token could keep one after an abandoned sign-in.)
 */
async function installerWorker(d: Deps, token: string, A: string, worker: string, bindings: Binding[]): Promise<boolean> {
  // INSTALL_SECRET until finish removes it; the installer's marker (bootstrap:v1) from the bootstrap step on.
  if (worker === DEFAULT_WORKER && (bindings.some((y) => y.type === "secret_text" && y.name === "INSTALL_SECRET") || (await madeByInstaller(d, token, A, bindings)))) return true;
  const kvId = bindings.find((y) => y.type === "kv_namespace" && y.name === "KV")?.namespace_id;
  return !!kvId && (await kvValue(d, token, A, kvId, NAME_KEY)) === worker;
}

/** Ownsend's resources as Cloudflare names them: what a new install's steps act on, never ids the page sends. */
async function ownDb(a: Api, A: string, m: Manifest, hint?: string): Promise<string> {
  // The id the database step found, when Cloudflare says it is Ownsend's database (no wait on a list that may lag behind
  // a database created a moment ago); else the list, by name.
  if (hint && /^[0-9a-f-]{8,64}$/i.test(hint)) {
    const one = await a.call<{ uuid: string; name: string }>("GET", `${A}/d1/database/${hint}`).catch(() => null);
    if (one?.name === m.d1.name) return one.uuid ?? hint;
  }
  const db = (await pages<{ uuid: string; name: string }>(a, `${A}/d1/database?name=${encodeURIComponent(m.d1.name)}`)).find((x) => x.name === m.d1.name);
  if (!db) throw new StepError("database_missing", `Ownsend's database (${m.d1.name}) is missing. Start again from the checks.`);
  return db.uuid;
}
async function ownKv(a: Api, A: string, m: Manifest): Promise<string> {
  const kv = (await pages<{ id: string; title: string }>(a, `${A}/storage/kv/namespaces`)).find((x) => x.title === m.kv.title);
  if (!kv) throw new StepError("kv_missing", `Ownsend's KV namespace (${m.kv.title}) is missing. Start again from the checks.`);
  return kv.id;
}
async function ownQueues(a: Api, A: string): Promise<Map<string, string>> {
  return new Map((await pages<{ queue_id: string; queue_name: string }>(a, `${A}/queues`)).map((q) => [q.queue_name, q.queue_id]));
}

async function madeByInstaller(d: Deps, token: string, A: string, bindings: Binding[]): Promise<boolean> {
  const kvId = bindings.find((y) => y.type === "kv_namespace" && y.name === "KV")?.namespace_id;
  if (!kvId) return false;
  // KV values are raw bodies, not the JSON envelope: read directly.
  const r = await d.fetch(`${API}${A}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent("bootstrap:v1")}`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": UA } });
  if (r.status === 404) return false;
  if (!r.ok) throw new CfError(r.status, null, `Could not read the installer's marker (HTTP ${r.status})`, `${A}/storage/kv`);
  return true;
}

/**
 * The Ownsend an update acts on, read from Cloudflare at every step and never from the browser: the Worker's own D1 and
 * KV bindings, after its KV proves this installer made it. Nothing is migrated, created or uploaded before that proof.
 */
async function installedOwnsend(d: Deps, a: Api, token: string, A: string, m: Manifest, worker: string): Promise<{ db: string; kv: string }> {
  const settings = await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${worker}/settings`).catch((e) => { if (e instanceof CfError && e.status === 404) return null; throw e; });
  const bindings = settings?.bindings ?? [];
  const d1 = bindings.find((y) => y.type === "d1" && y.name === m.d1.binding);
  const db = d1?.id ?? d1?.database_id;
  const kv = bindings.find((y) => y.type === "kv_namespace" && y.name === m.kv.binding)?.namespace_id;
  if (!settings || !db || !kv) throw new StepError("not_installed", `No Ownsend with a database runs on this account under ${worker}. Check the account again.`);
  if (!(await madeByInstaller(d, token, A, bindings))) throw new StepError("not_installer", `The Worker ${worker} was not made by this installer; it is not updated here.`);
  return { db, kv };
}
export interface StepResult { ctx: Ctx; note: string; retry_in_s?: number; enroll?: { url: string; ticket: string; fallback_url?: string } }

/** Uploading generates a new ENCRYPTION_KEY: over a Ownsend that holds a token or an owner, that would make its stored
 *  secrets unreadable, and any other Worker is not the installer's to replace. A Worker under `worker` may only be an
 *  unfinished install's (bound to this database, no token, no owner). */
async function nameFree(d: Deps, token: string, a: Api, A: string, worker: string, dbId: string | undefined, dbBinding: string): Promise<void> {
  let bindings: Binding[];
  try { bindings = (await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${worker}/settings`))?.bindings ?? []; }
  catch (e) { if (e instanceof CfError && e.status === 404) return; throw e; }
  const bound = bindings.find((y) => y.type === "d1" && y.name === dbBinding);
  if (!dbId || (bound?.id ?? bound?.database_id) !== dbId || !(await installerWorker(d, token, A, worker, bindings))) throw new StepError("worker_in_use", `A Worker named ${worker} already runs on this account. Start again from the checks and choose another name.`);
  const r = await a.call<{ results: { owner_sub: string | null; token_fingerprint: string | null }[] }[]>("POST", `${A}/d1/database/${dbId}/query`, { sql: "SELECT owner_sub, token_fingerprint FROM settings WHERE id = 1" });
  const row = r?.[0]?.results?.[0];
  if (!row || row.owner_sub || row.token_fingerprint) throw new StepError("worker_in_use", `The Worker ${worker} on this account is a Ownsend in use. The installer does not replace it.`);
}

/** A new install under one name while this installer's Ownsend (finished or not) runs under another would put two
 *  Workers on one database: refused, whatever the page sends. Another Worker on Ownsend's queues, or another
 *  existing name recorded in its KV, is that Ownsend. */
async function noOtherInstall(d: Deps, token: string, a: Api, A: string, m: Manifest, worker: string): Promise<void> {
  const exists = async (w: string) => { try { await a.call("GET", `${A}/workers/scripts/${w}/settings`); return true; } catch (e) { if (e instanceof CfError && e.status === 404) return false; throw e; } };
  const names = new Set(m.queues.consumers.map((c) => c.queue));
  const others = (await pages<{ queue_name: string; consumers?: { script?: string; script_name?: string }[] }>(a, `${A}/queues`)).filter((q) => names.has(q.queue_name))
    .flatMap((q) => (q.consumers ?? []).map((c) => c.script ?? c.script_name)).filter((s): s is string => !!s && s !== worker);
  const kv = (await pages<{ id: string; title: string }>(a, `${A}/storage/kv/namespaces`)).find((x) => x.title === m.kv.title);
  const recorded = kv ? await kvValue(d, token, A, kv.id, NAME_KEY) : null;
  // A Worker with the template's name bound to Ownsend's database (a deploy-button install) is that Ownsend too, even
  // before it consumes the queues.
  const db = (await pages<{ uuid: string; name: string }>(a, `${A}/d1/database?name=${encodeURIComponent(m.d1.name)}`)).find((x) => x.name === m.d1.name);
  if (worker !== DEFAULT_WORKER && db) {
    const b = await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${DEFAULT_WORKER}/settings`).then((x) => x?.bindings ?? [], (e) => { if (e instanceof CfError && e.status === 404) return [] as Binding[]; throw e; });
    const bound = b.find((y) => y.type === "d1" && y.name === m.d1.binding);
    if ((bound?.id ?? bound?.database_id) === db.uuid) throw new StepError("other_install", `Ownsend already runs on this account as ${DEFAULT_WORKER}. Start again from the checks: it is updated or completed, not installed beside.`);
  }
  for (const other of new Set([...others, ...(recorded && recorded !== worker && validWorkerName(recorded) ? [recorded] : [])]))
    if (await exists(other)) throw new StepError("other_install", `Ownsend already runs on this account as ${other}. Start again from the checks: it is updated or completed, not installed beside.`);
}

/**
 * A new install's later steps, under any name: the database step's refusals hold at every step, not only the
 * first, so a run that starts past it cannot reach a Ownsend that is set up. Another Ownsend on the account (on its
 * queues, or its recorded name) refuses; so does Ownsend's database once it has an owner, or, before the bootstrap step
 * stores it, Ownsend's token.
 */
async function stillFresh(d: Deps, a: Api, token: string, A: string, m: Manifest, worker: string, step: Step, hint?: string): Promise<void> {
  await noOtherInstall(d, token, a, A, m, worker);
  // The database the steps will act on, resolved the same way (ownDb), so the check and the write are on one id.
  const uuid = await ownDb(a, A, m, hint).catch((e) => { if (e instanceof StepError && e.code === "database_missing") return null; throw e; });
  if (!uuid) return; // nothing set up to protect: the step itself says what is missing
  const db = { uuid };
  const has = await a.call<{ results: { n: number }[] }[]>("POST", `${A}/d1/database/${db.uuid}/query`, { sql: "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'settings'" })
    .catch(() => { throw new StepError("db_unreachable", "Ownsend's database did not answer, so nothing was changed. Try again."); });
  if (!has?.[0]?.results?.[0]?.n) return; // schema not applied yet: a fresh database
  const row = (await a.call<{ results: { owner_sub: string | null; token_fingerprint: string | null }[] }[]>("POST", `${A}/d1/database/${db.uuid}/query`, { sql: "SELECT owner_sub, token_fingerprint FROM settings WHERE id = 1" })
    .catch(() => { throw new StepError("db_unreachable", "Ownsend's database did not answer, so nothing was changed. Try again."); }))?.[0]?.results?.[0];
  const tokenStored = step !== "bootstrap" && step !== "finish" && !!row?.token_fingerprint;
  if (row?.owner_sub || tokenStored) throw new StepError("already_installed", "Ownsend is already set up on this account, so this install stops here. Start again from the checks: it is updated or finished, not installed again.");
}

/** The run's Worker, before any step past the first touches it. Not there yet: nothing to protect. There: it must be bound to this run's database,
 *  or, for an update, a finish or a recovery, be the Ownsend this installer made. Anything else is refused unchanged. */
async function ownWorker(d: Deps, a: Api, token: string, A: string, ctx: Ctx, m: Manifest): Promise<void> {
  let bindings: Binding[];
  try { bindings = (await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${ctx.worker}/settings`))?.bindings ?? []; }
  catch (e) { if (e instanceof CfError && e.status === 404) return; throw e; }
  const refuse = () => new StepError("not_this_install", `The Worker ${ctx.worker} is not the one this install is setting up, so it is left as it is. Start again from the checks.`);
  // Bound to Ownsend's database as Cloudflare names it, never to an id the page sends.
  const db = (await pages<{ uuid: string; name: string }>(a, `${A}/d1/database?name=${encodeURIComponent(m.d1.name)}`)).find((x) => x.name === m.d1.name);
  const bound = bindings.find((y) => y.type === "d1" && y.name === m.d1.binding);
  if (!db || (bound?.id ?? bound?.database_id) !== db.uuid) throw refuse();
  if (updating(ctx) || linking(ctx)) { if (await madeByInstaller(d, token, A, bindings)) return; throw refuse(); }
  // A new install: this installer's Worker, and nobody's Ownsend yet (no owner).
  if (!(await installerWorker(d, token, A, ctx.worker, bindings))) throw refuse();
  // Fails closed: a query that does not answer refuses (the Worker exists only after the schema step, so it can answer).
  const row = (await a.call<{ results: { owner_sub: string | null }[] }[]>("POST", `${A}/d1/database/${db.uuid}/query`, { sql: "SELECT owner_sub FROM settings WHERE id = 1" }).catch(() => { throw new StepError("db_unreachable", "Ownsend's database did not answer, so nothing was changed. Try again."); }))?.[0]?.results?.[0];
  if (row?.owner_sub) throw refuse();
}

export async function runStep(d: Deps, g: Grant, step: Step, ctx: Ctx): Promise<StepResult> {
  const a = api(d.fetch, g.access_token);
  const m = await manifestOf(d);
  const A = `/accounts/${ctx.account_id}`;
  if (ctx.mode === "update" && !UPDATE_STEPS.includes(step)) throw new StepError("bad_step", "That step is not part of an update.");
  // Finishing may first bring an older Ownsend up to this release (it needs /app/install/reenroll): the update steps, then a link.
  if (linking(ctx) ? !(ENROLL_STEPS as readonly string[]).includes(step) && !UPDATE_STEPS.includes(step as Step) : step === "reenroll") throw new StepError("bad_step", "That step is not part of finishing an install.");
  if (step !== "database") await ownWorker(d, a, g.access_token, A, ctx, m);
  if (step !== "database" && !updating(ctx)) await stillFresh(d, a, g.access_token, A, m, ctx.worker, step, ctx.db_id);
  switch (step) {
    case "database": {
      const found = (await pages<{ uuid: string; name: string }>(a, `${A}/d1/database?name=${encodeURIComponent(m.d1.name)}`)).find((x) => x.name === m.d1.name);
      // A new install's chosen name must be free before anything is made: a Worker under it is replaced only when
      // it is this install's own unfinished one (the worker step checks that again).
      if (!updating(ctx) && !linking(ctx)) {
        await nameFree(d, g.access_token, a, A, ctx.worker, found?.uuid, m.d1.binding);
        await noOtherInstall(d, g.access_token, a, A, m, ctx.worker);
      }
      if (updating(ctx)) {
        // The database the running Ownsend is bound to, not one found by name; and only once the marker proves it is ours.
        const c = await installedOwnsend(d, a, g.access_token, A, m, ctx.worker);
        return { ctx: { ...ctx, db_id: c.db, kv_id: c.kv }, note: "Database found" };
      }
      const id = found?.uuid ?? (await a.call<{ uuid: string }>("POST", `${A}/d1/database`, { name: m.d1.name })).uuid;
      if (found) {
        // Reused only when it is an interrupted install of ours: no owner yet.
        const r = await a.call<{ results: { n: number }[] }[]>("POST", `${A}/d1/database/${id}/query`, { sql: "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'settings'" });
        if (r?.[0]?.results?.[0]?.n) {
          const o = await a.call<{ results: { owner_sub: string | null }[] }[]>("POST", `${A}/d1/database/${id}/query`, { sql: "SELECT owner_sub FROM settings WHERE id = 1" });
          if (o?.[0]?.results?.[0]?.owner_sub) throw new StepError("database_in_use", `A D1 database named ${m.d1.name} already holds a Ownsend with an owner. Remove it first, or install on another account.`);
        }
      }
      return { ctx: { ...ctx, db_id: id }, note: found ? "Database found (an earlier attempt)" : "Database created" };
    }
    case "migrate": {
      const dbId = updating(ctx) ? (await installedOwnsend(d, a, g.access_token, A, m, ctx.worker)).db : await ownDb(a, A, m, ctx.db_id);
      const q = (sql: string) => a.call<{ results: any[] }[]>("POST", `${A}/d1/database/${dbId}/query`, { sql });
      await q("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
      const applied = new Set(((await q("SELECT name FROM d1_migrations"))?.[0]?.results ?? []).map((r) => r.name));
      let n = 0;
      for (const mig of m.migrations) {
        if (applied.has(mig.name)) continue;
        await q(`${mig.sql}\nINSERT INTO d1_migrations (name) VALUES ('${mig.name.replace(/'/g, "''")}');`);
        n++;
      }
      return { ctx, note: n ? `${n} migration${n > 1 ? "s" : ""} applied` : "Schema up to date" };
    }
    case "kv": {
      // An update keeps the namespace Ownsend is bound to, whatever it is called now.
      if (updating(ctx)) return { ctx: { ...ctx, kv_id: (await installedOwnsend(d, a, g.access_token, A, m, ctx.worker)).kv }, note: "KV namespace found" };
      const found = (await pages<{ id: string; title: string }>(a, `${A}/storage/kv/namespaces`)).find((x) => x.title === m.kv.title);
      const id = found?.id ?? (await a.call<{ id: string }>("POST", `${A}/storage/kv/namespaces`, { title: m.kv.title })).id;
      if (!linking(ctx)) await a.raw("PUT", `${A}/storage/kv/namespaces/${id}/values/${encodeURIComponent(NAME_KEY)}`, ctx.worker); // how the installer knows it again
      return { ctx: { ...ctx, kv_id: id }, note: found ? "KV namespace found" : "KV namespace created" };
    }
    case "r2": {
      try { await a.call("POST", `${A}/r2/buckets`, { name: m.r2.bucket }); return { ctx, note: "R2 bucket created" }; }
      catch (e) { if (e instanceof CfError && (e.status === 409 || e.code === 10004)) return { ctx, note: "R2 bucket found" }; throw e; }
    }
    case "queues": {
      const names = [...new Set([...m.queues.producers.map((p) => p.queue), ...m.queues.consumers.flatMap((c) => [c.queue, c.dead_letter_queue].filter(Boolean) as string[])])];
      const have = new Map((await pages<{ queue_id: string; queue_name: string }>(a, `${A}/queues`)).map((q) => [q.queue_name, q.queue_id]));
      let made = 0;
      for (const n of names) if (!have.has(n)) { have.set(n, (await a.call<{ queue_id: string }>("POST", `${A}/queues`, { queue_name: n })).queue_id); made++; }
      return { ctx: { ...ctx, queues: Object.fromEntries(names.map((n) => [n, have.get(n)!])) }, note: made ? `${made} queue${made > 1 ? "s" : ""} created` : "Queues found" };
    }
    case "assets": {
      const manifest = Object.fromEntries(m.assets.files.map((f) => [`/${f.path}`, { hash: f.hash, size: f.size }]));
      const s = await a.call<{ jwt: string; buckets?: string[][] }>("POST", `${A}/workers/scripts/${ctx.worker}/assets-upload-session`, { manifest });
      let jwt = s.jwt;
      const byHash = new Map(m.assets.files.map((f) => [f.hash, f]));
      for (const bucket of s.buckets ?? []) {
        const form = new FormData();
        for (const h of bucket) {
          const f = byHash.get(h);
          if (!f) throw new StepError("assets_mismatch", "Cloudflare asked for a file the bundle does not have.");
          const bytes = new Uint8Array(await (await d.asset(`/install/bundle/files/${f.path}`)).arrayBuffer());
          form.append(h, new File([b64(bytes)], h, { type: f.type }));
        }
        const r = await a.raw("POST", `${A}/workers/assets/upload?base64=true`, form, jwt);
        if (r?.result?.jwt) jwt = r.result.jwt;
      }
      return { ctx: { ...ctx, assets_jwt: jwt }, note: `${m.assets.files.length} files uploaded` };
    }
    case "worker": {
      if (updating(ctx)) return { ctx: { ...ctx, assets_jwt: undefined }, note: await update(d, a, g.access_token, A, m, ctx) };
      const [dbId, kvId] = [await ownDb(a, A, m, ctx.db_id), await ownKv(a, A, m)];
      await nameFree(d, g.access_token, a, A, ctx.worker, dbId, m.d1.binding);
      const secret = random(36);
      const encryptionKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
      const vars = { ...m.vars, WORKER_NAME: ctx.worker };
      const bindings: Record<string, unknown>[] = [
        { type: "d1", name: m.d1.binding, id: dbId },
        { type: "kv_namespace", name: m.kv.binding, namespace_id: kvId },
        { type: "r2_bucket", name: m.r2.binding, bucket_name: m.r2.bucket },
        ...m.queues.producers.map((p) => ({ type: "queue", name: p.binding, queue_name: p.queue })),
        { type: "assets", name: m.assets.binding },
        ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
        { type: "secret_text", name: "ENCRYPTION_KEY", text: encryptionKey },
        { type: "secret_text", name: "INSTALL_SECRET", text: secret },
      ];
      const metadata = { main_module: "index.js", compatibility_date: m.compatibility_date, compatibility_flags: m.compatibility_flags, bindings, assets: { jwt: ctx.assets_jwt, config: { run_worker_first: m.assets.run_worker_first } }, observability: { enabled: true } };
      const code = await (await d.asset("/install/bundle/worker.js")).text();
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("index.js", new File([code], "index.js", { type: "application/javascript+module" }));
      await a.raw("PUT", `${A}/workers/scripts/${ctx.worker}`, form);
      return { ctx: { ...ctx, secret: await seal(d.key, `install-secret:${ctx.account_id}`, secret, 3600), assets_jwt: undefined }, note: `Ownsend ${m.version} uploaded` };
    }
    case "consumers": {
      let n = 0, kept = 0;
      const queues = await ownQueues(a, A); // by name, as Cloudflare lists them; not the ids the page carried
      for (const c of m.queues.consumers) {
        const id = queues.get(c.queue);
        if (!id) throw new StepError("queue_missing", `Queue ${c.queue} is missing; run the installer again.`);
        const existing = await a.call<{ script?: string; script_name?: string }[]>("GET", `${A}/queues/${id}/consumers`).catch(() => []);
        if ((existing ?? []).some((x) => (x.script ?? x.script_name) === ctx.worker)) { kept++; continue; }
        await a.call("POST", `${A}/queues/${id}/consumers`, {
          type: "worker", script_name: ctx.worker,
          settings: { ...(c.max_batch_size ? { batch_size: c.max_batch_size } : {}), ...(c.max_batch_timeout !== undefined ? { max_wait_time_ms: c.max_batch_timeout * 1000 } : {}), ...(c.max_retries !== undefined ? { max_retries: c.max_retries } : {}) },
          ...(c.dead_letter_queue ? { dead_letter_queue: c.dead_letter_queue } : {}),
        });
        n++;
      }
      // An update finds them all in place: say so, not "0 attached".
      return { ctx, note: [n && `${n} attached`, kept && `${kept} already attached`].filter(Boolean).join(", ") || "none needed" };
    }
    case "crons": {
      await a.call("PUT", `${A}/workers/scripts/${ctx.worker}/schedules`, m.crons.map((cron) => ({ cron })));
      return { ctx, note: `${m.crons.length} schedules set` };
    }
    case "address": {
      let sub: string | undefined;
      try { sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`))?.subdomain; } catch (e) { if (!(e instanceof CfError && (e.status === 404 || e.code === 10007))) throw e; }
      if (!sub) {
        const want = `ownsend-${random(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) || "x"}`;
        sub = (await a.call<{ subdomain: string }>("PUT", `${A}/workers/subdomain`, { subdomain: want })).subdomain;
      }
      await a.call("POST", `${A}/workers/scripts/${ctx.worker}/subdomain`, { enabled: true, previews_enabled: false });
      return { ctx: { ...ctx, host: `${ctx.worker}.${sub}.workers.dev` }, note: `Address ${ctx.worker}.${sub}.workers.dev` };
    }
    case "domain": {
      // Attached before the hand-over, so the passkey is registered on the address Ownsend will be used at.
      if (!ctx.custom_host) return { ctx, note: "None chosen" };
      const h = await hostCheck(a, ctx.account_id, ctx.custom_host, ctx.worker);
      if (!h.ok) throw new StepError("host_taken", h.message ?? `${ctx.custom_host} cannot be used.`);
      if (!h.attached) await a.call("PUT", `${A}/workers/domains`, { hostname: h.hostname, service: ctx.worker, zone_id: h.zone_id });
      // Cloudflare issues the certificate in the background: wait until the new address answers (about 5 minutes at most).
      let up = false;
      // No redirects (a 200 elsewhere proves nothing about this host) and a bound on each try.
      try { up = (await d.fetch(`https://${h.hostname}/app/auth/state`, { headers: { "User-Agent": UA }, redirect: "manual", signal: AbortSignal.timeout(8000) })).status === 200; } catch { up = false; }
      if (!up) {
        if ((ctx.tries ?? 0) >= 60) throw new StepError("host_slow", `${h.hostname} is attached to Ownsend but does not answer yet; its certificate can take a few minutes more. Try again shortly.`);
        return { ctx: { ...ctx, tries: (ctx.tries ?? 0) + 1 }, note: `Waiting for ${h.hostname} to answer (certificate)`, retry_in_s: 5 };
      }
      return { ctx: { ...ctx, tries: undefined }, note: `${h.hostname} attached and answering` };
    }
    case "token": {
      if (ctx.ownsend_token) return { ctx, note: "Ownsend's token already made" };
      // A stale run (another tab finished this install) would delete the running Ownsend's token: the marker says it has one.
      const live = (await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${ctx.worker}/settings`).catch(() => null))?.bindings ?? [];
      if (await madeByInstaller(d, g.access_token, A, live)) throw new StepError("already_installed", "Ownsend is already installed on this account (another tab or an earlier run finished it). Check the account again: it offers the update instead.");
      // A retry after a lost answer would leave the first token behind: tokens from an earlier attempt (same name) go first.
      const name = `Ownsend (${ctx.worker}, installer)`; // the name uninstall finds it by
      const earlier = await pages<{ id: string; name: string }>(a, `${A}/tokens`).catch(() => [] as { id: string; name: string }[]);
      for (const t of earlier.filter((t) => t.name === name)) await a.call("DELETE", `${A}/tokens/${t.id}`).catch(() => {});
      const groups = await a.call<{ id: string; name: string; scopes: string[] }[]>("GET", `${A}/tokens/permission_groups?per_page=500`);
      const pick = (scope: string) => OWNSEND_GROUPS.map((n) => groups.find((g) => g.name === n)).filter((g): g is { id: string; name: string; scopes: string[] } => !!g && g.scopes.includes(scope)).map((g) => ({ id: g.id }));
      const missing = OWNSEND_GROUPS.filter((n) => !groups.some((g) => g.name === n));
      if (missing.length) throw new StepError("groups_missing", `Cloudflare does not list these permission groups: ${missing.join(", ")}.`);
      const made = await a.call<{ id: string; value: string }>("POST", `${A}/tokens`, {
        name,
        policies: [
          { effect: "allow", permission_groups: pick("com.cloudflare.api.account"), resources: { [`com.cloudflare.api.account.${ctx.account_id}`]: "*" } },
          { effect: "allow", permission_groups: pick("com.cloudflare.api.account.zone"), resources: { [`com.cloudflare.api.account.${ctx.account_id}`]: { "com.cloudflare.api.account.zone.*": "*" } } },
        ],
      }).catch((e) => {
        if (e instanceof CfError && /does not include the scopes/i.test(e.message)) throw new StepError("scope_declined", `Cloudflare refused to make Ownsend's token: ${e.message}. Sign in again and switch on "Account API Tokens Write" under Sensitive scopes.`);
        throw e;
      });
      return { ctx: { ...ctx, ownsend_token: await seal(d.key, `ownsend-token:${ctx.account_id}`, made.value, 3600) }, note: "Ownsend's own API token made (account-owned)" };
    }
    case "bootstrap": {
      const secret = await unseal<string>(d.key, `install-secret:${ctx.account_id}`, ctx.secret);
      const token = await unseal<string>(d.key, `ownsend-token:${ctx.account_id}`, ctx.ownsend_token);
      // The address comes from Cloudflare, never from the browser's context: the secret and the token go to this
      // account's own Worker and nowhere else.
      const sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`).catch(() => null))?.subdomain;
      const host = sub ? `${ctx.worker}.${sub}.workers.dev` : null;
      if (!secret || !token || !host) throw new StepError("context_lost", "The installer lost track of this install (more than an hour?). Start again: the steps already done are found, not redone.");
      let r: Response;
      try {
        r = await d.fetch(`https://${host}/app/install/bootstrap`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "User-Agent": UA }, body: JSON.stringify({ email: ctx.email, token, account_id: ctx.account_id }) });
      } catch { return { ctx, note: "Waiting for the new address to answer", retry_in_s: 3 }; }
      if (r.status === 404 || r.status >= 520) return { ctx, note: "Waiting for the new address to answer", retry_in_s: 3 };
      const j = await r.json<any>().catch(() => null);
      // A token minted seconds ago can fail Ownsend's checks until it propagates: retry those for about a minute.
      if (r.status === 422 && j?.name === "token_permissions" && (ctx.tries ?? 0) < 12) return { ctx: { ...ctx, tries: (ctx.tries ?? 0) + 1 }, note: "Waiting for Ownsend's new token to take effect", retry_in_s: 5 };
      if (!r.ok) throw new StepError(typeof j?.name === "string" ? j.name.slice(0, 40) : "bootstrap_failed", `Ownsend refused the setup (HTTP ${r.status}${typeof j?.name === "string" ? `, ${j.name.slice(0, 40)}` : ""}). Open https://${host}/app/ to see its state.`);
      return { ctx: { ...ctx, host, enroll: await seal(d.key, `enroll:${ctx.account_id}`, j.enroll, 600), ownsend_token: undefined, tries: undefined }, note: "Ownsend set up: token checked, alerts to " + ctx.email };
    }
    case "reenroll": {
      // "Finish with Cloudflare": the proof is this sign-in, as at install. A fresh INSTALL_SECRET goes on the Worker the
      // marker says we made, and Ownsend (on its workers.dev address, the account's own) answers with a new ticket.
      await installedOwnsend(d, a, g.access_token, A, m, ctx.worker);
      // The address first: nothing is put on the Worker if Ownsend cannot be reached to use it.
      const sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`).catch(() => null))?.subdomain;
      if (!sub) throw new StepError("address_missing", "The account's workers.dev address could not be read. Try again.");
      // A fresh attempt (no tries yet: the first call, or the page's Try again) always puts a new secret: an earlier one may
      // have been deleted when that attempt stopped. Only the waiting retries reuse it.
      let secret = ctx.tries === undefined ? null : await unseal<string>(d.key, `install-secret:${ctx.account_id}`, ctx.secret);
      if (!secret) {
        secret = random(36);
        await a.call("PUT", `${A}/workers/scripts/${ctx.worker}/secrets`, { name: "INSTALL_SECRET", text: secret, type: "secret_text" });
        ctx = { ...ctx, secret: await seal(d.key, `install-secret:${ctx.account_id}`, secret, 3600), tries: 0 };
      }
      let r: Response | null = null;
      const path = ctx.mode === "recover" ? "/app/install/recover" : "/app/install/reenroll";
      try { r = await d.fetch(`https://${ctx.worker}.${sub}.workers.dev${path}`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "User-Agent": UA }, redirect: "manual" }); } catch { r = null; }
      // A secret put seconds ago takes a moment to reach the Worker (401 until then); an unreachable address too.
      if (!r || r.status === 401 || r.status === 404 || r.status >= 520) {
        if ((ctx.tries ?? 0) >= 24) {
          await a.call("DELETE", `${A}/workers/scripts/${ctx.worker}/secrets/INSTALL_SECRET`).catch(() => {});
          throw new StepError("reenroll_failed", `Ownsend did not accept the installer's new secret in time${r ? ` (HTTP ${r.status})` : ""}. Try again.`);
        }
        return { ctx: { ...ctx, tries: (ctx.tries ?? 0) + 1 }, note: "Waiting for Ownsend to take the new secret", retry_in_s: 5 };
      }
      const j = await r.json<any>().catch(() => null);
      // The secret has done its job (or will not): it leaves the Worker now, not only at the next step.
      await a.call("DELETE", `${A}/workers/scripts/${ctx.worker}/secrets/INSTALL_SECRET`).catch(() => {});
      if (r.status === 409 && j?.name === "owner_exists") throw new StepError("owner_exists", "This Ownsend already has an owner: open it and sign in with your passkey.");
      if (!r.ok || typeof j?.enroll !== "string") throw new StepError(typeof j?.name === "string" ? j.name.slice(0, 40) : "reenroll_failed", typeof j?.message === "string" ? j.message.slice(0, 300) : `Ownsend refused a new passkey link (HTTP ${r.status}).`);
      return { ctx: { ...ctx, enroll: await seal(d.key, `enroll:${ctx.account_id}`, j.enroll, 600), tries: undefined }, note: "Fresh passkey link made" };
    }
    case "finish": {
      if (linking(ctx)) {
        await a.call("DELETE", `${A}/workers/scripts/${ctx.worker}/secrets/INSTALL_SECRET`).catch(() => {});
        const enroll = await unseal<string>(d.key, `enroll:${ctx.account_id}`, ctx.enroll);
        if (!enroll) throw new StepError("enroll_expired", "The passkey link expired. Check the account again for a new one.");
        const { db } = await installedOwnsend(d, a, g.access_token, A, m, ctx.worker);
        const dev = await devHost(a, A, ctx.worker);
        // Recovery returns to the address the owner came from, if it is this Worker's (workers.dev or one of its custom
        // domains; anything else falls back to Ownsend's own choice): the ticket is never handed to another host.
        const back = ctx.mode === "recover" && ctx.return_host ? (ctx.return_host === dev ? dev : await ownsendHost(a, A, ctx.worker, ctx.return_host)) : null;
        const returned = !!back && back === ctx.return_host;
        const host = returned ? back : await ownsendHost(a, A, ctx.worker, undefined, db);
        if (!host) throw new StepError("address_missing", "The account's workers.dev address could not be read. Try again.");
        // The owner just came from a returned address, so it is reachable: no workers.dev fallback for it.
        const fallback = dev && dev !== host && !returned ? { fallback_url: `https://${dev}/app/install/enroll` } : {};
        return { ctx: { account_id: ctx.account_id, worker: ctx.worker, email: ctx.email, mode: ctx.mode, host }, note: "Done", enroll: { url: `https://${host}/app/install/enroll`, ticket: enroll, ...fallback } };
      }
      if (ctx.mode === "update") {
        // The database is the one the Worker is bound to (read at Cloudflare), never the context's db_id.
        const { db } = await installedOwnsend(d, a, g.access_token, A, m, ctx.worker);
        const host = await ownsendHost(a, A, ctx.worker, undefined, db);
        return { ctx: { account_id: ctx.account_id, worker: ctx.worker, email: ctx.email, mode: "update", ...(host ? { host } : {}) }, note: `Ownsend ${m.version} is running` };
      }
      // The bootstrap secret has done its job; the grant too. Either failing leaves nothing usable: the secret is refused
      // once an owner exists, and the grant expires within the hour.
      await a.call("DELETE", `${A}/workers/scripts/${ctx.worker}/secrets/INSTALL_SECRET`).catch(() => {});
      const enroll = await unseal<string>(d.key, `enroll:${ctx.account_id}`, ctx.enroll);
      if (!enroll) throw new StepError("enroll_expired", `The passkey link expired. Ownsend is installed: open its /app/ page on workers.dev and finish with a claim code instead.`);
      // The passkey is bound to the host it is registered on: the custom domain when one was chosen and Cloudflare has it.
      const host = await ownsendHost(a, A, ctx.worker, ctx.custom_host);
      if (!host) throw new StepError("address_missing", "The account's workers.dev address could not be read. Try again.");
      // workers.dev too, for a browser that cannot see a new custom domain yet (its DNS cache): the ticket works on either.
      const dev = await devHost(a, A, ctx.worker);
      return { ctx: { account_id: ctx.account_id, worker: ctx.worker, email: ctx.email, host }, note: "Done", enroll: { url: `https://${host}/app/install/enroll`, ticket: enroll, ...(dev && dev !== host ? { fallback_url: `https://${dev}/app/install/enroll` } : {}) } };
    }
  }
}

/**
 * Replaces the code of a Ownsend this installer made. Re-checked here, not trusted from the browser: the Worker
 * exists, carries the installer's marker, and is bound to the database the earlier steps migrated. Secrets (ENCRYPTION_KEY,
 * and TEAM_DOMAIN/POLICY_AUD when Ownsend set up Access) are kept by Cloudflare, never sent: a new ENCRYPTION_KEY would make
 * everything Ownsend stored unreadable. Variables are the bundle's, as for a wrangler deploy.
 */
async function update(d: Deps, a: Api, token: string, A: string, m: Manifest, ctx: Ctx): Promise<string> {
  const c = await installedOwnsend(d, a, token, A, m, ctx.worker);
  // The new code goes up only over the schema it expects: every migration of this bundle applied to the bound database.
  const applied = new Set(((await a.call<{ results: { name: string }[] }[]>("POST", `${A}/d1/database/${c.db}/query`, { sql: "SELECT name FROM d1_migrations" }).catch(() => null))?.[0]?.results ?? []).map((r) => r.name));
  const pending = m.migrations.filter((x) => !applied.has(x.name)).map((x) => x.name);
  if (pending.length) throw new StepError("migrations_pending", `The database changes of this release are not applied yet (${pending.join(", ")}). Try again: the steps run in order.`);
  if (!ctx.assets_jwt) throw new StepError("assets_missing", "The dashboard files were not uploaded in this run. Try again: the steps run in order.");
  const vars = { ...m.vars, WORKER_NAME: ctx.worker };
  const metadata = {
    main_module: "index.js", compatibility_date: m.compatibility_date, compatibility_flags: m.compatibility_flags,
    bindings: [
      { type: "d1", name: m.d1.binding, id: c.db },
      { type: "kv_namespace", name: m.kv.binding, namespace_id: c.kv },
      { type: "r2_bucket", name: m.r2.binding, bucket_name: m.r2.bucket },
      ...m.queues.producers.map((p) => ({ type: "queue", name: p.binding, queue_name: p.queue })),
      { type: "assets", name: m.assets.binding },
      ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
    ],
    keep_bindings: ["secret_text", "secret_key"],
    assets: { jwt: ctx.assets_jwt, config: { run_worker_first: m.assets.run_worker_first } }, observability: { enabled: true },
  };
  const code = await (await d.asset("/install/bundle/worker.js")).text();
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("index.js", new File([code], "index.js", { type: "application/javascript+module" }));
  await a.raw("PUT", `${A}/workers/scripts/${ctx.worker}`, form);
  return `Ownsend ${m.version} uploaded; secrets kept`;
}

export async function revoke(d: Deps, clientId: string, token: string) {
  await d.fetch(`${DASH}/oauth2/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA }, body: new URLSearchParams({ token, token_type_hint: "access_token", client_id: clientId }) }).catch(() => {});
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
