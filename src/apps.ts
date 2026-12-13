import type { Env } from "./env";
import { HttpError } from "./http";
import { newId, nowIso, plusMs } from "./ids";
import { auditStatement } from "./access";
import { insertKeyStatement, keyIsLive, mintKey, type AppRow, type KeyRow, type KeyMode } from "./keys";
import { randomBytes, seal, toBase64Url } from "./crypto";
import { checkOutboundUrl } from "./urlpolicy";
import { invalid, parseAddress, parseAllowEntry } from "./validate";

/**
 * App service (spec §3.3, §4, amendment A3; screens 4.1 to 4.5).
 *
 * Every mutation is one D1 batch that carries its own audit row. Pre-reads decide what to attempt; the statements
 * re-check the facts they depend on (`archived_at IS NULL`, `state = 'active'`, `NOT EXISTS retiring`), so a stale
 * pre-read under concurrency turns into "0 rows changed" and a 409, never into an undone revoke or a half-state.
 */

export const SYSTEM_APP_ID = "app_system";
export const RESERVED_APP_NAMES = ["ownsend", "courier"];
export const MAX_GRACE_HOURS = 72;
export const SECRET_RETIRE_MS = 24 * 60 * 60_000;

export interface Actor { sub: string; ip: string }
export interface DomainLite { id: string; name: string; sendable: boolean; removed_at: string | null }
export type AppView = AppRow & { recipient_allow: string[] | null };

const today = () => new Date().toISOString().slice(0, 10);
const MUTABLE = "archived_at IS NULL AND is_system = 0";
const SENDABLE = "(removed_at IS NULL AND sending_state = 'verified' AND drop_suppressed = 1 AND drop_suppressed_confirmed_at IS NOT NULL)";

export async function getApp(env: Env, id: string): Promise<AppView> {
  const app = await env.DB.prepare("SELECT * FROM apps WHERE id = ?1").bind(id).first<AppRow>();
  if (!app) throw new HttpError(404, "not_found", "No such app.");
  return view(app);
}

/** The system app is fixed (spec §2); archived apps are read-only until unarchived (A3). */
export function requireMutable(app: AppRow, allowArchived = false) {
  if (app.is_system) throw new HttpError(403, "system_app", "The system app cannot be created, edited, keyed or archived.");
  if (app.archived_at && !allowArchived) throw new HttpError(409, "app_archived", "This app is archived. Unarchive it first.");
}

const archivedMeanwhile = () => new HttpError(409, "app_archived", "This app was archived by another request. Reload.");

/**
 * Fails a mutation whose guarded statement changed nothing. The batch has already committed its audit row (a batch is
 * not rolled back on "0 rows"), so that row is removed again: refused mutations leave no audit trace.
 */
async function changed(env: Env, results: D1Result[], index: number, auditId: string, error: () => HttpError) {
  if (results[index]?.meta.changes) return;
  await env.DB.prepare("DELETE FROM audit WHERE id = ?1").bind(auditId).run();
  throw error();
}
const auditId = () => newId("au");
const APP_MUTABLE = `EXISTS (SELECT 1 FROM apps m WHERE m.id = ?1 AND m.${MUTABLE})`;

export async function listDomains(env: Env): Promise<DomainLite[]> {
  const r = await env.DB.prepare(`SELECT id, name, removed_at, ${SENDABLE} AS sendable FROM domains ORDER BY name`).all<{ id: string; name: string; removed_at: string | null; sendable: number }>();
  return r.results.map((d) => ({ ...d, sendable: !!d.sendable }));
}

async function resolveDomains(env: Env, ids: string[], field: string): Promise<DomainLite[]> {
  const all = await listDomains(env);
  const out: DomainLite[] = [];
  for (const id of ids) {
    const d = all.find((x) => x.id === id);
    if (!d || d.removed_at) throw invalid(field, `names a domain that does not exist: ${id}`);
    if (!out.some((x) => x.id === id)) out.push(d);
  }
  return out;
}

function checkDefaultFrom(raw: string | undefined, granted: DomainLite[]): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === "") return null;
  const p = parseAddress(raw);
  if (!p) throw invalid("default_from", "must be an email address, optionally with a plain display name");
  if (!granted.some((d) => d.name === p.domain)) throw invalid("default_from", `uses ${p.domain}, which this app is not granted`);
  return p.name ? `${p.name} <${p.address}>` : p.address;
}

export interface CreateInput { name: string; description?: string; grants: string[]; default_from?: string }

/** New app (screen 4.2): name, ≥ 1 grant, optional default from; the first key is issued in the same batch. */
export async function createApp(env: Env, input: CreateInput, actor: Actor): Promise<{ app: AppView; key: string; key_id: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(input.name)) throw invalid("name", "must be 1 to 64 characters: letters, digits, space, dot, underscore or dash");
  // The system app is "ownsend"; "courier", its old name, stays reserved too (and is still its name on an install where an app already took "ownsend").
  if (RESERVED_APP_NAMES.includes(input.name.toLowerCase())) throw invalid("name", "is reserved for the system app");
  if (!input.grants.length) throw invalid("grants", "must name at least one domain");
  const granted = await resolveDomains(env, input.grants, "grants");
  const defaultFrom = checkDefaultFrom(input.default_from, granted) ?? null;
  const id = newId("app");
  const now = nowIso();
  const minted = await mintKey();
  const key = insertKeyStatement(env, id, minted);
  try {
    await env.DB.batch([
      // New apps keep bodies (up to the retention setting, 7 days at most): the Log can show what was sent. App detail › Sending turns it off.
      env.DB.prepare("INSERT INTO apps (id, name, description, default_from, body_retention, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)").bind(id, input.name, input.description ?? null, defaultFrom, now),
      ...granted.map((d) => env.DB.prepare("INSERT INTO grants (app_id, domain_id, created_at) VALUES (?1, ?2, ?3)").bind(id, d.id, now)),
      key.stmt,
      auditStatement(env, actor.sub, "app.create", id, { name: input.name, grants: granted.map((d) => d.name), key_prefix: minted.prefix }, actor.ip),
    ]);
  } catch (e) {
    // The unique index is on lower(name): the race between two creates is settled here, not by a pre-read.
    if (e instanceof Error && /UNIQUE constraint failed: (index 'apps_name'|apps\.name)/.test(e.message)) throw new HttpError(409, "name_taken", `An app named ${input.name} already exists.`);
    throw e;
  }
  return { app: await getApp(env, id), key: minted.full, key_id: key.id };
}

export interface Patch {
  description?: string; default_from?: string; recipient_allow?: string[] | null; body_retention?: boolean;
  daily_budget_recipients?: number | null; burst_per_minute?: number | null; webhook_url?: string | null;
}

/** Settings (screen 4.3 Sending and Webhook tabs). Budget edits update today's row in the same batch (spec §3.3). */
export async function updateApp(env: Env, id: string, patch: Patch, actor: Actor, ownHost?: string): Promise<{ app: AppView; webhook_secret?: string }> {
  const app = await getApp(env, id);
  requireMutable(app);
  const granted = await grantedDomains(env, id);
  const sets: string[] = [];
  const binds: unknown[] = [];
  const set = (col: string, v: unknown) => { sets.push(`${col} = ?${binds.length + 1}`); binds.push(v); };
  const changes: Record<string, unknown> = {};

  if (patch.description !== undefined) { set("description", patch.description || null); changes.description = true; }
  const df = checkDefaultFrom(patch.default_from, granted);
  if (df !== undefined) { set("default_from", df); changes.default_from = df; }
  if (patch.recipient_allow !== undefined) {
    let json: string | null = null;
    if (patch.recipient_allow) {
      const entries = patch.recipient_allow.map((e) => { const p = parseAllowEntry(e); if (!p) throw invalid("recipient_allow", `has an entry that is neither an address nor @domain: ${e}`); return p; });
      if (entries.length > 200) throw invalid("recipient_allow", "must have at most 200 entries");
      json = entries.length ? JSON.stringify([...new Set(entries)]) : null;
    }
    set("recipient_allow_json", json); changes.recipient_allow = json ? (JSON.parse(json) as string[]).length : 0;
  }
  if (patch.body_retention !== undefined) { set("body_retention", patch.body_retention ? 1 : 0); changes.body_retention = patch.body_retention; }
  if (patch.burst_per_minute !== undefined) { set("burst_per_minute", patch.burst_per_minute); changes.burst_per_minute = patch.burst_per_minute; }
  const extra: D1PreparedStatement[] = [];
  if (patch.daily_budget_recipients !== undefined) {
    set("daily_budget_recipients", patch.daily_budget_recipients); changes.daily_budget_recipients = patch.daily_budget_recipients;
    extra.push(patch.daily_budget_recipients === null
      ? env.DB.prepare(`DELETE FROM budgets WHERE app_id = ?1 AND day = ?2 AND ${APP_MUTABLE}`).bind(id, today())
      : env.DB.prepare(`INSERT INTO budgets (app_id, day, limit_recipients, used) SELECT ?1, ?2, ?3, 0 WHERE ${APP_MUTABLE} ON CONFLICT (app_id, day) DO UPDATE SET limit_recipients = excluded.limit_recipients`).bind(id, today(), patch.daily_budget_recipients));
  }
  let secret: { plain: string; stmt: D1PreparedStatement } | undefined;
  if (patch.webhook_url !== undefined) {
    if (patch.webhook_url === null) {
      set("webhook_url", null); set("webhook_state", "off"); changes.webhook_url = null;
      extra.push(env.DB.prepare(`DELETE FROM webhook_secrets WHERE app_id = ?1 AND ${APP_MUTABLE}`).bind(id));
    } else {
      const u = checkOutboundUrl(patch.webhook_url, "webhook_url", ownHost);
      set("webhook_url", u.toString()); changes.webhook_url = u.toString();
      if (app.webhook_state === "off") set("webhook_state", "active");
      // Guarded insert: only when no active secret exists at write time (two first-time PATCHes mint one secret, not two).
      secret = await newSecret(env, id, "NOT EXISTS (SELECT 1 FROM webhook_secrets w WHERE w.app_id = ?2 AND w.state = 'active') AND EXISTS (SELECT 1 FROM apps m WHERE m.id = ?2 AND m." + MUTABLE + ")");
      extra.push(secret.stmt);
      changes.webhook_secret = "issued_if_missing";
    }
  }
  if (!sets.length) throw invalid("body", "contains no settable field");
  set("updated_at", nowIso());
  binds.push(id);
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE apps SET ${sets.join(", ")} WHERE id = ?${binds.length} AND ${MUTABLE}`).bind(...binds),
    ...extra,
    auditStatement(env, actor.sub, "app.update", id, changes, actor.ip, au),
  ]);
  await changed(env, results, 0, au, archivedMeanwhile);
  const secretIndex = secret ? extra.indexOf(secret.stmt) + 1 : -1;
  const revealed = secret && results[secretIndex]?.meta.changes ? secret.plain : undefined;
  return { app: await getApp(env, id), webhook_secret: revealed };
}

/** A new active secret. `guard` is an extra SQL predicate (may use ?2 = app id); the caller reads meta.changes. */
async function newSecret(env: Env, appId: string, guard = "1") {
  const plain = `whsec_${toBase64Url(randomBytes(32))}`;
  const sealed = await seal(env, plain);
  const id = newId("whs");
  return { plain, id, stmt: env.DB.prepare(`INSERT INTO webhook_secrets (id, app_id, ciphertext, iv, state, created_at) SELECT ?1, ?2, ?3, ?4, 'active', ?5 WHERE ${guard}`).bind(id, appId, sealed.ciphertext, sealed.iv, nowIso()) };
}

/** Rotate the signing secret: the active one retires for 24 h; refused while another is still retiring (screen 4.3). */
export async function rotateWebhookSecret(env: Env, id: string, actor: Actor): Promise<{ secret: string; retiring_until: string }> {
  const app = await getApp(env, id);
  requireMutable(app);
  if (!app.webhook_url) throw new HttpError(409, "no_webhook", "Set a webhook URL first.");
  const now = nowIso();
  const retireAt = plusMs(now, SECRET_RETIRE_MS);
  const noLiveRetiring = `NOT EXISTS (SELECT 1 FROM webhook_secrets r WHERE r.app_id = ?2 AND r.state = 'retiring' AND r.retire_at > ?6)`;
  const plain = `whsec_${toBase64Url(randomBytes(32))}`;
  const sealed = await seal(env, plain);
  const newId_ = newId("whs");
  const au = auditId();
  const results = await env.DB.batch([
    // Expired retiring secrets go; one still inside its window is never deleted.
    env.DB.prepare("DELETE FROM webhook_secrets WHERE app_id = ?1 AND state = 'retiring' AND retire_at <= ?2").bind(id, now),
    env.DB.prepare(`INSERT INTO webhook_secrets (id, app_id, ciphertext, iv, state, created_at) SELECT ?1, ?2, ?3, ?4, 'active', ?5 WHERE ${noLiveRetiring} AND EXISTS (SELECT 1 FROM apps a WHERE a.id = ?2 AND a.${MUTABLE})`).bind(newId_, id, sealed.ciphertext, sealed.iv, now, now),
    env.DB.prepare("UPDATE webhook_secrets SET state = 'retiring', retire_at = ?3 WHERE app_id = ?1 AND state = 'active' AND id != ?2 AND EXISTS (SELECT 1 FROM webhook_secrets n WHERE n.id = ?2)").bind(id, newId_, retireAt),
    auditStatement(env, actor.sub, "app.webhook_secret.rotate", id, { retiring_until: retireAt }, actor.ip, au),
  ]);
  if (!results[1].meta.changes) {
    await env.DB.prepare("DELETE FROM audit WHERE id = ?1").bind(au).run();
    const retiring = await env.DB.prepare("SELECT retire_at FROM webhook_secrets WHERE app_id = ?1 AND state = 'retiring' AND retire_at > ?2").bind(id, now).first<{ retire_at: string }>();
    if (retiring) throw new HttpError(409, "secret_retiring", `A previous secret is still retiring until ${retiring.retire_at}. Rotate again after that.`);
    throw archivedMeanwhile();
  }
  return { secret: plain, retiring_until: retireAt };
}

export async function pauseApp(env: Env, id: string, reason: string, actor: Actor): Promise<AppView> {
  const app = await getApp(env, id);
  requireMutable(app);
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE apps SET state = 'paused', paused_reason = ?2, updated_at = ?3 WHERE id = ?1 AND ${MUTABLE}`).bind(id, reason, nowIso()),
    auditStatement(env, actor.sub, "app.pause", id, { reason }, actor.ip, au),
  ]);
  await changed(env, results, 0, au, archivedMeanwhile);
  return getApp(env, id);
}

export async function resumeApp(env: Env, id: string, actor: Actor): Promise<AppView> {
  const app = await getApp(env, id);
  requireMutable(app);
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE apps SET state = 'active', paused_reason = NULL, updated_at = ?2 WHERE id = ?1 AND ${MUTABLE} AND EXISTS (SELECT 1 FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = ?1 AND d.removed_at IS NULL)`).bind(id, nowIso()),
    auditStatement(env, actor.sub, "app.resume", id, null, actor.ip, au),
  ]);
  if (!results[0].meta.changes) {
    await env.DB.prepare("DELETE FROM audit WHERE id = ?1").bind(au).run();
    if ((await grantedDomains(env, id)).length === 0) throw new HttpError(409, "no_grants", "Grant the app a domain before resuming it.");
    throw archivedMeanwhile();
  }
  return getApp(env, id);
}

/** Granted domains that still exist (a removed domain is never a usable grant). */
export async function grantedDomains(env: Env, appId: string): Promise<DomainLite[]> {
  const r = await env.DB.prepare(
    `SELECT d.id, d.name, d.removed_at, ${SENDABLE} AS sendable FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = ?1 AND d.removed_at IS NULL ORDER BY d.name`,
  ).bind(appId).all<{ id: string; name: string; removed_at: string | null; sendable: number }>();
  return r.results.map((d) => ({ ...d, sendable: !!d.sendable }));
}

export async function addGrant(env: Env, id: string, domainId: string, actor: Actor): Promise<DomainLite[]> {
  const app = await getApp(env, id);
  requireMutable(app);
  const [d] = await resolveDomains(env, [domainId], "domain_id");
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO grants (app_id, domain_id, created_at) SELECT ?1, ?2, ?3 FROM apps WHERE id = ?1 AND ${MUTABLE}`).bind(id, d.id, nowIso()),
    auditStatement(env, actor.sub, "app.grant.add", id, { domain: d.name }, actor.ip, au),
  ]);
  if (!results[0].meta.changes) {
    // Already granted (no-op) or archived meanwhile: either way nothing happened, so no audit row.
    await env.DB.prepare("DELETE FROM audit WHERE id = ?1").bind(au).run();
    const fresh = await getApp(env, id);
    if (fresh.archived_at) throw archivedMeanwhile();
  }
  return grantedDomains(env, id);
}

export interface GrantImpact { domain: string; default_from_uses_domain: boolean; recent_sends_30d: number; is_last_grant: boolean }

/** What removing a grant breaks (screen 4.3): the default from, recent sends on that domain, whether the app is left with none. */
export async function grantImpact(env: Env, id: string, domainId: string): Promise<GrantImpact> {
  const app = await getApp(env, id);
  const grants = await grantedDomains(env, id);
  const d = grants.find((g) => g.id === domainId);
  if (!d) throw new HttpError(404, "not_found", "The app has no such grant.");
  const df = app.default_from ? parseAddress(app.default_from) : null;
  const since = plusMs(nowIso(), -30 * 24 * 60 * 60_000);
  const n = await env.DB.prepare("SELECT count(*) AS n FROM attempts WHERE app_id = ?1 AND domain_id = ?2 AND created_at >= ?3").bind(id, domainId, since).first<{ n: number }>();
  return { domain: d.name, default_from_uses_domain: df?.domain === d.name, recent_sends_30d: n?.n ?? 0, is_last_grant: grants.length === 1 };
}

/** Removing the last grant pauses the app (screen 4.3); the pause is decided by the database state, not the pre-read. */
export async function removeGrant(env: Env, id: string, domainId: string, actor: Actor): Promise<{ app: AppView; grants: DomainLite[]; impact: GrantImpact }> {
  const app = await getApp(env, id);
  requireMutable(app);
  const impact = await grantImpact(env, id, domainId);
  const now = nowIso();
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare(`DELETE FROM grants WHERE app_id = ?1 AND domain_id = ?2 AND ${APP_MUTABLE}`).bind(id, domainId),
    // Clear a default from whose domain is no longer granted.
    env.DB.prepare("UPDATE apps SET default_from = NULL, updated_at = ?2 WHERE id = ?1 AND default_from IS NOT NULL AND NOT EXISTS (SELECT 1 FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = ?1 AND d.removed_at IS NULL AND lower(substr(default_from, instr(default_from, '@') + 1)) IN (d.name, d.name || '>'))").bind(id, now),
    env.DB.prepare("UPDATE apps SET state = 'paused', paused_reason = 'no_grants', updated_at = ?2 WHERE id = ?1 AND state = 'active' AND NOT EXISTS (SELECT 1 FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = ?1 AND d.removed_at IS NULL)").bind(id, now),
    auditStatement(env, actor.sub, "app.grant.remove", id, impact, actor.ip, au),
  ]);
  await changed(env, results, 0, au, () => new HttpError(409, "grant_gone", "That grant was removed by another request, or the app was archived. Reload."));
  const fresh = await getApp(env, id);
  const grants = await grantedDomains(env, id);
  return { app: fresh, grants, impact: { ...impact, is_last_grant: grants.length === 0 } };
}

export type KeyView = Omit<KeyRow, "hash" | "app_id">;
/** A key whose grace is over no longer works: shown as revoked since then, whatever the row still says. */
const keyView = (k: KeyRow): KeyView => { const { hash: _h, app_id: _a, ...v } = k; return v.state === "grace" && !keyIsLive(k) ? { ...v, state: "revoked", revoked_at: v.revoked_at ?? v.grace_until } : v; };

export async function listKeys(env: Env, appId: string): Promise<KeyView[]> {
  const r = await env.DB.prepare("SELECT * FROM keys WHERE app_id = ?1 ORDER BY created_at DESC").bind(appId).all<KeyRow>();
  return r.results.map(keyView);
}

/**
 * A key's label: optional, 1 to 64 characters once trimmed, no control characters. null or "" clears it; an
 * absent field is undefined (no change).
 */
export function keyName(v: unknown, field = "name"): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") throw invalid(field, "must be a string or null");
  const t = v.trim();
  if (!t) return null;
  if ([...t].length > 64) throw invalid(field, "is at most 64 characters");
  if (/[\u0000-\u001f\u007f]/.test(t)) throw invalid(field, "must not contain control characters");
  return t;
}

/** `live` (default) or `test`, a sandbox key whose sends are recorded but never leave. */
export function keyMode(v: unknown, field = "mode"): KeyMode {
  if (v === undefined || v === null || v === "") return "live";
  if (v !== "live" && v !== "test") throw invalid(field, "must be live or test");
  return v;
}

export async function createKey(env: Env, id: string, actor: Actor, name: string | null = null, mode: KeyMode = "live"): Promise<{ key: string; row: KeyView }> {
  const app = await getApp(env, id);
  requireMutable(app);
  const minted = await mintKey(mode);
  const ins = insertKeyStatement(env, id, minted, undefined, name);
  const au = auditId();
  const results = await env.DB.batch([ins.stmt, auditStatement(env, actor.sub, "key.create", id, { key_prefix: minted.prefix, ...(name ? { name } : {}), ...(mode === "test" ? { mode } : {}) }, actor.ip, au)]);
  await changed(env, results, 0, au, archivedMeanwhile);
  return { key: minted.full, row: keyView(await getKey(env, id, ins.id)) };
}

async function getKey(env: Env, appId: string, keyId: string): Promise<KeyRow> {
  const k = await env.DB.prepare("SELECT * FROM keys WHERE id = ?1 AND app_id = ?2").bind(keyId, appId).first<KeyRow>();
  if (!k) throw new HttpError(404, "not_found", "No such key on this app.");
  return k;
}

const keyRevoked = () => new HttpError(409, "key_revoked", "This key is revoked or its grace period is over; create a new key instead.");

/** Rotate: a new active key; the old one keeps working for `grace_hours` (0 to 72), zero meaning revoked now, with
 *  rotated_at = revoked_at: that equality is how a queued email tells a rotation from a revoke (src/send/queued.ts). */
export async function rotateKey(env: Env, id: string, keyId: string, graceHours: number, actor: Actor): Promise<{ key: string; row: KeyView; old: KeyView }> {
  const app = await getApp(env, id);
  requireMutable(app);
  if (!Number.isInteger(graceHours) || graceHours < 0 || graceHours > MAX_GRACE_HOURS) throw invalid("grace_hours", `must be an integer from 0 to ${MAX_GRACE_HOURS}`);
  const old = await getKey(env, id, keyId);
  const now = nowIso();
  if (!keyIsLive(old, now)) throw keyRevoked();
  // The new key carries the old one's name and mode: "Production" rotated is still Production, a test key stays a test key.
  const minted = await mintKey(old.mode === "test" ? "test" : "live");
  const ins = insertKeyStatement(env, id, minted, undefined, old.name);
  // The old key is only touched while still live: a revoke that landed meanwhile stays a revoke.
  const live = "(state = 'active' OR (state = 'grace' AND grace_until > ?4))";
  const oldStmt = graceHours === 0
    ? env.DB.prepare(`UPDATE keys SET state = 'revoked', revoked_at = ?2, rotated_at = ?2, grace_until = NULL, updated_at = ?2 WHERE id = ?1 AND app_id = ?3 AND ${live} AND EXISTS (SELECT 1 FROM keys n WHERE n.id = ?5)`).bind(keyId, now, id, now, ins.id)
    : env.DB.prepare(`UPDATE keys SET state = 'grace', grace_until = min(coalesce(grace_until, ?2), ?2), rotated_at = coalesce(rotated_at, ?6), updated_at = ?6 WHERE id = ?1 AND app_id = ?3 AND ${live} AND EXISTS (SELECT 1 FROM keys n WHERE n.id = ?5)`).bind(keyId, plusMs(now, graceHours * 3_600_000), id, now, ins.id, now);
  const au = auditId();
  const results = await env.DB.batch([ins.stmt, oldStmt, auditStatement(env, actor.sub, "key.rotate", id, { old_prefix: old.prefix, new_prefix: minted.prefix, grace_hours: graceHours, ...(old.name ? { name: old.name } : {}) }, actor.ip, au)]);
  await changed(env, results, 0, au, archivedMeanwhile);
  if (!results[1].meta.changes) {
    // The old key was revoked meanwhile: the never-revealed new key goes away again, and so does the audit row.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM keys WHERE id = ?1").bind(ins.id),
      env.DB.prepare("DELETE FROM audit WHERE id = ?1").bind(au),
    ]);
    throw keyRevoked();
  }
  const [n, o] = await Promise.all([getKey(env, id, ins.id), getKey(env, id, keyId)]);
  return { key: minted.full, row: keyView(n), old: keyView(o) };
}

export async function revokeKey(env: Env, id: string, keyId: string, actor: Actor): Promise<{ row: KeyView; other_active_keys: number }> {
  const app = await getApp(env, id);
  requireMutable(app, true);
  const k = await getKey(env, id, keyId);
  const now = nowIso();
  if (k.state !== "revoked") {
    await env.DB.batch([
      env.DB.prepare("UPDATE keys SET state = 'revoked', revoked_at = ?2, grace_until = NULL, updated_at = ?2 WHERE id = ?1 AND app_id = ?3 AND state != 'revoked'").bind(keyId, now, id),
      auditStatement(env, actor.sub, "key.revoke", id, { key_prefix: k.prefix, ...(k.name ? { name: k.name } : {}) }, actor.ip),
    ]);
  }
  const others = await env.DB.prepare("SELECT count(*) AS n FROM keys WHERE app_id = ?1 AND id != ?2 AND (state = 'active' OR (state = 'grace' AND grace_until > ?3))").bind(id, keyId, now).first<{ n: number }>();
  return { row: keyView(await getKey(env, id, keyId)), other_active_keys: others?.n ?? 0 };
}

/**
 * Rename a key, revoked ones included: the label is for telling keys apart, the secret does not change. An
 * archived app is read-only, here as elsewhere; the UPDATE re-checks it, so an archive that lands meanwhile wins.
 */
export async function renameKey(env: Env, id: string, keyId: string, name: string | null, actor: Actor): Promise<{ row: KeyView }> {
  const app = await getApp(env, id);
  requireMutable(app);
  const k = await getKey(env, id, keyId);
  if ((k.name ?? null) !== name) {
    const au = auditId();
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE keys SET name = ?3, updated_at = ?4 WHERE id = ?1 AND app_id = ?2 AND EXISTS (SELECT 1 FROM apps WHERE id = ?2 AND archived_at IS NULL)").bind(keyId, id, name, nowIso()),
      auditStatement(env, actor.sub, "key.rename", id, { key_prefix: k.prefix, from: k.name ?? null, to: name }, actor.ip, au),
    ]);
    await changed(env, results, 0, au, archivedMeanwhile);
  }
  return { row: keyView(await getKey(env, id, keyId)) };
}

export interface ArchivePlan { keys: string[]; grants: string[]; rules: { id: string; name: string }[] }

/** What archiving touches, for the confirmation (screen 4.5). */
export async function archivePlan(env: Env, id: string): Promise<ArchivePlan> {
  const now = nowIso();
  const [keys, grants, rules] = await Promise.all([
    env.DB.prepare("SELECT prefix FROM keys WHERE app_id = ?1 AND (state = 'active' OR (state = 'grace' AND grace_until > ?2))").bind(id, now).all<{ prefix: string }>(),
    grantedDomains(env, id),
    env.DB.prepare("SELECT id, name FROM rules WHERE action_app_id = ?1 AND enabled = 1").bind(id).all<{ id: string; name: string }>(),
  ]);
  return { keys: keys.results.map((k) => k.prefix), grants: grants.map((g) => g.name), rules: rules.results };
}

/** Amendment A3: keys revoked, grants deleted (remembered in archive_json), targeting rules disabled, app hidden. Log rows stay. */
export async function archiveApp(env: Env, id: string, actor: Actor): Promise<{ app: AppView; plan: ArchivePlan }> {
  const app = await getApp(env, id);
  requireMutable(app);
  const plan = await archivePlan(env, id);
  const grants = await grantedDomains(env, id);
  const now = nowIso();
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE apps SET archived_at = ?2, archive_json = ?3, updated_at = ?2 WHERE id = ?1 AND ${MUTABLE}`).bind(id, now, JSON.stringify({ grants: grants.map((g) => g.id), rules: plan.rules.map((r) => r.id) })),
    // Each cascade statement re-checks that this request is the one that archived the app.
    env.DB.prepare("UPDATE keys SET state = 'revoked', revoked_at = ?2, grace_until = NULL, updated_at = ?2 WHERE app_id = ?1 AND state != 'revoked' AND EXISTS (SELECT 1 FROM apps WHERE id = ?1 AND archived_at = ?2)").bind(id, now),
    env.DB.prepare("DELETE FROM grants WHERE app_id = ?1 AND EXISTS (SELECT 1 FROM apps WHERE id = ?1 AND archived_at = ?2)").bind(id, now),
    env.DB.prepare("UPDATE rules SET enabled = 0, disabled_reason = 'app_archived', updated_at = ?2 WHERE action_app_id = ?1 AND enabled = 1 AND EXISTS (SELECT 1 FROM apps WHERE id = ?1 AND archived_at = ?2)").bind(id, now),
    auditStatement(env, actor.sub, "app.archive", id, plan, actor.ip, au),
  ]);
  await changed(env, results, 0, au, archivedMeanwhile);
  return { app: await getApp(env, id), plan };
}

/** Unarchive restores grants (for domains still present) and the rules it disabled on live domains; keys are not restored. */
export async function unarchiveApp(env: Env, id: string, actor: Actor): Promise<AppView> {
  const app = await getApp(env, id);
  if (app.is_system) throw new HttpError(403, "system_app", "The system app cannot be archived.");
  if (!app.archived_at) throw new HttpError(409, "not_archived", "This app is not archived.");
  const saved = JSON.parse(app.archive_json ?? "{}") as { grants?: string[]; rules?: string[] };
  const live = await listDomains(env);
  const grants = (saved.grants ?? []).filter((g) => live.some((d) => d.id === g && !d.removed_at));
  const now = nowIso();
  const au = auditId();
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE apps SET archived_at = NULL, archive_json = NULL, updated_at = ?2 WHERE id = ?1 AND archived_at IS NOT NULL").bind(id, now),
    ...grants.map((g) => env.DB.prepare("INSERT OR IGNORE INTO grants (app_id, domain_id, created_at) SELECT ?1, ?2, ?3 FROM apps WHERE id = ?1 AND archived_at IS NULL").bind(id, g, now)),
    env.DB.prepare("UPDATE rules SET enabled = 1, disabled_reason = NULL, updated_at = ?2 WHERE action_app_id = ?1 AND disabled_reason = 'app_archived' AND EXISTS (SELECT 1 FROM domains d WHERE d.id = rules.domain_id AND d.removed_at IS NULL)").bind(id, now),
    // No usable grant left → paused, and a default from on a vanished domain is cleared (same rules as removeGrant).
    env.DB.prepare("UPDATE apps SET default_from = NULL, updated_at = ?2 WHERE id = ?1 AND default_from IS NOT NULL AND NOT EXISTS (SELECT 1 FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = ?1 AND d.removed_at IS NULL AND lower(substr(default_from, instr(default_from, '@') + 1)) IN (d.name, d.name || '>'))").bind(id, now),
    env.DB.prepare("UPDATE apps SET state = 'paused', paused_reason = 'no_grants', updated_at = ?2 WHERE id = ?1 AND state = 'active' AND NOT EXISTS (SELECT 1 FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = ?1 AND d.removed_at IS NULL)").bind(id, now),
    auditStatement(env, actor.sub, "app.unarchive", id, { grants_restored: grants.length, grants_dropped: (saved.grants ?? []).length - grants.length }, actor.ip, au),
  ]);
  await changed(env, results, 0, au, () => new HttpError(409, "not_archived", "This app was unarchived by another request."));
  return getApp(env, id);
}

/** The 24 h columns use the domain detail's definitions: attempts that reached Cloudflare, and their recipients' outcomes. */
export interface AppSendStats { sent_24h: number; delivered_24h: number; bounced_24h: number; last_send_at: string | null }
export interface AppListRow extends AppView, AppSendStats { grants: number; active_keys: number; budget_used_today: number | null }

export async function listApps(env: Env, includeArchived: boolean): Promise<AppListRow[]> {
  const now = nowIso();
  const r = await env.DB.prepare(
    `SELECT a.*,
       (SELECT count(*) FROM grants g JOIN domains d ON d.id = g.domain_id WHERE g.app_id = a.id AND d.removed_at IS NULL) AS grants,
       (SELECT count(*) FROM keys k WHERE k.app_id = a.id AND (k.state = 'active' OR (k.state = 'grace' AND k.grace_until > ?1))) AS active_keys,
       (SELECT used FROM budgets b WHERE b.app_id = a.id AND b.day = ?2) AS budget_used_today,
       -- Newest first on attempts_app_created; stops at the first attempt that reached Cloudflare.
       (SELECT t.created_at FROM attempts t WHERE t.app_id = a.id AND t.state IN ('sent','partial','unknown','failed') ORDER BY t.created_at DESC LIMIT 1) AS last_send_at
     FROM apps a ${includeArchived ? "" : "WHERE a.archived_at IS NULL"} ORDER BY a.is_system DESC, a.name`,
  ).bind(now, today()).all<AppListRow>();
  const dayAgo = plusMs(now, -24 * 60 * 60_000);
  // INDEXED BY: grouped by app, SQLite would rather walk every app's whole history than the last day.
  const [sent, rc] = await Promise.all([
    env.DB.prepare("SELECT app_id, count(*) AS sent_24h FROM attempts INDEXED BY attempts_created WHERE created_at >= ?1 AND state IN ('sent','partial','unknown','failed') GROUP BY app_id").bind(dayAgo).all<{ app_id: string; sent_24h: number | null }>(),
    env.DB.prepare("SELECT a.app_id, sum(r.status = 'delivered') AS delivered, sum(r.status IN ('bounced_hard','bounced_soft')) AS bounced FROM attempts a INDEXED BY attempts_created JOIN recipients r ON r.attempt_id = a.id WHERE a.created_at >= ?1 GROUP BY a.app_id").bind(dayAgo).all<{ app_id: string; delivered: number | null; bounced: number | null }>(),
  ]);
  const bySent = new Map(sent.results.map((x) => [x.app_id, x]));
  const byRc = new Map(rc.results.map((x) => [x.app_id, x]));
  return r.results.map((a) => {
    const st = bySent.get(a.id), c = byRc.get(a.id);
    return { ...view(a), sent_24h: st?.sent_24h ?? 0, delivered_24h: c?.delivered ?? 0, bounced_24h: c?.bounced ?? 0, last_send_at: a.last_send_at ?? null } as AppListRow;
  });
}

export interface AppDetail { app: AppListRow; grants: DomainLite[]; keys: KeyView[]; webhook: { url: string | null; state: string; secrets: { state: string; retire_at: string | null; created_at: string }[] }; rules: { id: string; name: string; domain: string; enabled: number }[]; budget_today: { limit: number; used: number } | null }

export async function appDetail(env: Env, id: string): Promise<AppDetail> {
  const [list, grants, keys, secrets, rules, budget] = await Promise.all([
    listApps(env, true),
    grantedDomains(env, id),
    listKeys(env, id),
    env.DB.prepare("SELECT state, retire_at, created_at FROM webhook_secrets WHERE app_id = ?1 ORDER BY created_at DESC").bind(id).all<{ state: string; retire_at: string | null; created_at: string }>(),
    env.DB.prepare("SELECT r.id, r.name, d.name AS domain, r.enabled FROM rules r JOIN domains d ON d.id = r.domain_id WHERE r.action_app_id = ?1 ORDER BY d.name, r.position").bind(id).all<{ id: string; name: string; domain: string; enabled: number }>(),
    env.DB.prepare("SELECT limit_recipients AS 'limit', used FROM budgets WHERE app_id = ?1 AND day = ?2").bind(id, today()).first<{ limit: number; used: number }>(),
  ]);
  const app = list.find((a) => a.id === id);
  if (!app) throw new HttpError(404, "not_found", "No such app.");
  return { app, grants, keys, webhook: { url: app.webhook_url, state: app.webhook_state, secrets: secrets.results }, rules: rules.results, budget_today: budget ?? null };
}

function view<T extends AppRow>(a: T): T & { recipient_allow: string[] | null } {
  return { ...a, recipient_allow: a.recipient_allow_json ? (JSON.parse(a.recipient_allow_json) as string[]) : null };
}
