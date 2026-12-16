import { workerName } from "./attlinks";
import type { Env } from "./env";
import { cfCall, CfError, CfTransportError, PLAN_RESTRICTED, PLAN_RESTRICTED_TEXT } from "./cf";
import { getCredentials } from "./token";
import { HttpError } from "./http";
import { newId, nowIso, plusMs, attemptId } from "./ids";
import { auditStatement } from "./access";
import { SYSTEM_APP_ID, type Actor } from "./apps";
import { RESPONSE_STATUS, RECHECK_MS, RANK } from "./send/apply";
import type { SendResult } from "./cf";
import { resolveAlert } from "./alerts";
import { SEEN_COALESCE_MS } from "./events";

/**
 * Sending domains (spec §3.2, W2, screens 5.1–5.3). Onboarding is a resumable pipeline of stages; `onboarding_stage` is
 * the last stage **completed**, `failed` with `onboarding_failed_stage` naming the stage whose work failed. Every stage
 * is idempotent against Cloudflare (it looks before it creates) and runs under a short per-domain lock with
 * compare-and-set writes, so two runs cannot create the same resource twice. Ownsend only ever deletes what
 * `owned_json` says it created, and ownership is recorded from evidence (an id Cloudflare returned, or a record that
 * appeared under a required name after Ownsend's own fix call and matches a required record), never from a name.
 */
export const STAGES = [
  { key: "created", name: "Create domain" }, { key: "records_added", name: "Add DNS records" }, { key: "dns_ready", name: "Verify DNS" },
  { key: "drop_set", name: "Drop suppressed recipients" }, { key: "drop_confirmed", name: "Confirm drop" }, { key: "subscribed", name: "Subscribe to events" }, { key: "done", name: "Done" },
] as const;
export type Stage = (typeof STAGES)[number]["key"];
const ORDER: Stage[] = STAGES.map((s) => s.key);
export const stageIndex = (s: string) => ORDER.indexOf(s as Stage);

export const EVENTS_QUEUE = "courier-events";
export const EVENT_TYPES = ["message.delivered", "message.deferred", "message.bounced", "message.failed", "message.rejected", "message.complained"];
export const PROBE_LOCAL = "suppressed-probe";
export const PROBE_MAX_TRIES = 10;
export const PROBE_RETRY_S = 30;
export const PROBE_STALE_MS = 2 * 60_000;
export const SUBSCRIPTION_FRESH_MS = 60 * 60_000;
export const STAGE_LOCK_MS = 60_000;
export const DROP_DRIFT_REASON = "drop_suppressed_recipients was turned off in Cloudflare; resume onboarding to set and confirm it again";
const MAX_ZONES = 200;

export interface DnsRecord { type: string; name: string; content: string; priority?: number; ttl?: number }
export interface StatusError { code: string; existing?: DnsRecord; missing?: DnsRecord; multiple?: DnsRecord[]; conflicting_subdomain?: string }
export interface DnsStatus { status: "ready" | "unconfigured" | "unlocked" | "misconfigured"; records: DnsRecord[]; errors?: StatusError[] }
export interface Verification { status: "ready" | "pending" | "failed"; reason?: string; drift_since?: string }
export interface RecordView { type: string; name: string; value: string; priority?: number; existing: string | null; action: "add" | "identical" | "differs" | "added" | "failed"; error?: string; verification?: Verification
  /** "differs" only: the differing record is one Ownsend created (and someone changed since), so removal deletes it. */
  owned?: boolean }
interface DnsJson { records: RecordView[]; status: DnsStatus["status"] | null; checked_at: string | null; verified_at: string | null; drift_since: string | null }
interface CatchAll { id?: string; enabled: boolean | string; actions: { type: string; value?: string[] }[]; matchers: { type: string }[]; name?: string; tag?: string }
export interface Owned {
  subdomain: boolean; records: string[]; subscription: boolean; routing_enabled_by_us: boolean; catch_all_by_us: boolean;
  /** Ownsend enabled Email Routing on the whole zone (apex); handed to a sibling domain or disabled on teardown. */
  routing_zone_by_us: boolean;
  /** DNS record ids Cloudflare added for subdomain Email Routing on our request (deleted one by one on disable). */
  routing_records: string[];
  /**
   * Record ids Cloudflare added at the zone level when Ownsend's call switched the zone's Email Routing on: the apex SPF
   * (and MX for an apex domain) and Email Routing's DKIM key. They go with routing_zone_by_us: handed to a sibling, or
   * unlocked zone-wide and deleted before the zone's routing is disabled.
   */
  routing_zone_records?: string[];
  /**
   * Saved just before Ownsend's routing call: whether the zone's routing was off, and the routing record ids under the
   * name and at the zone level then. Whatever routing records are new afterwards are Ownsend's; settled after the call, or
   * on the next enable or disable when the answer or a listing was lost, so an interruption cannot lose ownership.
   */
  routing_pending?: { zone_off: boolean; sub: string[]; zone: string[]; at?: string } | null;
  /** Taking the zone down has begun (records deleted), not finished: enabling again finishes it first. */
  routing_zone_partial?: boolean;
  /** The zone's catch-all before Ownsend replaced it (restored on disable); null when there was none. */
  catch_all_prev: CatchAll | null;
  /** Record ids under the required names just before Ownsend's fix call: anything new after it is ours. Cleared after. */
  fix_before: string[] | null;
  /**
   * , with p=none chosen: the `_dmarc` record ids before Ownsend asked Cloudflare to create the sending domain
   * (Cloudflare writes DMARC p=reject with it). Saved before that call; the records step claims the one DMARC record
   * that is new, sets it to p=none, and clears this.
   */
  dmarc_before?: string[] | null;
}
const OWNED_DEFAULT: Owned = { subdomain: false, records: [], subscription: false, routing_enabled_by_us: false, catch_all_by_us: false, routing_zone_by_us: false, routing_records: [], catch_all_prev: null, fix_before: null };
interface ProbeJson { tries: number; last?: string; confirmed_at?: string; next_try?: number }

export interface DomainRow {
  id: string; zone_id: string; zone_name: string; name: string; cf_subdomain_id: string | null;
  onboarding_stage: string; onboarding_error: string | null; onboarding_failed_stage: string | null; dmarc_policy: "reject" | "none"; probe_json: string | null; stage_lock_until: string | null; stage_lock_token: string | null;
  sending_state: "pending" | "verified" | "failed"; sending_reason: string | null; dns_json: string | null;
  drop_suppressed: number; drop_suppressed_confirmed_at: string | null; preview_enabled: number;
  receiving_state: "off" | "enabled" | "degraded"; receiving_reason: string | null; receiving_default: "forward_owner" | "drop";
  event_subscription_id: string | null; subscription_ok_at: string | null; events_last_seen_at: string | null;
  owned_json: string; last_checked_at: string | null; removed_at: string | null; created_at: string; updated_at: string;
}

export interface DomainView {
  id: string; name: string; zone: string; zone_id: string; sending: string; receiving: string; stage: string; pending_reason: string | null; failed_error: string | null;
  created_at: string; events_last_seen: string | null; apps_granted: number; removed_at: string | null; sendable: boolean;
  drop_suppressed: boolean; drop_suppressed_confirmed_at: string | null; preview_enabled: boolean; dmarc_policy: string; probe: ProbeJson | null;
}

const SENDABLE = "(removed_at IS NULL AND sending_state = 'verified' AND drop_suppressed = 1 AND drop_suppressed_confirmed_at IS NOT NULL)";
const parse = <T>(s: string | null, fallback: T): T => { if (!s) return fallback; try { return JSON.parse(s) as T; } catch { return fallback; } };
export const owned = (r: DomainRow): Owned => ({ ...OWNED_DEFAULT, ...parse<Partial<Owned>>(r.owned_json, {}) });
export const dns = (r: DomainRow): DnsJson => parse<DnsJson>(r.dns_json, { records: [], status: null, checked_at: null, verified_at: null, drift_since: null });
const probe = (r: DomainRow): ProbeJson => parse<ProbeJson>(r.probe_json, { tries: 0 });
export const isDropDriftReason = (r: DomainRow) => r.drop_suppressed === 0 && r.sending_reason === DROP_DRIFT_REASON;
const isSendable = (r: DomainRow) => !r.removed_at && r.sending_state === "verified" && r.drop_suppressed === 1 && !!r.drop_suppressed_confirmed_at;

/** Error text for a failed stage: Cloudflare's code and message, never its whole body. */
export function describe(e: unknown): string {
  if (e instanceof CfError && e.code === PLAN_RESTRICTED) return PLAN_RESTRICTED_TEXT;
  if (e instanceof CfError) return `Cloudflare API ${e.status}${e.code ? ` (${e.code})` : ""}: ${e.message}`.slice(0, 1024);
  if (e instanceof CfTransportError) return `Cloudflare API unreachable: ${e.message}`.slice(0, 1024);
  if (e instanceof HttpError) return e.message;
  return (e instanceof Error ? e.message : String(e)).slice(0, 1024);
}

/** A list endpoint followed through its pages (page=, result_info.total_pages); bounded. */
export async function cfPages<T>(env: Env, path: string, maxPages = 20, perPage = 100): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await cfCall<T[]>(env, "GET", `${path}${path.includes("?") ? "&" : "?"}per_page=${perPage}&page=${page}`);
    const info = (r.raw as unknown as { result_info?: { total_pages?: number; count?: number; per_page?: number; total_count?: number } }).result_info;
    out.push(...(r.result ?? []));
    const totalPages = info?.total_pages ?? (info?.total_count !== undefined && info?.per_page ? Math.ceil(info.total_count / info.per_page) : 1);
    if (!r.result?.length || totalPages <= page) break;
  }
  return out;
}

// ---- names and zones -------------------------------------------------------------------------------------------------

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") throw new HttpError(400, "invalid_domain", "Enter a host name such as mail.example.com.");
  const name = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!HOST_RE.test(name)) throw new HttpError(400, "invalid_domain", "Enter a host name such as mail.example.com.");
  return name;
}

export interface Zone { id: string; name: string }

export async function listZones(env: Env): Promise<Zone[]> {
  const creds = await getCredentials(env);
  const out: Zone[] = [];
  for (let page = 1; out.length < MAX_ZONES; page++) {
    const r = await cfCall<{ id: string; name: string }[]>(env, "GET", `/zones?account.id=${encodeURIComponent(creds.accountId)}&status=active&per_page=50&page=${page}`, undefined, { creds });
    const info = (r.raw as unknown as { result_info?: { total_pages?: number } }).result_info;
    for (const z of r.result ?? []) out.push({ id: z.id, name: z.name.toLowerCase() });
    if (!r.result?.length || (info?.total_pages ?? 1) <= page) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The longest zone that is the name or one of its parents. */
export function zoneFor(zones: Zone[], name: string): Zone | null {
  let best: Zone | null = null;
  for (const z of zones) if ((name === z.name || name.endsWith("." + z.name)) && (!best || z.name.length > best.name.length)) best = z;
  return best;
}

// ---- records: required, existing, comparison -------------------------------------------------------------------------

/** TXT content as the zone returns it: quoted, and chunked (`"a" "b"`) past 255 bytes. */
const unquote = (s: string) => s.trim().replace(/"\s+"/g, "").replace(/^"(.*)"$/s, "$1").trim();
const norm = (s: string) => unquote(s).replace(/\.$/, "").toLowerCase();
type Kind = "mx" | "spf" | "dmarc" | "dkim" | "txt" | "other";
const kindOf = (r: { type: string; name: string; content: string }): Kind => {
  if (r.type === "MX") return "mx";
  if (r.type !== "TXT") return "other";
  const c = unquote(r.content);
  if (/^v=spf1\b/i.test(c)) return "spf";
  if (/^v=dmarc1\b/i.test(c)) return "dmarc";
  if (norm(r.name).includes("._domainkey.") || /^v=dkim1\b/i.test(c)) return "dkim";
  return "txt";
};
/** Content equality by kind: DKIM keys are case-sensitive (base64); SPF/DMARC tags and MX hosts are not. */
const sameContent = (a: DnsRecord, b: DnsRecord) => (kindOf(a) === "dkim" ? unquote(a.content).replace(/\s+/g, "") === unquote(b.content).replace(/\s+/g, "") : norm(a.content) === norm(b.content));
const sameRecord = (a: DnsRecord, b: DnsRecord) => a.type === b.type && norm(a.name) === norm(b.name) && sameContent(a, b) && (a.type !== "MX" || (a.priority ?? null) === (b.priority ?? null));
const isDmarc = (r: { name: string }) => norm(r.name).startsWith("_dmarc.");
/** The policy tag itself (`p`, not `sp`), at the start or after a `;`: one expression for both the test and the rewrite. */
const DMARC_REJECT = /(^|;\s*)p\s*=\s*reject\b/i;
const dmarcNone = (content: string) => content.replace(DMARC_REJECT, "$1p=none");
/** TXT content as Cloudflare writes it, in one quoted string: unquoted, its dashboard flags the record with a warning. */
const quotedTxt = (content: string) => `"${unquote(content).replace(/"/g, "")}"`;
const isCfMx = (content: string) => /mx\.cloudflare\.net$/i.test(norm(content));

interface ZoneRecord extends DnsRecord { id: string; created_on?: string }

async function existingRecords(env: Env, zoneId: string, names: string[]): Promise<ZoneRecord[]> {
  const out: ZoneRecord[] = [];
  for (const name of [...new Set(names.map(norm))]) {
    const r = await cfCall<ZoneRecord[]>(env, "GET", `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
    for (const x of r.result ?? []) out.push({ id: x.id, type: x.type, name: x.name, content: x.content, priority: x.priority, created_on: x.created_on });
  }
  return out;
}

/** The required record a zone record satisfies (the owner's DMARC policy choice counts), or null. */
function satisfies(x: ZoneRecord, required: DnsRecord[], dmarc: "reject" | "none"): DnsRecord | null {
  for (const r of required) {
    if (sameRecord(r, x)) return r;
    if (isDmarc(r) && dmarc === "none" && sameRecord({ ...r, content: dmarcNone(r.content) }, x)) return r;
  }
  return null;
}

/** The comparison table (screen 5.2): one row per required record, what exists under that name of the same kind, and the action. */
export function compare(required: DnsRecord[], existing: ZoneRecord[], own: Pick<Owned, "records"> & Partial<Owned>, dmarc: "reject" | "none"): RecordView[] {
  return required.map((r) => {
    const want: DnsRecord = isDmarc(r) && dmarc === "none" ? { ...r, content: dmarcNone(r.content) } : r;
    const kind = kindOf(r);
    const same = existing.filter((e) => e.type === r.type && norm(e.name) === norm(r.name) && (r.type !== "TXT" || kindOf(e) === kind));
    // The policy counts: with p=none chosen, an existing p=reject is "differs", not "identical".
    const match = same.find((e) => sameRecord(want, e));
    const view: RecordView = { type: r.type, name: r.name, value: want.content, existing: null, action: "add" };
    if (r.priority !== undefined) view.priority = r.priority;
    if (match) { view.existing = unquote(match.content); view.action = own.records.includes(match.id) ? "added" : "identical"; return view; }
    if (r.type === "MX") {
      // Same host with another priority is a conflict; other hosts only when none of Cloudflare's are there.
      const host = same.find((e) => norm(e.content) === norm(r.content));
      if (host) { view.existing = `${unquote(host.content)} (priority ${host.priority ?? "?"})`; view.action = "differs"; if (own.records.includes(host.id)) view.owned = true; }
      else if (same.length && !same.some((e) => isCfMx(e.content))) { view.existing = unquote(same[0].content); view.action = "differs"; if (own.records.includes(same[0].id)) view.owned = true; }
      return view;
    }
    const other = same.find((e) => !sameRecord(want, e));
    if (other) { view.existing = unquote(other.content); view.action = "differs"; if (own.records.includes(other.id)) view.owned = true; }
    return view;
  });
}

/** Attach Cloudflare's verification to each row (dns/status). */
export function withStatus(records: RecordView[], st: DnsStatus | null, drift_since: string | null): RecordView[] {
  if (!st) return records;
  const errors = st.errors ?? [];
  const rowFor = (code: string, r: RecordView) => {
    const [part] = code.split(".");
    if (part === "mx") return r.type === "MX";
    if (part === "spf") return r.type === "TXT" && /^v=spf1/i.test(unquote(r.value)); // Cloudflare's /dns values come quoted
    if (part === "dkim" || part === "domainkey") return r.type === "TXT" && r.name.includes("._domainkey.");
    if (part === "dmarc") return isDmarc(r);
    return true;
  };
  return records.map((r) => {
    const errs = errors.filter((e) => rowFor(e.code, r));
    if (!errs.length) return { ...r, verification: { status: st.status === "ready" || st.status === "misconfigured" || st.status === "unlocked" ? "ready" : "pending" } };
    const e = errs[0];
    const soft = e.code.endsWith(".missing");
    const reason = `${e.code}${e.existing ? `: found ${e.existing.type} ${e.existing.content}` : ""}${e.conflicting_subdomain ? `: conflicts with ${e.conflicting_subdomain}` : ""}`;
    return { ...r, verification: { status: soft ? "pending" : "failed", reason, ...(drift_since ? { drift_since } : {}) } };
  });
}

export function summarizeErrors(st: DnsStatus): string {
  if (st.status === "ready") return "";
  const errors = st.errors ?? [];
  if (!errors.length) return `DNS ${st.status}`;
  return errors.map((e) => e.code).join(", ");
}

// ---- rows ------------------------------------------------------------------------------------------------------------

export async function loadRow(env: Env, id: string): Promise<DomainRow> {
  const r = await env.DB.prepare("SELECT * FROM domains WHERE id = ?1").bind(id).first<DomainRow>();
  if (!r) throw new HttpError(404, "not_found", "No such domain.");
  return r;
}

async function grantedCount(env: Env, id: string): Promise<number> {
  const r = await env.DB.prepare("SELECT count(*) AS n FROM grants g JOIN apps a ON a.id = g.app_id WHERE g.domain_id = ?1 AND a.is_system = 0 AND a.archived_at IS NULL").bind(id).first<{ n: number }>();
  return r?.n ?? 0;
}

export function view(r: DomainRow, apps_granted: number): DomainView {
  const sendable = isSendable(r);
  const pending_reason = r.sending_state === "verified"
    ? (sendable ? null : r.drop_suppressed === 0 && r.sending_reason === DROP_DRIFT_REASON ? r.sending_reason : "suppression handling not confirmed yet")
    : r.sending_reason ?? (r.onboarding_stage === "created" ? "records not added yet" : null);
  return {
    id: r.id, name: r.name, zone: r.zone_name, zone_id: r.zone_id, sending: r.sending_state, receiving: r.receiving_state, stage: r.onboarding_stage,
    pending_reason, failed_error: r.onboarding_error, created_at: r.created_at, events_last_seen: r.events_last_seen_at, apps_granted, removed_at: r.removed_at, sendable,
    drop_suppressed: r.drop_suppressed === 1, drop_suppressed_confirmed_at: r.drop_suppressed_confirmed_at, preview_enabled: r.preview_enabled === 1, dmarc_policy: r.dmarc_policy, probe: r.probe_json ? probe(r) : null,
  };
}

export async function listDomainViews(env: Env): Promise<DomainView[]> {
  const rows = await env.DB.prepare(
    `SELECT d.*, (SELECT count(*) FROM grants g JOIN apps a ON a.id = g.app_id WHERE g.domain_id = d.id AND a.is_system = 0 AND a.archived_at IS NULL) AS apps_granted FROM domains d ORDER BY d.removed_at IS NOT NULL, d.name`,
  ).all<DomainRow & { apps_granted: number }>();
  return rows.results.map((r) => view(r, r.apps_granted));
}

export class StageConflict extends HttpError { constructor(msg = "Another run changed this domain in the meantime. Reload and try again.") { super(409, "stage_conflict", msg); } }

/**
 * The one UPDATE every stage uses. `expect` makes it compare-and-set on the stage (and the probe state) the caller read:
 * zero rows changed means another run moved the domain first, and the caller must not act on its stale view.
 * `unlock` releases the stage lock (the last write of a stage run does).
 */
async function write(env: Env, id: string, set: Record<string, unknown>, extra: D1PreparedStatement[] = [], opts: { expect?: { stage?: string; probe_json?: string | null }; unlock?: string | null } = {}) {
  const cols: Record<string, unknown> = { ...set, ...(opts.unlock ? { stage_lock_until: null, stage_lock_token: null } : {}) };
  const keys = Object.keys(cols);
  const binds: unknown[] = [id, ...keys.map((k) => cols[k]), nowIso()];
  let where = "id = ?1";
  const guarded = !!opts.expect || !!opts.unlock;
  if (guarded) where += " AND removed_at IS NULL"; // a removed row is never moved by a stage or probe run
  if (opts.expect?.stage !== undefined) { binds.push(opts.expect.stage); where += ` AND onboarding_stage = ?${binds.length}`; }
  if (opts.expect && "probe_json" in opts.expect) { binds.push(opts.expect.probe_json ?? ""); where += ` AND COALESCE(probe_json, '') = ?${binds.length}`; }
  if (opts.unlock) { binds.push(opts.unlock); where += ` AND stage_lock_token = ?${binds.length}`; } // only the run that holds the lock releases it
  const sql = `UPDATE domains SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")}, updated_at = ?${keys.length + 2} WHERE ${where}`;
  const res = await env.DB.batch([env.DB.prepare(sql).bind(...binds), ...extra]);
  if (guarded && res[0].meta.changes === 0) throw new StageConflict();
}

/**
 * Takes the per-domain lock for one run (stages, probes from the button, receiving changes, removal): the lease token, or
 * null when another run holds it or the stage is not what we read. The token is set on `r` so the run's writes can release
 * only its own lease (`write({unlock: r.stage_lock_token})`), never one a later run took after ours expired.
 */
async function claimStage(env: Env, r: DomainRow): Promise<string | null> {
  const now = nowIso();
  const token = newId("lk");
  const res = await env.DB.prepare(
    "UPDATE domains SET stage_lock_until = ?2, stage_lock_token = ?6 WHERE id = ?1 AND removed_at IS NULL AND onboarding_stage = ?3 AND COALESCE(onboarding_failed_stage, '') = ?4 AND (stage_lock_until IS NULL OR stage_lock_until < ?5)",
  ).bind(r.id, plusMs(now, STAGE_LOCK_MS), r.onboarding_stage, r.onboarding_failed_stage ?? "", now, token).run();
  if (res.meta.changes !== 1) return null;
  r.stage_lock_token = token;
  return token;
}
const unlock = (env: Env, id: string, token: string | null) => token ? env.DB.prepare("UPDATE domains SET stage_lock_until = NULL, stage_lock_token = NULL WHERE id = ?1 AND stage_lock_token = ?2").bind(id, token).run().catch(() => {}) : Promise.resolve();
const BUSY = () => new HttpError(409, "stage_running", "Another run of this domain is in progress. Reload in a moment.");

// ---- preview and create -------------------------------------------------------------------------------------------

export interface PreviewOut { name: string; zone: string | null; zone_found: boolean; records: RecordView[]; existing_id?: string }

export async function previewDomain(env: Env, rawName: unknown, dmarc: "reject" | "none" = "reject"): Promise<PreviewOut> {
  const name = normalizeName(rawName);
  const zone = zoneFor(await listZones(env), name);
  if (!zone) return { name, zone: null, zone_found: false, records: [] };
  const existing = await env.DB.prepare("SELECT id FROM domains WHERE name = ?1 AND removed_at IS NULL").bind(name).first<{ id: string }>();
  const prev = await cfCall<DnsStatus>(env, "POST", `/zones/${zone.id}/email/sending/subdomains/preview`, { name });
  const required = prev.result?.records ?? [];
  const have = await existingRecords(env, zone.id, required.map((r) => r.name));
  return { name, zone: zone.name, zone_found: true, records: compare(required, have, OWNED_DEFAULT, dmarc), ...(existing ? { existing_id: existing.id } : {}) };
}

/**
 * Create: the row first (so a crash leaves a visible domain at stage `created` that resumes), then the sending domain
 * at Cloudflare. A removed row of the same name is reused and keeps what it still owned.
 */
export async function createDomain(env: Env, input: { name: unknown; dmarc?: unknown }, actor: Actor): Promise<{ domain: DomainView; records: RecordView[]; failed: { key: string; error: string } | null }> {
  const name = normalizeName(input.name);
  const dmarc: "reject" | "none" = input.dmarc === "none" ? "none" : "reject";
  if (input.dmarc !== undefined && input.dmarc !== "none" && input.dmarc !== "reject") throw new HttpError(400, "invalid_parameter", "dmarc must be reject or none.");
  const zone = zoneFor(await listZones(env), name);
  if (!zone) throw new HttpError(400, "zone_not_found", `${name} is not in a zone of this Cloudflare account. v1 onboards zones on the account only.`);
  const live = await env.DB.prepare("SELECT id FROM domains WHERE name = ?1 AND removed_at IS NULL").bind(name).first<{ id: string }>();
  if (live) throw new HttpError(409, "domain_exists", `${name} is already added (${live.id}).`);
  const removed = await env.DB.prepare("SELECT * FROM domains WHERE name = ?1 AND removed_at IS NOT NULL").bind(name).first<DomainRow>();
  // What a removed row still owns (a removal that could not delete everything) carries over.
  const prev = removed ? owned(removed) : OWNED_DEFAULT;
  const own: Owned = { ...OWNED_DEFAULT, records: prev.records, routing_records: prev.routing_records, routing_zone_records: prev.routing_zone_records, routing_pending: prev.routing_pending, subscription: prev.subscription, routing_enabled_by_us: prev.routing_enabled_by_us, routing_zone_by_us: prev.routing_zone_by_us, catch_all_by_us: prev.catch_all_by_us, catch_all_prev: prev.catch_all_prev, subdomain: prev.subdomain };
  const now = nowIso();
  const id = removed?.id ?? newId("dom");
  const cols = {
    zone_id: zone.id, zone_name: zone.name, name, cf_subdomain_id: removed?.cf_subdomain_id ?? null, onboarding_stage: "created", onboarding_error: null, onboarding_failed_stage: null, dmarc_policy: dmarc, probe_json: null, stage_lock_until: null,
    sending_state: "pending", sending_reason: null, dns_json: JSON.stringify({ records: [], status: null, checked_at: null, verified_at: null, drift_since: null } satisfies DnsJson), drop_suppressed: 0, drop_suppressed_confirmed_at: null,
    preview_enabled: 1, receiving_state: "off", receiving_reason: null, receiving_default: "forward_owner", event_subscription_id: removed?.event_subscription_id ?? null, subscription_ok_at: null, events_last_seen_at: null,
    owned_json: JSON.stringify(own), last_checked_at: now, removed_at: null,
  };
  const keys = Object.keys(cols);
  const stmt = removed
    ? env.DB.prepare(`UPDATE domains SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")}, updated_at = ?${keys.length + 2} WHERE id = ?1 AND removed_at IS NOT NULL`).bind(id, ...keys.map((k) => (cols as Record<string, unknown>)[k]), now)
    : env.DB.prepare(`INSERT INTO domains (id, ${keys.join(", ")}, created_at, updated_at) VALUES (?1, ${keys.map((_, i) => `?${i + 2}`).join(", ")}, ?${keys.length + 2}, ?${keys.length + 2})`).bind(id, ...keys.map((k) => (cols as Record<string, unknown>)[k]), now);
  await env.DB.batch([stmt, auditStatement(env, actor.sub, "domain.create", id, { name, zone: zone.name, dmarc, reused_row: !!removed }, actor.ip)]);
  // Stage "created": the sending domain at Cloudflare. A failure parks the new row rather than losing it.
  const o = await runStage(env, id, actor, "created");
  return { domain: o.domain, records: o.records, failed: o.failed };
}

/** Stage created: create the sending domain at Cloudflare, or adopt one that already exists under that name. */
async function createSub(env: Env, r: DomainRow, actor: Actor | null) {
  const own = owned(r);
  let sub: { tag: string; drop_suppressed_recipients?: boolean; preview_enabled?: boolean } | null = null;
  let adopted = false;
  if (r.cf_subdomain_id) {
    // A previous run created or adopted it already; re-read.
    const list = await cfCall<{ tag: string; name: string; drop_suppressed_recipients?: boolean; preview_enabled?: boolean }[]>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains`);
    sub = (list.result ?? []).find((s) => s.tag === r.cf_subdomain_id) ?? null;
  }
  if (!sub) {
    // Cloudflare writes the domain's DNS records itself when it creates the sending domain, DMARC p=reject among them
    //. What is under _dmarc before the call is the owner's; a DMARC record that appears with it is Cloudflare's.
    // A snapshot from an earlier run means that run's create call may have gone through (its answer lost): kept.
    // One taken now is dropped if Cloudflare refuses the call, since then nothing new under _dmarc is Ownsend's.
    const snapNow = r.dmarc_policy === "none" && !own.dmarc_before;
    if (snapNow) {
      own.dmarc_before = (await existingRecords(env, r.zone_id, [`_dmarc.${r.name}`])).map((x) => x.id);
      await write(env, r.id, { owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } });
    }
    try {
      sub = (await cfCall<{ tag: string; drop_suppressed_recipients?: boolean; preview_enabled?: boolean }>(env, "POST", `/zones/${r.zone_id}/email/sending/subdomains`, { name: r.name })).result;
      own.subdomain = true;
    } catch (e) {
      if (!(e instanceof CfError) || e.status >= 500) throw e; // the call may have gone through: the snapshot stays
      if (snapNow) { own.dmarc_before = null; await write(env, r.id, { owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } }); }
      const list = await cfCall<{ tag: string; name: string; drop_suppressed_recipients?: boolean; preview_enabled?: boolean }[]>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains`);
      const found = (list.result ?? []).find((s) => s.name.toLowerCase() === r.name);
      if (!found) throw new HttpError(400, "provider_refused", describe(e));
      // Ours only if a previous life of this row created exactly this one.
      own.subdomain = own.subdomain && found.tag === r.cf_subdomain_id;
      sub = found; adopted = !own.subdomain;
    }
  }
  const required = (await cfCall<DnsRecord[]>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains/${sub.tag}/dns`)).result ?? [];
  const have = await existingRecords(env, r.zone_id, required.map((x) => x.name));
  own.records = own.records.filter((id) => have.some((h) => h.id === id)); // still there?
  // Cloudflare's DMARC is already there: set it to p=none now, so the first table shows what the owner chose.
  if (r.dmarc_policy === "none") await adoptCfDmarc(env, r, own, have);
  const records = compare(required, have, own, r.dmarc_policy);
  const now = nowIso();
  await write(env, r.id, {
    cf_subdomain_id: sub.tag, drop_suppressed: sub.drop_suppressed_recipients ? 1 : 0, preview_enabled: sub.preview_enabled === false ? 0 : 1,
    dns_json: JSON.stringify({ records, status: null, checked_at: now, verified_at: null, drift_since: null } satisfies DnsJson), owned_json: JSON.stringify(own),
    onboarding_stage: "created", onboarding_error: null, onboarding_failed_stage: null, sending_state: "pending", sending_reason: null,
  }, actor && adopted ? [auditStatement(env, actor.sub, "domain.adopt", r.id, { name: r.name, subdomain: sub.tag }, actor.ip)] : [], { expect: { stage: r.onboarding_stage }, unlock: r.stage_lock_token });
}

// ---- stages ------------------------------------------------------------------------------------------------------------

export interface StageOut { domain: DomainView; records: RecordView[]; stages: typeof STAGES; failed: { key: string; error: string } | null; pending: { key: "drop_confirmed"; tries: number; max_tries: number; last: string; retry_in_s: number; note: string } | null }

/** The probe is still being retried by the queue: not a failure, and not something to re-run by hand. Cloudflare usually refuses sends from a sending domain for its first minute. */
function pendingProbe(r: DomainRow) {
  if (r.onboarding_stage !== "drop_set" || !r.probe_json) return null;
  let p: { tries?: number; last?: string; confirmed_at?: string; at?: string };
  try { p = JSON.parse(r.probe_json); } catch { return null; }
  if (p.confirmed_at || !p.tries) return null;
  return { key: "drop_confirmed" as const, tries: p.tries, max_tries: PROBE_MAX_TRIES, last: p.last ?? "", last_at: p.at ?? null, retry_in_s: PROBE_RETRY_S, note: `The confirmation send is retried automatically every ${PROBE_RETRY_S} s, up to ${PROBE_MAX_TRIES} times: Cloudflare often refuses mail from a sending domain in its first minute. Check the domain again in a minute rather than re-running the stage.` };
}

async function out(env: Env, id: string): Promise<StageOut> {
  const r = await loadRow(env, id);
  return { domain: view(r, await grantedCount(env, id)), records: dns(r).records, stages: STAGES, pending: pendingProbe(r), failed: r.onboarding_stage === "failed" ? { key: r.onboarding_failed_stage ?? "created", error: r.onboarding_error ?? "" } : null };
}

/** The stage to run next: creation when the Cloudflare side is missing; after a failure, the failed one again; else the one after the last completed. */
export function nextStage(r: DomainRow): Stage | null {
  if (!r.cf_subdomain_id && r.onboarding_stage !== "failed") return "created";
  if (r.onboarding_stage === "failed") return r.onboarding_failed_stage === "remove" ? null : ((r.onboarding_failed_stage as Stage) ?? "created");
  const i = stageIndex(r.onboarding_stage);
  return i >= 0 && i < ORDER.length - 1 ? ORDER[i + 1] : null;
}

/**
 * Runs one stage (POST /api/domains/:id/stage) under the domain's stage lock. A failure parks the domain in `failed`
 * with the stage and the error; a concurrent run (lock held, or the stage moved under us) changes nothing and answers
 * with the current state.
 */
export async function runStage(env: Env, id: string, actor: Actor | null, force?: Stage): Promise<StageOut> {
  const r = await loadRow(env, id);
  if (r.removed_at) throw new HttpError(409, "domain_removed", "This domain was removed.");
  const target = force ?? nextStage(r);
  if (!target) return out(env, id);
  const token = await claimStage(env, r);
  if (!token) throw BUSY();
  const who = actor?.sub ?? "system"; const ip = actor?.ip ?? "";
  let probeResult: string | null = null;
  try {
    switch (target) {
      case "created": await createSub(env, r, actor); break;
      case "records_added": await addRecords(env, r); break;
      case "dns_ready": await verify(env, r, true); break;
      case "drop_set": await setDrop(env, r); break;
      case "drop_confirmed": probeResult = await runProbe(env, id, { fromQueue: false, locked: true }); break;
      case "subscribed": await subscribe(env, r); break;
      case "done": await finish(env, r); break;
      default: break;
    }
    const ok = target === "drop_confirmed" ? probeResult === "confirmed" : true;
    await env.DB.batch([auditStatement(env, who, "domain.stage", id, { stage: target, ok, ...(probeResult ? { probe: probeResult } : {}) }, ip)]);
    // A stage that succeeds after a failure: the onboarding alert is stale now, not at the next sync.
    if (ok) await resolveAlert(env, "domain_failed", id);
  } catch (e) {
    if (e instanceof StageConflict) { await unlock(env, id, token); return out(env, id); }
    const error = describe(e);
    try {
      await write(env, id, { onboarding_stage: "failed", onboarding_failed_stage: target, onboarding_error: error }, [auditStatement(env, who, "domain.stage", id, { stage: target, ok: false, error }, ip)], { expect: { stage: r.onboarding_stage }, unlock: token });
    } catch (e2) { if (!(e2 instanceof StageConflict)) throw e2; await unlock(env, id, token); }
  } finally { await unlock(env, id, token); }
  return out(env, id);
}

/**
 * p=none chosen. The one DMARC record that appeared with the sending domain is Cloudflare's: it becomes Ownsend's
 * (claimed and written first, so removal deletes it; Cloudflare would leave it). Then any p=reject DMARC Ownsend owns
 * is set to p=none: this also finishes a run that stopped between the claim and the edit. The owner's records are never edited.
 */
async function adoptCfDmarc(env: Env, r: DomainRow, own: Owned, before: ZoneRecord[]) {
  if (own.dmarc_before) {
    const made = before.filter((x) => isDmarc(x) && kindOf(x) === "dmarc" && !own.dmarc_before!.includes(x.id) && !own.records.includes(x.id));
    if (made.length === 1) own.records.push(made[0].id); // more than one: Ownsend cannot tell which, so it claims none
    own.dmarc_before = null;
    await write(env, r.id, { owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } });
  }
  for (const x of before) {
    if (!own.records.includes(x.id) || !isDmarc(x) || kindOf(x) !== "dmarc" || !DMARC_REJECT.test(unquote(x.content))) continue;
    const content = quotedTxt(dmarcNone(unquote(x.content)));
    await cfCall(env, "PATCH", `/zones/${r.zone_id}/dns_records/${x.id}`, { type: "TXT", name: x.name, content, comment: "Set to p=none by Ownsend" });
    x.content = content;
  }
}

/** A zone record under a required name that is not in `knownBefore` and satisfies a required record is Ownsend's. */
function claimNew(own: Owned, after: ZoneRecord[], knownBefore: string[], required: DnsRecord[], dmarc: "reject" | "none") {
  const before = new Set(knownBefore);
  for (const x of after) if (!before.has(x.id) && !own.records.includes(x.id) && satisfies(x, required, dmarc)) own.records.push(x.id);
}

/**
 * Stage records_added: add what is missing through Cloudflare's fix call, our DMARC p=none when chosen, and record the
 * ids of what we created. Intent (`fix_before`) is written before the fix call, so a crash after it still lets the next
 * run tell Ownsend's records from the owner's.
 */
async function addRecords(env: Env, r: DomainRow) {
  const own = owned(r);
  const required = (await cfCall<DnsRecord[]>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}/dns`)).result ?? [];
  const before = await existingRecords(env, r.zone_id, required.map((x) => x.name));
  if (own.fix_before) { claimNew(own, before, own.fix_before, required, r.dmarc_policy); own.fix_before = null; }
  own.records = own.records.filter((id) => before.some((b) => b.id === id));
  if (r.dmarc_policy === "none") await adoptCfDmarc(env, r, own, before);
  let rows = compare(required, before, own, r.dmarc_policy);
  const dm = required.find(isDmarc);
  const dmRow = rows.find(isDmarc);
  if (dm && dmRow?.action === "add" && r.dmarc_policy === "none") {
    // Amendment A4: the owner chose p=none; Ownsend creates that record itself, so it is in owned_json, written at once.
    const created = await cfCall<{ id: string }>(env, "POST", `/zones/${r.zone_id}/dns_records`, { type: "TXT", name: dm.name, content: quotedTxt(dmarcNone(dm.content)), ttl: 1, comment: "Added by Ownsend" });
    own.records.push(created.result.id);
    await write(env, r.id, { owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } });
    before.push({ id: created.result.id, type: "TXT", name: dm.name, content: quotedTxt(dmarcNone(dm.content)) });
    rows = compare(required, before, own, r.dmarc_policy);
  }
  const stillMissing = rows.filter((x) => x.action === "add" && !(isDmarc(x) && r.dmarc_policy === "none"));
  let status: DnsStatus | null = null;
  if (stillMissing.length) {
    own.fix_before = before.map((x) => x.id);
    await write(env, r.id, { owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } });
    try {
      status = (await cfCall<DnsStatus>(env, "POST", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}/dns`)).result ?? null;
    } catch (e) {
      const error = describe(e);
      rows = rows.map((x) => (x.action === "add" ? { ...x, action: "failed", error } : x));
      // fix_before stays: the call may have partly succeeded.
      await write(env, r.id, { dns_json: JSON.stringify({ ...dns(r), records: rows, checked_at: nowIso() }), owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } });
      throw e;
    }
  }
  const after = await existingRecords(env, r.zone_id, required.map((x) => x.name));
  claimNew(own, after, own.fix_before ?? before.map((x) => x.id), required, r.dmarc_policy);
  own.fix_before = null;
  rows = compare(required, after, own, r.dmarc_policy);
  if (!status || !status.status) status = (await cfCall<DnsStatus>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}/dns/status`)).result;
  const now = nowIso();
  const d = dns(r);
  const ready = status?.status === "ready";
  await write(env, r.id, {
    onboarding_stage: ready ? "dns_ready" : "records_added", onboarding_error: null, onboarding_failed_stage: null, owned_json: JSON.stringify(own),
    dns_json: JSON.stringify({ ...d, records: withStatus(rows, status, null), status: status?.status ?? null, checked_at: now, verified_at: ready ? now : d.verified_at }),
    sending_state: ready ? "verified" : "pending", sending_reason: ready ? null : status ? summarizeErrors(status) : "waiting for DNS", last_checked_at: now,
  }, [], { expect: { stage: r.onboarding_stage }, unlock: r.stage_lock_token });
}

/** Stage dns_ready, and every re-check: reads dns/status; verified when ready, pending with the reason otherwise; drift is dated. */
export async function verify(env: Env, r: DomainRow, asStage: boolean): Promise<DnsStatus> {
  const status = (await cfCall<DnsStatus>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}/dns/status`)).result;
  if (!status || !status.status) throw new HttpError(502, "provider_error", "Cloudflare returned no DNS status.");
  const required = status.records?.length ? status.records : (await cfCall<DnsRecord[]>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}/dns`)).result ?? [];
  const have = await existingRecords(env, r.zone_id, required.map((x) => x.name));
  const own = owned(r);
  const d = dns(r);
  const now = nowIso();
  const ready = status.status === "ready";
  const wasVerified = r.sending_state === "verified";
  const drift = !ready && d.verified_at ? d.drift_since ?? now : null;
  // The drop-flag drift reason (sync) is about sendability, not DNS: a ready DNS does not clear it.
  const keepReason = ready && r.drop_suppressed === 0 && r.sending_reason === DROP_DRIFT_REASON;
  const set: Record<string, unknown> = {
    dns_json: JSON.stringify({ ...d, records: withStatus(compare(required, have, own, r.dmarc_policy), status, drift), status: status.status, checked_at: now, verified_at: ready ? (d.verified_at && wasVerified ? d.verified_at : now) : d.verified_at, drift_since: drift }),
    sending_state: ready ? "verified" : "pending", sending_reason: ready ? (keepReason ? r.sending_reason : null) : `${drift ? "was ready, now failing: " : ""}${summarizeErrors(status)}`, last_checked_at: now,
  };
  const parkedHere = r.onboarding_stage === "failed" && r.onboarding_failed_stage === "dns_ready";
  if (asStage && (r.onboarding_stage === "records_added" || parkedHere)) {
    // Ready moves on; not ready is not a failure: back to records_added, waiting for DNS.
    set.onboarding_stage = ready ? "dns_ready" : "records_added"; set.onboarding_error = null; set.onboarding_failed_stage = null;
  }
  await write(env, r.id, set, [], asStage ? { expect: { stage: r.onboarding_stage }, unlock: r.stage_lock_token } : {});
  return status;
}

/** Stage drop_set: turn on drop_suppressed_recipients, make sure the probe address is suppressed, queue the probe. */
async function setDrop(env: Env, r: DomainRow) {
  await cfCall(env, "PATCH", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}`, { drop_suppressed_recipients: true });
  await ensureProbeSuppression(env, r.name);
  await write(env, r.id, { drop_suppressed: 1, drop_suppressed_confirmed_at: null, onboarding_stage: "drop_set", onboarding_error: null, onboarding_failed_stage: null, probe_json: JSON.stringify({ tries: 0, next_try: 1 }), ...(r.sending_reason === DROP_DRIFT_REASON ? { sending_reason: null } : {}) }, [], { expect: { stage: r.onboarding_stage }, unlock: r.stage_lock_token });
  await enqueueProbe(env, r.id, 1);
}

async function enqueueProbe(env: Env, id: string, tryNo: number, delay = PROBE_RETRY_S) {
  try { await env.JOBS.send({ kind: "domain.probe", domain_id: id, try: tryNo }, { delaySeconds: delay }); return true; } catch (e) { console.warn("probe enqueue failed", describe(e)); return false; }
}

/** Sync's recovery for a lost probe message: a domain at drop_set with no probe activity for a while gets the next try queued. */
export async function requeueStaleProbe(env: Env, r: DomainRow): Promise<boolean> {
  if (r.removed_at || r.onboarding_stage !== "drop_set") return false;
  const p = probe(r);
  if (p.tries >= PROBE_MAX_TRIES || Date.parse(r.updated_at) > Date.now() - PROBE_STALE_MS) return false;
  const next = p.tries + 1;
  // A claim left at "sending" this long is a crashed run: marked lost so the next try takes over.
  try { await write(env, r.id, { probe_json: JSON.stringify({ ...p, last: p.last === "sending" ? "lost (run did not finish)" : p.last, next_try: next }) }, [], { expect: { probe_json: r.probe_json } }); } catch (e) { if (e instanceof StageConflict) return false; throw e; }
  return enqueueProbe(env, r.id, next, 1);
}

export const probeAddress = (domain: string) => `${PROBE_LOCAL}@${domain}`;

/** Removing a domain takes its probe entry off the account's suppression list (Ownsend put it there), and out of the cache. */
async function removeProbeSuppression(env: Env, domain: string) {
  const email = probeAddress(domain);
  const list = await cfCall<{ id: string; email: string; scope?: { type?: string } }[]>(env, "GET", `/accounts/{account_id}/email/sending/suppressions?email=${encodeURIComponent(email)}&scope_type=account&per_page=10`);
  for (const s of list.result ?? []) {
    if (s.email.toLowerCase() !== email || (s.scope?.type ?? "account") !== "account") continue;
    try { await cfCall(env, "DELETE", `/accounts/{account_id}/email/sending/suppressions/${encodeURIComponent(s.id)}`); } catch (e) { if (!(e instanceof CfError && e.status === 404)) throw e; }
  }
  // A tombstone, as when the owner removes an entry: a sync that read Cloudflare just before must not bring it back.
  const now = nowIso();
  await env.DB.prepare("UPDATE suppressions SET misses = 2, expires_at = ?2, synced_at = ?2 WHERE address_norm = ?1 AND scope = 'account'").bind(email, now).run();
}

/** The probe address must be on the account suppression list (spec §3.2); created when missing, mirrored in the cache. */
export async function ensureProbeSuppression(env: Env, domain: string): Promise<{ created: boolean }> {
  const email = probeAddress(domain);
  const list = await cfCall<{ id: string; email: string; scope?: { type?: string } }[]>(env, "GET", `/accounts/{account_id}/email/sending/suppressions?email=${encodeURIComponent(email)}&scope_type=account&per_page=10`);
  let cfId = (list.result ?? []).find((s) => s.email.toLowerCase() === email && (s.scope?.type ?? "account") === "account")?.id ?? null;
  let created = false;
  if (!cfId) {
    const made = await cfCall<{ id: string }>(env, "POST", `/accounts/{account_id}/email/sending/suppressions`, { email, scope: { type: "account" }, note: "courier_probe" });
    cfId = made.result.id; created = true;
  }
  const now = nowIso();
  await env.DB.prepare(
    "INSERT INTO suppressions (address_norm, scope, reason, source, cf_id, expires_at, read_only, synced_at, created_at) VALUES (?1, 'account', 'courier_probe', 'courier', ?2, NULL, 0, ?3, ?3) ON CONFLICT (address_norm, scope) DO UPDATE SET cf_id = excluded.cf_id, reason = 'courier_probe', source = 'courier', synced_at = excluded.synced_at, misses = 0, expires_at = NULL",
  ).bind(email, cfId, now).run();
  return { created };
}

export const probeOwner = async (env: Env): Promise<string | null> => {
  const s = await env.DB.prepare("SELECT alert_to, owner_email FROM settings WHERE id = 1").first<{ alert_to: string | null; owner_email: string | null }>();
  return s?.alert_to || s?.owner_email || null;
};

/**
 * The drop-suppressed probe (spec §3.2): a real send through the system app to the owner and the suppressed probe address.
 * Confirmed when the owner is queued/delivered and the probe address comes back in suppressed_recipients. Recorded as an
 * attempt so it is in the log. The try is **claimed** (compare-and-set on probe_json) before the send, so a duplicate
 * queue message or a click racing the queue never sends twice. From the queue, failures re-enqueue up to PROBE_MAX_TRIES;
 * from the stage button, one try (the queue chain goes on from where the click left it).
 */
export async function runProbe(env: Env, id: string, opts: { fromQueue: boolean; tryNo?: number; locked?: boolean }): Promise<"confirmed" | "retry" | "failed" | "skipped"> {
  const r = await loadRow(env, id);
  const parkedHere = r.onboarding_stage === "failed" && r.onboarding_failed_stage === "drop_confirmed";
  if (r.removed_at || (r.onboarding_stage !== "drop_set" && !parkedHere)) return "skipped";
  const p = probe(r);
  if (p.last === "sending" && Date.parse(r.updated_at) > Date.now() - PROBE_STALE_MS) {
    // A try is in flight (claimed, not yet recorded): never touch its claim. The queue looks again in a while; the button
    // answers with the current state. A claim older than PROBE_STALE_MS is a crashed run and is taken over below.
    if (opts.fromQueue) { await enqueueProbe(env, id, opts.tryNo ?? p.tries + 1); return "skipped"; }
    throw new StageConflict("A probe is in flight for this domain. Reload in a moment.");
  }
  if (opts.fromQueue && opts.tryNo !== undefined && opts.tryNo <= p.tries) {
    // A replayed message, or a try the button already ran: keep the chain alive if nothing later is queued.
    if (r.onboarding_stage === "drop_set" && p.last !== "sending" && p.tries < PROBE_MAX_TRIES && (p.next_try ?? 0) <= p.tries) {
      try { await write(env, id, { probe_json: JSON.stringify({ ...p, next_try: p.tries + 1, at: nowIso() }) }, [], { expect: { probe_json: r.probe_json } }); await enqueueProbe(env, id, p.tries + 1); } catch (e) { if (!(e instanceof StageConflict)) throw e; }
    }
    return "skipped";
  }
  if (opts.fromQueue && !opts.locked) {
    // The button holds the lock while it probes; wait a turn rather than send alongside it.
    const now = nowIso();
    if (r.stage_lock_until && r.stage_lock_until > now) { await enqueueProbe(env, id, opts.tryNo ?? p.tries + 1); return "skipped"; }
  }
  const owner = await probeOwner(env);
  if (!owner) throw new HttpError(409, "no_owner_address", "No owner address to probe with: set alert_to in Settings.");
  const tries = p.tries + 1;
  const claim: ProbeJson = { tries, last: "sending", next_try: Math.max(p.next_try ?? 0, tries) };
  const claimJson = JSON.stringify(claim);
  try { await write(env, id, { probe_json: claimJson }, [], { expect: { probe_json: r.probe_json } }); } catch (e) {
    if (e instanceof StageConflict) { if (opts.fromQueue) return "skipped"; throw e; } // the button run reports the current state
    throw e;
  }
  const probeTo = probeAddress(r.name);
  const now = nowIso();
  const aid = attemptId();
  const from = `courier@${r.name}`;
  // The system app's own name (ownsend, or courier where an app of the install took ownsend): the label every system send carries.
  const sysName = (await env.DB.prepare("SELECT name FROM apps WHERE id = ?1").bind(SYSTEM_APP_ID).first<{ name: string }>())?.name ?? "ownsend";
  const subject = `Ownsend: suppression check for ${r.name}`;
  let result: SendResult | null = null; let last: string;
  let state: "sent" | "partial" | "failed" | "unknown" = "unknown"; let cfCode: string | null = null; let responseJson: string | null = null;
  let confirmed = false; let planRestricted = false;
  try {
    const res = await cfCall<SendResult>(env, "POST", "/accounts/{account_id}/email/sending/send", {
      from: { address: from, name: "Ownsend" }, to: [{ address: owner }, { address: probeTo }], subject,
      text: `Ownsend checked that ${r.name} drops suppressed recipients. Nothing to do: this message confirms the setting on your side. Probe ${tries} of ${PROBE_MAX_TRIES}.`,
      headers: { "X-Ownsend-Id": aid, "X-Ownsend-App": sysName },
    });
    result = res.result; responseJson = JSON.stringify(res.raw).slice(0, 16384);
    const ok = (result.queued ?? []).concat(result.delivered ?? []).map((x) => x.toLowerCase());
    const sup = (result.suppressed_recipients ?? []).map((x) => x.toLowerCase());
    confirmed = ok.includes(owner.toLowerCase()) && sup.includes(probeTo);
    state = sup.length ? "partial" : "sent";
    last = confirmed ? "confirmed" : `owner ${ok.includes(owner.toLowerCase()) ? "queued" : "not queued"}, probe ${sup.includes(probeTo) ? "suppressed" : "not in suppressed_recipients"}`;
  } catch (e) {
    // Only Cloudflare's answer is a probe outcome; anything else (storage, a bug) propagates with the try claimed.
    if (!(e instanceof CfError) && !(e instanceof CfTransportError)) throw e;
    last = describe(e);
    if (e instanceof CfError) { state = e.status >= 500 ? "unknown" : "failed"; cfCode = e.code !== null ? String(e.code) : null; responseJson = e.bodyText.slice(0, 16384); planRestricted = e.code === PLAN_RESTRICTED; }
  }
  await recordProbeAttempt(env, { aid, r, from, subject, owner, probeTo, now, state, result, responseJson, reason: result ? null : last, cfCode });
  const expect = { probe_json: claimJson };
  if (confirmed) {
    await write(env, r.id, { drop_suppressed_confirmed_at: now, onboarding_stage: "drop_confirmed", onboarding_error: null, onboarding_failed_stage: null, probe_json: JSON.stringify({ tries, last, confirmed_at: now }) }, [], { expect, unlock: opts.locked ? r.stage_lock_token : null });
    return "confirmed";
  }
  if (planRestricted) {
    // Retrying cannot help until the plan changes: park now with the reason; Retry after upgrading starts a fresh probe.
    await write(env, r.id, { onboarding_stage: "failed", onboarding_failed_stage: "drop_confirmed", onboarding_error: PLAN_RESTRICTED_TEXT, probe_json: JSON.stringify({ tries, last }) }, [], { expect, unlock: opts.locked ? r.stage_lock_token : null });
    return "failed";
  }
  if (tries >= PROBE_MAX_TRIES) {
    await write(env, r.id, { onboarding_stage: "failed", onboarding_failed_stage: "drop_confirmed", onboarding_error: `Suppression handling not confirmed after ${tries} probes. Last: ${last}`, probe_json: JSON.stringify({ tries, last }) }, [], { expect, unlock: opts.locked ? r.stage_lock_token : null });
    return "failed";
  }
  const willQueue = opts.fromQueue;
  await write(env, r.id, { probe_json: JSON.stringify({ tries, last, next_try: willQueue ? tries + 1 : claim.next_try }) }, [], { expect, unlock: opts.locked ? r.stage_lock_token : null });
  if (willQueue) await enqueueProbe(env, r.id, tries + 1);
  return "retry";
}

async function recordProbeAttempt(env: Env, x: { aid: string; r: DomainRow; from: string; subject: string; owner: string; probeTo: string; now: string; state: string; result: SendResult | null; responseJson: string | null; reason: string | null; cfCode: string | null }) {
  const rec = (address: string) => {
    const norm = address.toLowerCase();
    const res = x.result;
    const named = res ? (["queued", "delivered", "permanent_bounces", "suppressed_recipients"] as const).find((k) => (res[k] ?? []).some((a) => a.toLowerCase() === norm)) : undefined;
    const st = named ? RESPONSE_STATUS[named] : { status: x.state === "failed" ? "failed" as const : "unknown" as const, terminal: x.state === "failed" };
    return { id: newId("rc"), address, norm, status: st.status, terminal: st.terminal ? 1 : 0, rank: RANK[st.status] };
  };
  const recs = [rec(x.owner), rec(x.probeTo)];
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO attempts (id, app_id, key_id, domain_id, from_addr, from_name, subject, recipient_count, charged, state, reason, cf_message_id, rfc_message_id, cf_error_code, response_json, request_ip, finished_at, created_at, updated_at)
       VALUES (?1, ?2, NULL, ?3, ?4, 'Ownsend', ?5, 2, ?6, ?7, ?8, ?9, ?9, ?10, ?11, 'probe', ?12, ?12, ?12)`,
    ).bind(x.aid, SYSTEM_APP_ID, x.r.id, x.from, x.subject, x.result ? (x.result.queued ?? []).length + (x.result.delivered ?? []).length : 0, x.state, x.reason, x.result?.message_id ?? null, x.cfCode, x.responseJson, x.now),
    ...recs.map((c) => env.DB.prepare(
      "INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, rank, last_event_at, reason, next_check_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'to', ?5, ?6, ?7, ?8, ?9, ?10, ?8, ?8)",
    ).bind(c.id, x.aid, c.address, c.norm, c.status, c.terminal, c.rank, x.now, c.status === "suppressed" ? "dropped by Cloudflare (probe)" : x.reason, c.terminal ? null : plusMs(x.now, RECHECK_MS))),
  ]);
}

interface Subscription { id: string; name?: string; enabled?: boolean | string; events?: string[]; source: { type: string; zone_id?: string; domain?: string } }
const truthy = (v: boolean | string | undefined) => v === true || v === "true";
export const subscriptionHealthy = (s: Subscription | undefined | null) => !!s && EVENT_TYPES.every((t) => (s.events ?? []).includes(t)) && (s.enabled === undefined || truthy(s.enabled));

export interface QueueRow { queue_id: string; queue_name: string; consumers?: { script?: string; script_name?: string; service?: string }[] }
/**
 * Ownsend's events queue. The deploy form prefixes resource names with the project's (`courier-acme-events`), so the
 * name alone is not enough: the queue this Worker consumes whose name ends in "events" (not a dead-letter queue), else
 * the template's name.
 */
export function pickEventsQueue(queues: QueueRow[], worker: string | string[]): QueueRow | undefined {
  const names = new Set((Array.isArray(worker) ? worker : [worker]).filter(Boolean));
  const mine = queues.filter((q) => (q.consumers ?? []).some((c) => names.has(c.script ?? c.script_name ?? c.service ?? "")) && /(^|-)events$/.test(q.queue_name));
  return mine.find((q) => q.queue_name === EVENTS_QUEUE) ?? mine[0] ?? queues.find((q) => q.queue_name === EVENTS_QUEUE);
}
/** The names this Worker may run under: the learnt one, the variable (the deploy form sets it to the project name) and the
 *  database's (the same prefix), so a Worker only ever opened on a custom domain still finds its queue. */
export async function ownNames(env: Env): Promise<string[]> {
  return [...new Set([await workerName(env), env.WORKER_NAME, env.D1_DATABASE_NAME].filter((x): x is string => !!x))];
}
async function eventsQueue(env: Env): Promise<QueueRow | undefined> {
  return pickEventsQueue(await cfPages<QueueRow>(env, `/accounts/{account_id}/queues`), await ownNames(env));
}

/** The account's subscriptions into Ownsend's events queue (all pages). Throws queue_missing when the queue is gone. */
export async function listEventSubscriptions(env: Env): Promise<Subscription[]> {
  const q = await eventsQueue(env);
  if (!q) throw new HttpError(409, "queue_missing", `Ownsend's events queue (${EVENTS_QUEUE}, or the one this Worker consumes) does not exist on the account. Deploy the Worker again, then resume.`);
  const subs = await cfPages<Subscription>(env, `/accounts/{account_id}/event_subscriptions/subscriptions?queue_id=${encodeURIComponent(q.queue_id)}`);
  return subs.map((s) => ({ ...s, _queue: q.queue_id })) as (Subscription & { _queue: string })[];
}

/** The domain's Email Sending events into the courier-events queue (one subscription per domain): found, repaired or created. */
async function ensureSubscription(env: Env, r: DomainRow): Promise<{ id: string; own: Owned }> {
  const subs = (await listEventSubscriptions(env)) as (Subscription & { _queue?: string })[];
  const queueId = subs[0]?._queue ?? (await eventsQueue(env))!.queue_id;
  const own = owned(r);
  let found = subs.find((s) => s.id === r.event_subscription_id) ?? subs.find((s) => s.source?.type === "email.sending" && s.source.domain?.toLowerCase() === r.name);
  if (found && !subscriptionHealthy(found)) {
    // Repair, keeping whatever else the owner subscribed to.
    const events = [...new Set([...(found.events ?? []), ...EVENT_TYPES])];
    await cfCall(env, "PATCH", `/accounts/{account_id}/event_subscriptions/subscriptions/${found.id}`, { events, enabled: true });
  }
  if (!found) {
    const made = await cfCall<Subscription>(env, "POST", `/accounts/{account_id}/event_subscriptions/subscriptions`, {
      name: `courier-${r.name}`.slice(0, 64), enabled: true, source: { type: "email.sending", zone_id: r.zone_id, domain: r.name }, destination: { type: "queues.queue", queue_id: queueId }, events: EVENT_TYPES,
    });
    found = made.result; own.subscription = true;
  } else own.subscription = own.subscription && found.id === r.event_subscription_id;
  return { id: found.id, own };
}

/** Stage subscribed. */
async function subscribe(env: Env, r: DomainRow) {
  const { id, own } = await ensureSubscription(env, r);
  await write(env, r.id, { event_subscription_id: id, subscription_ok_at: nowIso(), owned_json: JSON.stringify(own), onboarding_stage: "subscribed", onboarding_error: null, onboarding_failed_stage: null }, [], { expect: { stage: r.onboarding_stage }, unlock: r.stage_lock_token });
}

/**
 * A finished domain whose subscription is gone or damaged at Cloudflare (deleted by hand, an event type removed): put back
 * by the sync, since no stage is left to run for it. Under the domain's lock, so it never races a removal; false when
 * another run holds the domain or it is not finished.
 */
export async function repairSubscription(env: Env, id: string): Promise<boolean> {
  const r = await loadRow(env, id);
  if (r.removed_at || r.onboarding_stage !== "done") return false;
  const token = await claimStage(env, r);
  if (!token) return false;
  try {
    const { id: subId, own } = await ensureSubscription(env, r);
    await write(env, r.id, { event_subscription_id: subId, subscription_ok_at: nowIso(), owned_json: JSON.stringify(own) }, [], { expect: { stage: "done" }, unlock: token });
    return true;
  } catch (e) {
    await unlock(env, id, token);
    throw e;
  }
}

/** Stage done: the system app may send from this domain (its grant row), nothing else to do. */
async function finish(env: Env, r: DomainRow) {
  const now = nowIso();
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE domains SET onboarding_stage = 'done', onboarding_error = NULL, onboarding_failed_stage = NULL, stage_lock_until = NULL, updated_at = ?2 WHERE id = ?1 AND removed_at IS NULL AND onboarding_stage = ?3").bind(r.id, now, r.onboarding_stage),
    env.DB.prepare(`INSERT OR IGNORE INTO grants (app_id, domain_id, created_at) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM domains WHERE id = ?2 AND ${SENDABLE})`).bind(SYSTEM_APP_ID, r.id, now),
  ]);
  if (res[0].meta.changes === 0) throw new StageConflict();
}

/** After a queue-confirmed probe: finish the pipeline without the owner clicking twice more. Best effort; failures park. */
export async function continueAfterProbe(env: Env, id: string) {
  for (let i = 0; i < 2; i++) {
    const o = await runStage(env, id, null);
    if (o.failed || o.domain.stage === "done") return;
  }
}

// ---- detail, records, patch ---------------------------------------------------------------------------------------

/**
 * The one "events silent" predicate (sync and detail): the newest app send with a message id that is already more than an
 * hour old (within 24 h), when no event has been seen since it. Probes do not count: they go out before the subscription exists.
 * `events_last_seen_at` is written at most once per SEEN_COALESCE_MS, so it can be up to that much older than the last event: when
 * it falls in that window before the send, the events themselves say whether one came after it.
 */
export async function silentSince(env: Env, r: DomainRow, now = nowIso()): Promise<string | null> {
  const last = await env.DB.prepare("SELECT max(created_at) AS at FROM attempts WHERE domain_id = ?1 AND cf_message_id IS NOT NULL AND sandbox = 0 AND request_ip <> 'probe' AND created_at >= ?2 AND created_at < ?3")
    .bind(r.id, plusMs(now, -24 * 60 * 60_000), plusMs(now, -60 * 60_000)).first<{ at: string | null }>();
  if (!last?.at) return null;
  const seen = r.events_last_seen_at;
  if (seen && seen >= last.at) return null;
  // An event the stored time skipped arrived no later than SEEN_COALESCE_MS after it. Reconciliation's own rows are not Cloudflare's events.
  const skippedUntil = seen ? plusMs(seen, SEEN_COALESCE_MS) : null;
  if (skippedUntil && skippedUntil >= last.at) {
    const later = await env.DB.prepare("SELECT 1 AS x FROM events e JOIN attempts a ON a.id = e.attempt_id WHERE a.domain_id = ?1 AND e.received_at >= ?2 AND e.received_at <= ?3 AND e.type NOT LIKE 'reconciliation.%' LIMIT 1")
      .bind(r.id, last.at, skippedUntil).first();
    if (later) return null;
  }
  return last.at;
}

export interface Detail extends StageOut {
  grants: { id: string; name: string; default_from_uses_domain: boolean }[];
  sending: { verified_at: string | null; checked_at: string | null; last_send_at: string | null; sent_24h: number; delivered_24h: number; bounced_24h: number; sent_30d: number };
  receiving: { catchall: string; subscription: "active" | "missing" | "none"; inbound_24h: number; default: string; reason: string | null };
  events: { last_seen_at: string | null; silent: boolean };
  owned: Owned;
}

export async function domainDetail(env: Env, id: string): Promise<Detail> {
  const r = await loadRow(env, id);
  const base = await out(env, id);
  const d = dns(r);
  const now = nowIso();
  const dayAgo = plusMs(now, -24 * 60 * 60_000);
  const monthAgo = plusMs(now, -30 * 24 * 60 * 60_000);
  const [grants, stats, rc, inbound, silentAt] = await Promise.all([
    env.DB.prepare("SELECT a.id, a.name, a.default_from FROM grants g JOIN apps a ON a.id = g.app_id WHERE g.domain_id = ?1 AND a.is_system = 0 AND a.archived_at IS NULL ORDER BY a.name").bind(id).all<{ id: string; name: string; default_from: string | null }>(),
    env.DB.prepare("SELECT max(created_at) AS last_send_at, sum(created_at >= ?2) AS sent_24h, sum(created_at >= ?3) AS sent_30d FROM attempts WHERE domain_id = ?1 AND sandbox = 0 AND state IN ('sent','partial','unknown','failed')").bind(id, dayAgo, monthAgo).first<{ last_send_at: string | null; sent_24h: number | null; sent_30d: number | null }>(),
    env.DB.prepare("SELECT sum(r.status = 'delivered') AS delivered, sum(r.status IN ('bounced_hard','bounced_soft')) AS bounced FROM recipients r JOIN attempts a ON a.id = r.attempt_id WHERE a.domain_id = ?1 AND a.sandbox = 0 AND a.created_at >= ?2").bind(id, dayAgo).first<{ delivered: number | null; bounced: number | null }>(),
    env.DB.prepare("SELECT count(*) AS n FROM inbound WHERE domain_id = ?1 AND created_at >= ?2").bind(id, dayAgo).first<{ n: number }>(),
    silentSince(env, r, now),
  ]);
  const fresh = r.subscription_ok_at && Date.parse(r.subscription_ok_at) >= Date.now() - 2 * SUBSCRIPTION_FRESH_MS;
  return {
    ...base,
    grants: grants.results.map((g) => ({ id: g.id, name: g.name, default_from_uses_domain: !!g.default_from && g.default_from.toLowerCase().replace(/>$/, "").endsWith("@" + r.name) })),
    sending: { verified_at: d.verified_at, checked_at: d.checked_at, last_send_at: stats?.last_send_at ?? null, sent_24h: stats?.sent_24h ?? 0, delivered_24h: rc?.delivered ?? 0, bounced_24h: rc?.bounced ?? 0, sent_30d: stats?.sent_30d ?? 0 },
    receiving: { catchall: r.receiving_default, subscription: r.event_subscription_id ? (fresh ? "active" : "missing") : "none", inbound_24h: inbound?.n ?? 0, default: r.receiving_default, reason: r.receiving_reason },
    events: { last_seen_at: r.events_last_seen_at, silent: !!silentAt },
    owned: owned(r),
  };
}

/** GET /api/domains/:id/records: re-reads DNS and verification. */
export async function recheckRecords(env: Env, id: string): Promise<{ records: RecordView[]; stages: typeof STAGES; checked_at: string; status: string | null }> {
  const r = await loadRow(env, id);
  if (r.removed_at) throw new HttpError(409, "domain_removed", "This domain was removed.");
  if (!r.cf_subdomain_id) throw new HttpError(409, "not_created", "The sending domain does not exist at Cloudflare yet.");
  try { await verify(env, r, false); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(502, "provider_error", describe(e)); }
  const after = await loadRow(env, id);
  const d = dns(after);
  return { records: d.records, stages: STAGES, checked_at: d.checked_at ?? nowIso(), status: d.status };
}

export async function patchDomain(env: Env, id: string, patch: { preview_enabled?: boolean; receiving_default?: "forward_owner" | "drop" }, actor: Actor): Promise<DomainView> {
  const r = await loadRow(env, id);
  if (r.removed_at) throw new HttpError(409, "domain_removed", "This domain was removed.");
  const set: Record<string, unknown> = {};
  if (patch.preview_enabled !== undefined) {
    try { await cfCall(env, "PATCH", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}`, { preview_enabled: patch.preview_enabled }); } catch (e) { throw new HttpError(502, "provider_error", describe(e)); }
    set.preview_enabled = patch.preview_enabled ? 1 : 0;
  }
  if (patch.receiving_default !== undefined) set.receiving_default = patch.receiving_default;
  if (Object.keys(set).length) await write(env, id, set, [auditStatement(env, actor.sub, "domain.update", id, patch, actor.ip)]);
  return view(await loadRow(env, id), await grantedCount(env, id));
}

// ---- receiving (W2 step 5) ------------------------------------------------------------------------------------------

interface RoutingSettings { enabled: boolean | string; status: string; name?: string }
export interface ReceivingPlan { routing: { enabled: boolean; status: string }; mx: { content: string; priority?: number; name?: string }[]; foreign_mx: boolean; rules: { name: string; enabled: boolean; matchers: unknown[]; actions: unknown[] }[]; catch_all: { enabled: boolean; actions: unknown[]; ours: boolean } | null; can_enable: boolean; refusal: string | null }

const not404 = <T>(fallback: T) => (e: unknown) => { if (e instanceof CfError && e.status === 404) return fallback; throw e; };

export async function receivingPlan(env: Env, id: string): Promise<ReceivingPlan> {
  const r = await loadRow(env, id);
  try {
    const names = r.name === r.zone_name ? [r.name] : [r.name, `*.${r.zone_name}`];
    const [settings, mxAll, rules, ca] = await Promise.all([
      cfCall<RoutingSettings>(env, "GET", `/zones/${r.zone_id}/email/routing`).then((x) => x.result).catch(not404({ enabled: false, status: "unconfigured" } as RoutingSettings)),
      existingRecords(env, r.zone_id, names).then((x) => x.filter((y) => y.type === "MX")),
      cfCall<CatchAll[]>(env, "GET", `/zones/${r.zone_id}/email/routing/rules?per_page=50`).then((x) => x.result ?? []).catch(not404([] as CatchAll[])),
      cfCall<CatchAll>(env, "GET", `/zones/${r.zone_id}/email/routing/rules/catch_all`).then((x) => x.result).catch(not404(null as CatchAll | null)),
    ]);
    // A wildcard MX on the zone serves this subdomain's mail today; taking it over is the same hijack.
    const mx = mxAll.filter((m) => norm(m.name) === r.name || (norm(m.name).startsWith("*.") && !mxAll.some((o) => norm(o.name) === r.name)));
    const foreign = mx.some((m) => !isCfMx(m.content));
    const own = owned(r);
    const refusal = foreign ? `MX for ${mx.find((m) => !isCfMx(m.content))!.name} points at another mail provider (${mx.map((m) => m.content).join(", ")}). Enabling Email Routing would take over its incoming mail. Ownsend refuses.` : null;
    return {
      routing: { enabled: truthy(settings.enabled), status: settings.status }, mx: mx.map((m) => ({ content: m.content, priority: m.priority, name: m.name })), foreign_mx: foreign,
      rules: rules.map((x) => ({ name: x.name ?? "", enabled: truthy(x.enabled), matchers: x.matchers ?? [], actions: x.actions ?? [] })),
      catch_all: ca ? { enabled: truthy(ca.enabled), actions: ca.actions ?? [], ours: own.catch_all_by_us } : null, can_enable: !foreign, refusal,
    };
  } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(502, "provider_error", describe(e)); }
}

const pointsAtWorker = (ca: CatchAll | null | undefined, worker: string) => !!ca && truthy(ca.enabled) && (ca.actions ?? []).some((a) => a.type === "worker" && (a.value ?? []).includes(worker));
const isRoutingRecord = (x: ZoneRecord) => (x.type === "MX" && isCfMx(x.content)) || (x.type === "TXT" && /^v=spf1\b.*_spf\.mx\.cloudflare\.net/i.test(unquote(x.content)));
/** Email Routing's own DKIM key at the zone: cf<year>-<n>._domainkey.<zone> (cf2024-1 on 2026-12-13). Other selectors are
 *  other senders' keys and never Ownsend's to claim. */
const isRoutingDkim = (x: ZoneRecord, zone: string) => x.type === "TXT" && norm(x.name).match(/^cf\d{4}-\d+\._domainkey\.(.+)$/)?.[1] === zone && /^v=DKIM1\b/i.test(unquote(x.content));

/** The zone-level records Email Routing adds when it switches a zone on: routing records at the apex, and its DKIM key. */
async function zoneRoutingRecords(env: Env, r: DomainRow): Promise<ZoneRecord[]> {
  const apex = (await existingRecords(env, r.zone_id, [r.zone_name])).filter(isRoutingRecord);
  const dkim = (await cfPages<ZoneRecord>(env, `/zones/${r.zone_id}/dns_records?type=TXT`)).filter((x) => isRoutingDkim(x, r.zone_name));
  return [...apex, ...dkim];
}

async function zoneRoutingOn(env: Env, r: DomainRow): Promise<boolean> {
  const st = await cfCall<RoutingSettings>(env, "GET", `/zones/${r.zone_id}/email/routing`).then((x) => x.result).catch(not404({ enabled: false, status: "unconfigured" } as RoutingSettings));
  return truthy(st.enabled);
}

/** Snapshot before Ownsend's routing call, saved by the caller before the call is made. */
/** Every record id there now (not only routing ones: an SPF Cloudflare merges into keeps its id and stays the owner's). */
async function routingSnapshot(env: Env, r: DomainRow, zoneOff: boolean): Promise<NonNullable<Owned["routing_pending"]>> {
  const sub = r.name === r.zone_name ? [] : (await existingRecords(env, r.zone_id, [r.name])).map((x) => x.id);
  const zone = zoneOff ? [...(await existingRecords(env, r.zone_id, [r.zone_name])), ...(await cfPages<ZoneRecord>(env, `/zones/${r.zone_id}/dns_records?type=TXT`))].map((x) => x.id) : [];
  return { zone_off: zoneOff, sub, zone: [...new Set(zone)], at: nowIso() };
}

/** Created by Cloudflare around Ownsend's call: from a minute before the snapshot to 15 minutes after it. */
const SETTLE_WINDOW_MS = 15 * 60_000;
const madeByTheCall = (x: ZoneRecord, at: string | undefined) => {
  if (!at || !x.created_on) return false;
  const t = Date.parse(x.created_on), a = Date.parse(at);
  return t >= a - 60_000 && t <= a + SETTLE_WINDOW_MS;
};

/** What other domains in the zone already own: their record ids, and whether one of them owns the zone's routing. */
async function zoneOwnedElsewhere(env: Env, r: DomainRow): Promise<{ ids: Set<string>; zone: boolean }> {
  const rows = await env.DB.prepare("SELECT owned_json FROM domains WHERE zone_id = ?1 AND id <> ?2 AND removed_at IS NULL").bind(r.zone_id, r.id).all<{ owned_json: string }>();
  const ids = new Set<string>(); let zone = false;
  for (const x of rows.results) { const o = { ...OWNED_DEFAULT, ...parse<Partial<Owned>>(x.owned_json, {}) }; zone ||= o.routing_zone_by_us; for (const id of [...o.records, ...o.routing_records, ...(o.routing_zone_records ?? [])]) ids.add(id); }
  return { ids, zone };
}

/**
 * After the call (or later, when its answer or a listing was lost): routing records new since the snapshot are Ownsend's,
 * and so is the zone when the call found it off and it is on now. Throws when a listing fails; the snapshot is
 * then kept for the next try.
 */
async function settleRouting(env: Env, r: DomainRow, own: Owned) {
  const p = own.routing_pending;
  if (!p) return;
  const elsewhere = await zoneOwnedElsewhere(env, r);
  const mine = new Set([...own.records, ...own.routing_records, ...(own.routing_zone_records ?? []), ...elsewhere.ids]);
  const isNew = (x: ZoneRecord, before: string[]) => !before.includes(x.id) && !mine.has(x.id) && (p.at === undefined || madeByTheCall(x, p.at));
  if (r.name !== r.zone_name) {
    const fresh = (await existingRecords(env, r.zone_id, [r.name])).filter((x) => isRoutingRecord(x) && isNew(x, p.sub)).map((x) => x.id);
    if (fresh.length) { own.routing_records = [...own.routing_records, ...fresh]; own.routing_enabled_by_us = true; }
  }
  // A sibling that switched the zone on since owns it: this domain does not claim it a second time.
  if (p.zone_off && !elsewhere.zone && (await zoneRoutingOn(env, r))) {
    const fresh = (await zoneRoutingRecords(env, r)).filter((x) => isNew(x, p.zone)).map((x) => x.id);
    own.routing_zone_by_us = true; own.routing_enabled_by_us = true;
    own.routing_zone_records = [...(own.routing_zone_records ?? []), ...fresh];
  }
  own.routing_pending = null;
}

/**
 * The zone's Email Routing serves more than Ownsend: an enabled rule for an address (every page of them), an enabled
 * catch-all that is not Ownsend's, or a Cloudflare MX that is not one of Ownsend's records (another name routed, or the
 * apex's own). Then the zone is not Ownsend's to switch off. Throws when it cannot tell.
 */
async function zoneInUse(env: Env, r: DomainRow, own: Owned): Promise<boolean> {
  const rules = await cfPages<CatchAll>(env, `/zones/${r.zone_id}/email/routing/rules`, 20, 50).catch(not404([] as CatchAll[])); // 50 a page at most
  if (rules.some((x) => truthy(x.enabled) && (x.matchers ?? []).some((m) => m.type !== "all"))) return true;
  const ca = await cfCall<CatchAll>(env, "GET", `/zones/${r.zone_id}/email/routing/rules/catch_all`).then((x) => x.result).catch(not404(null as CatchAll | null));
  if (ca && truthy(ca.enabled) && !pointsAtWorker(ca, await workerName(env))) return true;
  // Email Sending's bounce MX (cf-bounce.<name>) of Ownsend's own domains points at Cloudflare too, but is sending, not routing.
  const names = (await env.DB.prepare("SELECT name FROM domains WHERE zone_id = ?1 AND removed_at IS NULL").bind(r.zone_id).all<{ name: string }>()).results.map((x) => x.name);
  const bounce = new Set([r.name, ...names].map((n) => `cf-bounce.${n}`));
  const mine = new Set([...own.records, ...own.routing_records, ...(own.routing_zone_records ?? [])]);
  return (await cfPages<ZoneRecord>(env, `/zones/${r.zone_id}/dns_records?type=MX`)).some((x) => isCfMx(x.content) && !mine.has(x.id) && !bounce.has(norm(x.name)));
}

/**
 * Enable receiving. Every refusal is decided before anything changes; every Cloudflare step that succeeds is written to
 * owned_json before the next one starts, so a later failure cannot lose what Ownsend turned on.
 */
export async function enableReceiving(env: Env, id: string, defaultAction: "forward_owner" | "drop", actor: Actor): Promise<DomainView> {
  const r = await loadRow(env, id);
  if (r.removed_at) throw new HttpError(409, "domain_removed", "This domain was removed.");
  const plan = await receivingPlan(env, id);
  if (!plan.can_enable) throw new HttpError(409, "mx_in_use", plan.refusal ?? "MX in use.");
  const own = owned(r);
  const worker = await workerName(env);
  const current = await cfCall<CatchAll>(env, "GET", `/zones/${r.zone_id}/email/routing/rules/catch_all`).then((x) => x.result).catch(not404(null as CatchAll | null)).catch((e) => { throw new HttpError(502, "provider_error", describe(e)); });
  const ours = pointsAtWorker(current, worker);
  if (!ours && current && (truthy(current.enabled) || own.catch_all_by_us)) {
    // Enabled and someone else's; or Ownsend set it once and the owner has since pointed it elsewhere (even disabled): theirs now.
    throw new HttpError(409, "catch_all_in_use", `The zone's catch-all rule is ${truthy(current.enabled) ? "already enabled and " : ""}not Ownsend's${own.catch_all_by_us ? " any more" : ""}. Disable it in Cloudflare Email Routing first, or keep it and do not enable receiving here.`);
  }
  const token = await claimStage(env, r);
  if (!token) throw BUSY();
  const save = () => write(env, id, { owned_json: JSON.stringify(own) }, [], { expect: { stage: r.onboarding_stage } });
  try {
    // A call whose answer or follow-up listing was lost last time: settle it first.
    await settleRouting(env, r, own); await save();
    // A disable that stopped halfway left the zone Ownsend's with some of its records gone (an apex receives through its
    // MX): finish taking it down, then switch it on afresh below.
    if (own.routing_zone_by_us && own.routing_zone_partial && !own.routing_records.length && r.receiving_state !== "enabled") {
      const errors: string[] = [];
      const how = await teardownZone(env, r, own, errors); await save();
      if (errors.length) throw new HttpError(502, "provider_error", errors.join("; "));
      // In use elsewhere now: left on, with records Ownsend already deleted missing. Not repaired behind the owner's back.
      if (how === "released") throw new HttpError(409, "routing_incomplete", `Email Routing on ${r.zone_name} is in use elsewhere now, and Ownsend had already removed some of its records. Check its DNS records in Cloudflare Email Routing (it offers to add the missing ones), then enable receiving again.`);
    }
    // Read now, under the lock, not from the plan read before it.
    const zoneOn = await zoneRoutingOn(env, r);
    if (r.name === r.zone_name) {
      if (!zoneOn) {
        own.routing_pending = await routingSnapshot(env, r, true); await save();
        await cfCall(env, "POST", `/zones/${r.zone_id}/email/routing/enable`); own.routing_enabled_by_us = true; own.routing_zone_by_us = true; await save();
        await settleRouting(env, r, own); await save();
      }
    } else if (!plan.mx.length) {
      // Subdomain routing: Cloudflare adds the records for that name (02 §4). Ours are the routing records that appear.
      // The same call switches the zone's Email Routing on when it was off, with records at the apex: then the zone
      // is Ownsend's too, and so are the zone-level records that appear.
      own.routing_pending = await routingSnapshot(env, r, !zoneOn); await save();
      await cfCall(env, "POST", `/zones/${r.zone_id}/email/routing/dns`, { name: r.name });
      own.routing_enabled_by_us = true; await save();
      await settleRouting(env, r, own); await save();
    } // else: routing for this name exists already (Cloudflare MX present) and is not ours.
    if (!ours) {
      if (!own.catch_all_by_us) { own.catch_all_prev = current ? { enabled: truthy(current.enabled), actions: current.actions ?? [], matchers: current.matchers ?? [{ type: "all" }], name: current.name } : null; await save(); }
      await cfCall(env, "PUT", `/zones/${r.zone_id}/email/routing/rules/catch_all`, { name: "Ownsend", enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: [worker] }] });
      own.catch_all_by_us = true; await save();
    }
  } catch (e) { await unlock(env, id, token); if (e instanceof HttpError) throw e; throw new HttpError(502, "provider_error", describe(e)); }
  await write(env, id, { receiving_state: "enabled", receiving_reason: null, receiving_default: defaultAction, owned_json: JSON.stringify(own) }, [auditStatement(env, actor.sub, "domain.receiving.enable", id, { default: defaultAction, owned: own }, actor.ip)], { expect: { stage: r.onboarding_stage }, unlock: token });
  return view(await loadRow(env, id), await grantedCount(env, id));
}

/** Another live domain in the same zone that receives: zone-level resources are handed to it instead of being torn down. */
async function zoneSibling(env: Env, r: DomainRow): Promise<DomainRow | null> {
  return env.DB.prepare("SELECT * FROM domains WHERE zone_id = ?1 AND id <> ?2 AND removed_at IS NULL AND receiving_state = 'enabled' LIMIT 1").bind(r.zone_id, r.id).first<DomainRow>();
}

/**
 * Undo what Ownsend turned on for receiving, one step at a time, dropping each flag only when its undo succeeded. Zone-wide
 * pieces (apex routing, the catch-all) are kept and handed over when a sibling domain in the zone still receives.
 */
async function teardownReceiving(env: Env, r: DomainRow, own: Owned, errors: string[]) {
  const attempt = async (what: string, f: () => Promise<unknown>, ignore404 = true) => {
    try { await f(); return true; } catch (e) { if (ignore404 && e instanceof CfError && e.status === 404) return true; errors.push(`${what}: ${describe(e)}`); return false; }
  };
  // What a lost answer left unrecorded is found first, so it is handed over or taken down with the rest.
  let settled = true;
  try { await settleRouting(env, r, own); } catch (e) { settled = false; errors.push(`routing records: ${describe(e)}`); }
  const sibling = await zoneSibling(env, r);
  if (sibling && (own.catch_all_by_us || own.routing_zone_by_us)) {
    // Hand-over under the sibling's lock, guarded on the ownership we read: two siblings changing at once cannot both
    // hand the same resource to each other and then drop it. A busy sibling means: try again in a moment.
    const token = await claimStage(env, sibling);
    if (!token) throw new HttpError(409, "stage_running", `${sibling.name} (same zone) is being changed right now. Try again in a moment.`);
    try {
      const so = owned(sibling);
      if (own.catch_all_by_us) { so.catch_all_by_us = true; so.catch_all_prev = own.catch_all_prev; }
      if (own.routing_zone_by_us) { so.routing_zone_by_us = true; so.routing_enabled_by_us = true; so.routing_zone_records = [...new Set([...(so.routing_zone_records ?? []), ...(own.routing_zone_records ?? [])])]; so.routing_zone_partial = so.routing_zone_partial || own.routing_zone_partial; }
      const res = await env.DB.prepare("UPDATE domains SET owned_json = ?2, updated_at = ?3, stage_lock_until = NULL, stage_lock_token = NULL WHERE id = ?1 AND removed_at IS NULL AND receiving_state = 'enabled' AND owned_json = ?4 AND stage_lock_token = ?5")
        .bind(sibling.id, JSON.stringify(so), nowIso(), sibling.owned_json, token).run();
      // The sibling changed since it was read: nothing was handed over, and a teardown now would pull the zone from under it.
      if (res.meta.changes !== 1) throw new HttpError(409, "stage_running", `${sibling.name} (same zone) changed just now. Try again in a moment.`);
      if (own.catch_all_by_us) { own.catch_all_by_us = false; own.catch_all_prev = null; }
      if (own.routing_zone_by_us) { own.routing_zone_by_us = false; own.routing_zone_records = []; own.routing_zone_partial = false; if (!own.routing_records.length) own.routing_enabled_by_us = false; }
    } finally { await unlock(env, sibling.id, token); }
  }
  if (own.catch_all_by_us) {
    // Re-read first: a catch-all the owner has since pointed elsewhere is theirs, left as it is, and no longer Ownsend's to restore.
    const worker = await workerName(env);
    let current: CatchAll | null | undefined;
    try { current = (await cfCall<CatchAll>(env, "GET", `/zones/${r.zone_id}/email/routing/rules/catch_all`)).result ?? null; } catch (e) { if (e instanceof CfError && e.status === 404) current = null; else { errors.push(`catch-all: ${describe(e)}`); current = undefined; } }
    if (current === null || (current && !pointsAtWorker(current, worker))) { own.catch_all_by_us = false; own.catch_all_prev = null; }
    else if (current) {
      const prev = own.catch_all_prev;
      const body = prev ? { name: prev.name ?? "Catch-all", enabled: prev.enabled, matchers: prev.matchers?.length ? prev.matchers : [{ type: "all" }], actions: prev.actions?.length ? prev.actions : [{ type: "drop" }] } : { name: "Ownsend", enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] };
      if (await attempt("catch-all", () => cfCall(env, "PUT", `/zones/${r.zone_id}/email/routing/rules/catch_all`, body))) { own.catch_all_by_us = false; own.catch_all_prev = null; }
    }
  }
  if (own.routing_records.length) {
    // Subdomain routing: delete the records Cloudflare added for us, by id. Never the zone-wide disable call. Email Routing
    // locks them (DNS answers 1046 "managed by Email Routing"), so they are unlocked first, for this name only. A failed
    // unlock is not reported by itself: the deletes then fail and say why.
    await cfCall(env, "PATCH", `/zones/${r.zone_id}/email/routing/dns`, { name: r.name }).catch(() => undefined);
    const left: string[] = [];
    for (const recId of own.routing_records) if (!(await attempt(`routing record ${recId}`, () => cfCall(env, "DELETE", `/zones/${r.zone_id}/dns_records/${recId}`)))) left.push(recId);
    own.routing_records = left;
    if (!left.length && !own.routing_zone_by_us) own.routing_enabled_by_us = false;
  }
  // The zone goes last, once the name's own records are gone (a name still routed needs the zone on), and only when the
  // snapshot of a lost answer is settled.
  if (own.routing_zone_by_us && !own.routing_records.length && settled) await teardownZone(env, r, own, errors);
  if (!own.routing_zone_by_us && !own.routing_records.length) own.routing_enabled_by_us = false;
}

/**
 * The zone is Ownsend's. In use beyond Ownsend (zoneInUse): it stays on with its records and Ownsend lets go of it. Else
 * the zone-level records Ownsend's call brought are deleted (disabling removes only MX), TXT first so a stop halfway
 * leaves the MX, then the zone is disabled. They are locked; a name unlocks only a subdomain (2033 on the apex), so the
 * unlock is zone-wide. While a record is left, the zone stays on and owned, so disabling or removing again retries.
 */
async function teardownZone(env: Env, r: DomainRow, own: Owned, errors: string[]): Promise<"done" | "released" | "failed"> {
  let inUse: boolean;
  try { inUse = await zoneInUse(env, r, own); } catch (e) { errors.push(`routing in use: ${describe(e)}`); return "failed"; }
  if (inUse) { own.routing_zone_by_us = false; own.routing_zone_records = []; own.routing_zone_partial = false; return "released"; }
  const ids = own.routing_zone_records ?? [];
  if (ids.length) {
    let types: Map<string, string>;
    try { types = new Map((await existingRecords(env, r.zone_id, [r.zone_name])).map((x) => [x.id, x.type])); } catch (e) { errors.push(`routing records: ${describe(e)}`); return "failed"; }
    own.routing_zone_partial = true;
    await cfCall(env, "PATCH", `/zones/${r.zone_id}/email/routing/dns`, {}).catch(() => undefined);
    const ordered = [...ids].sort((x, y) => Number(types.get(x) === "MX") - Number(types.get(y) === "MX"));
    // The first failure stops the run, so an apex keeps its MX (and keeps receiving) until every TXT is gone.
    let left: string[] = [];
    for (const [i, recId] of ordered.entries()) {
      try { await cfCall(env, "DELETE", `/zones/${r.zone_id}/dns_records/${recId}`); }
      catch (e) { if (!(e instanceof CfError && e.status === 404)) { errors.push(`routing record ${recId}: ${describe(e)}`); left = ordered.slice(i); break; } }
    }
    own.routing_zone_records = left;
  }
  if (own.routing_zone_records?.length) return "failed";
  try { await cfCall(env, "POST", `/zones/${r.zone_id}/email/routing/disable`); }
  catch (e) { if (!(e instanceof CfError && e.status === 404)) { errors.push(`routing: ${describe(e)}`); return "failed"; } }
  own.routing_zone_by_us = false; own.routing_zone_partial = false;
  return "done";
}

export async function disableReceiving(env: Env, id: string, actor: Actor): Promise<DomainView> {
  const r = await loadRow(env, id);
  if (r.removed_at) throw new HttpError(409, "domain_removed", "This domain was removed.");
  const token = await claimStage(env, r);
  if (!token) throw BUSY();
  const own = owned(r);
  const errors: string[] = [];
  try {
    await teardownReceiving(env, r, own, errors);
    await write(env, id, { receiving_state: "off", receiving_reason: errors.length ? errors.join("; ").slice(0, 1024) : null, owned_json: JSON.stringify(own) }, [auditStatement(env, actor.sub, "domain.receiving.disable", id, { errors }, actor.ip)], { expect: { stage: r.onboarding_stage }, unlock: token });
  } catch (e) {
    // Whatever was undone so far is recorded before the error goes out.
    await write(env, id, { owned_json: JSON.stringify(own) }, [], { unlock: token }).catch(() => unlock(env, id, token));
    throw e;
  }
  return view(await loadRow(env, id), await grantedCount(env, id));
}

// ---- removal ----------------------------------------------------------------------------------------------------------

export interface RemovePlan { blocked_by: { id: string; name: string }[]; deletes: string[]; keeps: string[]; rules: number; receiving: string }

export async function removePlan(env: Env, id: string): Promise<RemovePlan> {
  const r = await loadRow(env, id);
  const own = owned(r);
  const d = dns(r);
  const apps = await env.DB.prepare("SELECT a.id, a.name FROM grants g JOIN apps a ON a.id = g.app_id WHERE g.domain_id = ?1 AND a.is_system = 0 AND a.archived_at IS NULL ORDER BY a.name").bind(id).all<{ id: string; name: string }>();
  const rules = await env.DB.prepare("SELECT count(*) AS n FROM rules WHERE domain_id = ?1").bind(id).first<{ n: number }>();
  const deletes: string[] = []; const keeps: string[] = [];
  for (const rec of d.records) {
    if (rec.action === "added") deletes.push(`${rec.type} ${rec.name}`);
    // Records Cloudflare made itself when the sending domain was created: deleting the sending domain removes
    // them, except _dmarc, which Cloudflare leaves in place. Harmless: p=reject on an unused name only blocks spoofing.
    else if (rec.action === "identical" && own.subdomain && isDmarc(rec)) keeps.push(`${rec.type} ${rec.name} (made by Cloudflare, which leaves it in place; harmless, delete it in DNS if you like)`);
    else if (rec.action === "identical" && own.subdomain) deletes.push(`${rec.type} ${rec.name} (removed by Cloudflare with the sending domain)`);
    // A record Ownsend created and someone changed since is still Ownsend's: removal deletes it by id.
    else if (rec.action === "differs" && rec.owned) deletes.push(`${rec.type} ${rec.name} (created by Ownsend, changed since)`);
    else if (rec.action === "identical" || rec.action === "differs") keeps.push(`${rec.type} ${rec.name}`);
  }
  // Records Ownsend owns that the stored view does not account for (a view written before "owned" existed): removal
  // deletes every owned id, so the plan says so.
  const shown = d.records.filter((x) => x.action === "added" || (x.action === "differs" && x.owned)).length;
  if (own.records.length > shown) deletes.push(`${own.records.length - shown} more DNS record(s) Ownsend created`);
  if (own.routing_records.length) deletes.push(`${own.routing_records.length} Email Routing record(s) for ${r.name}`);
  if (own.subdomain) deletes.push(`sending domain ${r.name} at Cloudflare`); else if (r.cf_subdomain_id) keeps.push(`sending domain ${r.name} at Cloudflare (existed before Ownsend)`);
  if (await env.DB.prepare("SELECT 1 AS x FROM suppressions WHERE address_norm = ?1 AND scope = 'account' AND reason = 'courier_probe' AND misses < 2").bind(probeAddress(r.name)).first()) deletes.push(`suppression ${probeAddress(r.name)} (Ownsend's test address)`);
  if (own.subscription) deletes.push("event subscription"); else if (r.event_subscription_id) keeps.push("event subscription (not created by Ownsend)");
  const sibling = await zoneSibling(env, r);
  if (own.catch_all_by_us) (sibling ? keeps : deletes).push(sibling ? `Email Routing catch-all (kept for ${sibling.name})` : own.catch_all_prev ? "Email Routing catch-all (restored to the previous rule)" : "Email Routing catch-all (disabled)");
  const zoneRecs = own.routing_zone_records?.length ?? 0;
  if (own.routing_zone_by_us && sibling) keeps.push(`Email Routing on the zone (kept for ${sibling.name})`);
  else if (own.routing_zone_by_us) {
    // The same check teardown makes; here it only words the plan.
    const inUse = await zoneInUse(env, r, own).catch(() => null);
    const n = own.routing_zone_records?.length ?? 0;
    if (inUse) keeps.push(`Email Routing on ${r.zone_name} (something else uses it: your routing rules, catch-all or other addresses)`);
    else deletes.push(`Email Routing on ${r.zone_name} (switched off${n ? `, with the ${n} DNS record(s) it added` : ""}${inUse === null ? "; unless something else uses it, checked again at removal" : ""})`);
  }
  if (own.routing_pending) deletes.push("Email Routing records added by an earlier attempt (found at removal)");
  return { blocked_by: apps.results, deletes, keeps, rules: rules?.n ?? 0, receiving: r.receiving_state === "enabled" ? "mail to this domain bounces at Cloudflare from now on" : "receiving was off" };
}

/**
 * Remove: deletes at Cloudflare what Ownsend owns, then soft-removes the row. When a delete fails, the row stays (parked
 * `failed/remove` with the errors) and still owns what is left, so DELETE again retries exactly that. 404s are done already.
 */
export async function removeDomain(env: Env, id: string, actor: Actor): Promise<{ domain: DomainView; errors: string[]; removed: boolean }> {
  const r = await loadRow(env, id);
  if (r.removed_at) return { domain: view(r, 0), errors: [], removed: true };
  const plan = await removePlan(env, id);
  if (plan.blocked_by.length) throw new HttpError(409, "domain_granted", `${r.name} is granted to ${plan.blocked_by.map((a) => a.name).join(", ")}. Remove the grants first.`);
  const token = await claimStage(env, r);
  if (!token) throw BUSY(); // no stage, probe or receiving run can be in flight while we delete at Cloudflare
  const own = owned(r);
  const errors: string[] = [];
  const attempt = async (what: string, f: () => Promise<unknown>) => {
    try { await f(); return true; } catch (e) { if (e instanceof CfError && e.status === 404) return true; errors.push(`${what}: ${describe(e)}`); return false; }
  };
  try {
  if (own.subscription && r.event_subscription_id && (await attempt("subscription", () => cfCall(env, "DELETE", `/accounts/{account_id}/event_subscriptions/subscriptions/${r.event_subscription_id}`)))) own.subscription = false;
  await teardownReceiving(env, r, own, errors);
  const left: string[] = [];
  for (const recId of own.records) if (!(await attempt(`record ${recId}`, () => cfCall(env, "DELETE", `/zones/${r.zone_id}/dns_records/${recId}`)))) left.push(recId);
  own.records = left;
  if (own.subdomain && r.cf_subdomain_id && (await attempt("sending domain", () => cfCall(env, "DELETE", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}`)))) own.subdomain = false;
  // Only when Ownsend knows it put one there: a domain that never reached the check has none, and its removal asks nothing more of the token.
  if (await env.DB.prepare("SELECT 1 AS x FROM suppressions WHERE address_norm = ?1 AND scope = 'account' AND reason = 'courier_probe'").bind(probeAddress(r.name)).first()) await attempt("probe suppression", () => removeProbeSuppression(env, r.name));
  const now = nowIso();
  if (errors.length) {
    // Parked, not sendable, owning what is left; only another DELETE moves it on (sync leaves it alone).
    await write(env, id, { owned_json: JSON.stringify(own), receiving_state: "off", sending_state: "failed", sending_reason: "removal incomplete", onboarding_stage: "failed", onboarding_failed_stage: "remove", onboarding_error: `Removal incomplete: ${errors.join("; ")}`.slice(0, 1024) },
      [auditStatement(env, actor.sub, "domain.remove", id, { name: r.name, deleted: plan.deletes, errors, removed: false }, actor.ip)], { expect: { stage: r.onboarding_stage }, unlock: token });
    return { domain: view(await loadRow(env, id), 0), errors, removed: false };
  }
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE domains SET removed_at = ?2, receiving_state = 'off', onboarding_error = NULL, owned_json = ?3, stage_lock_until = NULL, stage_lock_token = NULL, updated_at = ?2 WHERE id = ?1 AND removed_at IS NULL AND stage_lock_token = ?4").bind(id, now, JSON.stringify(own), token),
    env.DB.prepare("DELETE FROM grants WHERE domain_id = ?1").bind(id),
    env.DB.prepare("UPDATE rules SET enabled = 0, disabled_reason = 'domain_removed', updated_at = ?2 WHERE domain_id = ?1 AND enabled = 1").bind(id, now),
    auditStatement(env, actor.sub, "domain.remove", id, { name: r.name, deleted: plan.deletes, errors, removed: true }, actor.ip),
  ]);
  if (res[0].meta.changes !== 1) throw new StageConflict();
  await resolveAlert(env, "domain_failed", id);
  await resolveAlert(env, "events_silent", id);
  return { domain: view(await loadRow(env, id), 0), errors, removed: true };
  } catch (e) {
    if (!(e instanceof StageConflict)) await write(env, id, { owned_json: JSON.stringify(own) }, [], { unlock: token }).catch(() => {});
    await unlock(env, id, token);
    throw e;
  }
}

/** Grants of the system app follow sendability (spec §3.3: "every sendable domain"). */
export async function systemGrantsSync(env: Env): Promise<{ added: number; removed: number }> {
  const now = nowIso();
  const r = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO grants (app_id, domain_id, created_at) SELECT ?1, id, ?2 FROM domains WHERE ${SENDABLE}`).bind(SYSTEM_APP_ID, now),
    env.DB.prepare(`DELETE FROM grants WHERE app_id = ?1 AND domain_id IN (SELECT id FROM domains WHERE NOT ${SENDABLE})`).bind(SYSTEM_APP_ID),
  ]);
  return { added: r[0].meta.changes, removed: r[1].meta.changes };
}

export { SENDABLE as SENDABLE_SQL };
