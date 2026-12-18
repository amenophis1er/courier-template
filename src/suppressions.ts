import type { Env } from "./env";
import { cfCall, CfError, CfTransportError } from "./cf";
import { HttpError } from "./http";
import { plusMs, nowIso } from "./ids";
import { auditStatement } from "./access";
import { parseAddress } from "./validate";
import { describe } from "./domains";

/**
 * Suppressions (spec §3.8, 07 §Suppressions): Cloudflare's list read through a D1 cache. Sync (every 15 min, and
 * "Refresh now") pages the account list and upserts; a row Cloudflare stopped returning is counted as a miss and
 * deleted after two consecutive misses, so one failed or partial read never empties the cache. Manual entries go to
 * Cloudflare first and to the cache second; removal is refused for Cloudflare-owned (read-only) rows and the probe.
 */
/** Page size is the API's maximum (1000) so 50 pages reconcile 50k entries; a test seam lowers it. */
export const syncTuning = { perPage: 1000, maxPages: 50 };
export const AS_OF_KEY = "suppressions:v1:as_of";

export interface CfSuppression { id: string; email: string; reason?: string; note?: string | null; read_only?: boolean; expires_at?: string | null; created_at?: string; scope?: { type?: string; value?: string } }
export interface SuppressionRow { address_norm: string; scope: string; reason: string | null; source: string | null; cf_id: string | null; expires_at: string | null; read_only: number; last_hit_attempt_id: string | null; synced_at: string; misses: number; created_at: string }
export interface SuppressionView { id: string; address: string; scope: string; reason: string; source: string; expires_at: string | null; last_hit: { id: string; at: string } | null; synced_at: string; read_only: boolean; probe?: true; leftover?: true }

const REASONS: Record<string, string> = { manual: "manual", complaint: "complaint", hard_bounce: "bounce_hard", soft_bounce: "bounce_soft", policy: "policy" };
export const PROBE_NOTE = "ownsend_probe";
const isProbe = (s: CfSuppression) => s.note === PROBE_NOTE || /^suppressed-probe@/.test(s.email.toLowerCase());

/** The cache row Cloudflare's entry maps to. Scope is `account` or the sending domain (lowercase). */
export function mapSuppression(s: CfSuppression): Pick<SuppressionRow, "address_norm" | "scope" | "reason" | "source" | "cf_id" | "expires_at" | "read_only"> {
  const probe = isProbe(s);
  return {
    address_norm: s.email.trim().toLowerCase(),
    scope: s.scope?.type === "sending_domain" && s.scope.value ? s.scope.value.toLowerCase().replace(/\.$/, "") : "account",
    reason: probe ? "ownsend_probe" : REASONS[s.reason ?? ""] ?? (s.reason ? s.reason.slice(0, 32) : "manual"),
    source: probe ? "ownsend" : s.read_only ? "cloudflare" : "owner",
    cf_id: s.id,
    expires_at: s.expires_at ?? null,
    read_only: s.read_only ? 1 : 0,
  };
}

/**
 * Upsert from a read that started at ?9. A row the owner removed after the read started is a tombstone (misses = 2,
 * synced_at = removal time) and is left alone, so the read's stale copy cannot bring it back; the sweep deletes it.
 */
/** Written by the owner (add, adoption): unconditional, a tombstone is revived. */
const UPSERT = `INSERT INTO suppressions (address_norm, scope, reason, source, cf_id, expires_at, read_only, synced_at, misses, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?8)
  ON CONFLICT (address_norm, scope) DO UPDATE SET reason = excluded.reason, source = excluded.source, cf_id = excluded.cf_id, expires_at = excluded.expires_at, read_only = excluded.read_only, synced_at = excluded.synced_at, misses = 0`;
/** Written by the sync: a tombstone (an owner removal younger than TOMBSTONE_MS) is skipped, since the read may predate the removal. */
const UPSERT_SYNC = `${UPSERT} WHERE suppressions.misses < 2`;
/** How long a removal's tombstone outlives the removal: longer than any sync read takes, so every stale reader skips it; a
 * normally missed row (last returned ≥ two sync intervals ago) is not delayed by it. */
export const TOMBSTONE_MS = 30 * 60_000;
export const LIVE_SQL = "misses < 2";

export interface SyncResult { seen: number; deleted: number; as_of: string; partial: boolean }

/** Reads the whole account list (cursor pages) and reconciles the cache. Throws on the first page's failure; a later page's failure keeps what was read and marks nothing missing. */
export async function syncSuppressions(env: Env): Promise<SyncResult> {
  const startedAt = nowIso();
  const rows: CfSuppression[] = [];
  let cursor: string | null = null;
  let partial = false;
  const perPage = syncTuning.perPage;
  for (let page = 0; page < syncTuning.maxPages; page++) {
    const q = `per_page=${perPage}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    let r: Awaited<ReturnType<typeof cfCall<CfSuppression[]>>>;
    try { r = await cfCall<CfSuppression[]>(env, "GET", `/accounts/{account_id}/email/sending/suppressions?${q}`); } catch (e) {
      if (page === 0) throw e;
      partial = true; break;
    }
    rows.push(...(r.result ?? []));
    const info = (r.raw as unknown as { result_info?: { next_cursor?: string | null } }).result_info;
    cursor = info?.next_cursor ?? null;
    // The cursor alone says when the list ends (an intermediate page may be short or empty). A full page without one is
    // either the exact end or a cursor field we did not recognise: never count misses on that.
    if (!cursor) { if ((r.result?.length ?? 0) >= perPage) partial = true; break; }
  }
  if (cursor && !partial) partial = true; // more pages than maxPages: the tail is unknown, not missing
  if (!partial && rows.length === 0 && ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM suppressions WHERE ${LIVE_SQL}`).first<{ n: number }>())?.n ?? 0) > 0) {
    // An empty list where the cache has rows (token scope reduced, API regression): treat as unknown rather than emptying the cache in two runs.
    partial = true;
  }
  const now = nowIso();
  const seen = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  for (const s of rows) {
    if (!s?.email || !s.id) continue;
    const m = mapSuppression(s);
    const k = `${m.address_norm}|${m.scope}`;
    if (seen.has(k)) continue;
    seen.add(k);
    stmts.push(env.DB.prepare(UPSERT_SYNC).bind(m.address_norm, m.scope, m.reason, m.source, m.cf_id, m.expires_at, m.read_only, now));
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  let deleted = 0;
  if (!partial) {
    // Not returned this time: a miss. Two in a row and the row goes (spec §3.8). Rows written since the read started are not misses.
    // Tombstones (misses already ≥ 2) stay for TOMBSTONE_MS after the removal so a sync that read Cloudflare before it cannot revive them.
    const r = await env.DB.batch([
      env.DB.prepare("UPDATE suppressions SET misses = misses + 1 WHERE synced_at < ?1 AND misses < 2").bind(startedAt),
      env.DB.prepare("DELETE FROM suppressions WHERE misses >= 2 AND synced_at < ?1").bind(plusMs(now, -TOMBSTONE_MS)),
    ]);
    deleted = r[1].meta.changes;
  }
  await env.KV.put(AS_OF_KEY, JSON.stringify({ at: now, count: seen.size, partial }), { expirationTtl: 7 * 86400 }).catch(() => {});
  return { seen: seen.size, deleted, as_of: now, partial };
}

export async function asOf(env: Env): Promise<string | null> {
  const v = await env.KV.get<{ at: string }>(AS_OF_KEY, "json").catch(() => null);
  return v?.at ?? null;
}

export const suppressionId = (r: { cf_id: string | null; address_norm: string; scope: string }) => r.cf_id ?? `local:${r.address_norm}|${r.scope}`;

/** The domain a probe entry belongs to (suppressed-probe@<domain>). */
const probeDomain = (address: string) => address.slice(address.lastIndexOf("@") + 1);
/**
 * `liveDomains`: the names of the domains Ownsend has. A probe entry of one of them is protected (the suppression check
 * needs it). One whose domain is no longer here is a leftover: a removal before 0.1.37 did not take it away, and the owner
 * may remove it. It is not removed automatically: the list is the account's, and another Ownsend on it may hold the domain.
 */
export function suppressionView(r: SuppressionRow & { hit_at?: string | null }, liveDomains?: Set<string>): SuppressionView {
  const v: SuppressionView = {
    id: suppressionId(r), address: r.address_norm, scope: r.scope, reason: r.reason ?? "manual", source: r.source ?? "cloudflare", expires_at: r.expires_at,
    last_hit: r.last_hit_attempt_id && r.hit_at ? { id: r.last_hit_attempt_id, at: r.hit_at } : null, synced_at: r.synced_at, read_only: r.read_only === 1,
  };
  if (r.reason === "ownsend_probe") { v.probe = true; if (liveDomains && !liveDomains.has(probeDomain(r.address_norm))) v.leftover = true; }
  return v;
}

export interface ListFilters { scope?: string | null; reason?: string | null; source?: string | null; address?: string | null }
const list = (s: string | null | undefined) => (s ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 10);

/** The whole cache (expired rows included until sync drops them), filtered; `total` is the unfiltered count. */
export async function listSuppressions(env: Env, f: ListFilters = {}): Promise<{ suppressions: SuppressionView[]; total: number; as_of: string | null }> {
  const where: string[] = []; const binds: unknown[] = [];
  for (const [col, vals] of [["scope", list(f.scope)], ["reason", list(f.reason)], ["source", list(f.source)]] as const) {
    if (!vals.length) continue;
    const marks = vals.map((v) => { binds.push(v); return `?${binds.length}`; });
    where.push(`s.${col} IN (${marks.join(", ")})`);
  }
  const addr = (f.address ?? "").trim().toLowerCase().slice(0, 254);
  // Substring by instr, not LIKE: D1 caps LIKE patterns at 50 bytes and a full address is longer.
  if (addr) { binds.push(addr); where.push(`instr(s.address_norm, ?${binds.length}) > 0`); }
  where.push(`s.${LIVE_SQL}`);
  const sql = `SELECT s.*, a.created_at AS hit_at FROM suppressions s LEFT JOIN attempts a ON a.id = s.last_hit_attempt_id WHERE ${where.join(" AND ")} ORDER BY s.created_at DESC, s.address_norm LIMIT 1000`;
  const [r, total, at, doms] = await Promise.all([
    env.DB.prepare(sql).bind(...binds).all<SuppressionRow & { hit_at: string | null }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM suppressions WHERE ${LIVE_SQL}`).first<{ n: number }>(),
    asOf(env),
    env.DB.prepare("SELECT name FROM domains WHERE removed_at IS NULL").all<{ name: string }>(),
  ]);
  const live = new Set(doms.results.map((d) => d.name));
  return { suppressions: r.results.map((x) => suppressionView(x, live)), total: total?.n ?? 0, as_of: at };
}

const provider = (e: unknown) => (e instanceof CfError || e instanceof CfTransportError ? new HttpError(502, "provider_error", describe(e)) : e);

/** Owner adds an account-scope entry (07: `POST {address}` → 201). Cloudflare first; the cache follows. */
export async function addSuppression(env: Env, body: Record<string, unknown>, actor: { sub: string; ip: string }): Promise<SuppressionView> {
  const raw = typeof body.address === "string" ? body.address : "";
  const a = parseAddress(raw);
  if (!a || a.name !== null || raw.includes("<")) throw new HttpError(422, "validation_error", "address must be one full address, such as name@example.com.");
  const norm = a.address.toLowerCase();
  if (/^suppressed-probe@/.test(norm)) throw new HttpError(422, "validation_error", "address is Ownsend's probe pattern; the probe entries are managed by Ownsend.");
  const now = nowIso();
  const have = await env.DB.prepare(`SELECT * FROM suppressions WHERE address_norm = ?1 AND scope = 'account' AND (expires_at IS NULL OR expires_at > ?2) AND ${LIVE_SQL}`).bind(norm, now).first<SuppressionRow>();
  if (have) throw new HttpError(409, "suppression_exists", `${norm} is already suppressed.`);
  let made: CfSuppression;
  try {
    made = (await cfCall<CfSuppression>(env, "POST", "/accounts/{account_id}/email/sending/suppressions", { email: norm, scope: { type: "account" }, note: "added in Ownsend" })).result;
  } catch (e) {
    if (e instanceof CfError && e.status === 409) {
      // Cloudflare has it and the cache did not: adopt it rather than fail the owner.
      const existing = await findAtCloudflare(env, norm).catch(() => null);
      if (existing) { await upsertFrom(env, existing); throw new HttpError(409, "suppression_exists", `${norm} is already suppressed at Cloudflare; the list was refreshed.`); }
    }
    throw provider(e);
  }
  const m = mapSuppression({ ...made, email: made.email ?? norm, scope: made.scope ?? { type: "account" }, reason: made.reason ?? "manual", read_only: made.read_only ?? false });
  const row: SuppressionRow = { ...m, source: "owner", reason: m.reason === "ownsend_probe" ? "manual" : m.reason, last_hit_attempt_id: null, synced_at: now, misses: 0, created_at: now };
  await env.DB.batch([
    env.DB.prepare(UPSERT).bind(row.address_norm, row.scope, row.reason, row.source, row.cf_id, row.expires_at, row.read_only, now),
    auditStatement(env, actor.sub, "suppression.add", row.address_norm, { cf_id: row.cf_id, scope: row.scope }, actor.ip),
  ]);
  return suppressionView(row);
}

async function findAtCloudflare(env: Env, norm: string): Promise<CfSuppression | null> {
  const r = await cfCall<CfSuppression[]>(env, "GET", `/accounts/{account_id}/email/sending/suppressions?email=${encodeURIComponent(norm)}&scope_type=account&per_page=10`);
  return (r.result ?? []).find((s) => s.email.toLowerCase() === norm && (s.scope?.type ?? "account") === "account") ?? null;
}

async function upsertFrom(env: Env, s: CfSuppression) {
  const m = mapSuppression(s);
  const now = nowIso();
  await env.DB.prepare(UPSERT).bind(m.address_norm, m.scope, m.reason, m.source, m.cf_id, m.expires_at, m.read_only, now).run();
}

/** Owner removes an entry (07: `DELETE /:id` → `{ok}`; 409 `read_only`). The probe address is Ownsend's and stays. */
export async function removeSuppression(env: Env, id: string, actor: { sub: string; ip: string }): Promise<{ ok: true }> {
  const row = id.startsWith("local:")
    ? await (async () => { const k = id.slice(6); const i = k.lastIndexOf("|"); return env.DB.prepare(`SELECT * FROM suppressions WHERE address_norm = ?1 AND scope = ?2 AND cf_id IS NULL AND ${LIVE_SQL}`).bind(i < 0 ? k : k.slice(0, i), i < 0 ? "account" : k.slice(i + 1)).first<SuppressionRow>(); })()
    : await env.DB.prepare(`SELECT * FROM suppressions WHERE cf_id = ?1 AND ${LIVE_SQL}`).bind(id).first<SuppressionRow>();
  if (!row) throw new HttpError(404, "not_found", "No suppression with that id. Refresh the list.");
  if (row.read_only) throw new HttpError(409, "read_only", "Cloudflare marks this entry read-only; it expires on its own.");
  // Protected while Ownsend has the domain (a removal that did not finish included); a leftover of a removed domain may go.
  if (row.reason === "ownsend_probe" && (await env.DB.prepare("SELECT 1 AS x FROM domains WHERE name = ?1 AND removed_at IS NULL").bind(probeDomain(row.address_norm)).first())) {
    throw new HttpError(409, "probe_address", "This is the test address of a domain Ownsend has; it stays suppressed so the suppression check can run. Removing the domain removes it.");
  }
  if (row.cf_id) {
    try { await cfCall(env, "DELETE", `/accounts/{account_id}/email/sending/suppressions/${encodeURIComponent(row.cf_id)}`); } catch (e) {
      if (!(e instanceof CfError && e.status === 404)) throw provider(e); // already gone at Cloudflare: the cache catches up now
    }
  }
  // A tombstone, not a delete: a sync that read Cloudflare before this removal must not bring the row back (the sync upsert skips it); a sweep an hour later deletes it.
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE suppressions SET misses = 2, expires_at = ?3, synced_at = ?3 WHERE address_norm = ?1 AND scope = ?2").bind(row.address_norm, row.scope, now),
    auditStatement(env, actor.sub, "suppression.remove", row.address_norm, { cf_id: row.cf_id, scope: row.scope, reason: row.reason }, actor.ip),
  ]);
  return { ok: true };
}

/** "Refresh now": a full sync, errors as 502. */
export async function refreshSuppressions(env: Env, actor?: { sub: string; ip: string }): Promise<{ as_of: string; count: number }> {
  let r: SyncResult;
  try { r = await syncSuppressions(env); } catch (e) { throw provider(e); }
  if (actor) await auditStatement(env, actor.sub, "suppression.refresh", null, { count: r.seen, deleted: r.deleted, partial: r.partial }, actor.ip).run();
  return { as_of: r.as_of, count: r.seen };
}
