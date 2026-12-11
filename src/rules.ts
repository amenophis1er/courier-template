import type { Env } from "./env";
import { newId, nowIso } from "./ids";
import { HttpError } from "./http";
import { invalid, str, parseAddress, type Body } from "./validate";
import { auditStatement } from "./access";
import { cfCall, CfError } from "./cf";
import { cfPages } from "./domains";
import { MAX_RULES, MAX_SENDER_FILTER, MAX_SIZE_MB, type RuleRow } from "./inbound";

/**
 * Inbound rules per domain (spec §3.6, 07 §Domains): the whole ordered list is replaced in one call; the server diffs and
 * applies in one batch. Forward targets must be verified destination addresses at save time (rule 11); webhook targets an
 * active app: posted to its webhook when it has one, and listed for it by GET /api/inbound either way. Catch-all (the domain default) is `domains.receiving_default`.
 */
export interface RuleView { id: string; name: string; match: "exact" | "wildcard"; local_part: string; sender_filter: string; max_size_mb: number | null; action: RuleRow["action"]; target: string | null; target_id: string | null; enabled: boolean; disabled_reason: string | null; hits: number; last_hit_at: string | null }
export type Catchall = "drop" | "forward_owner" | "store";
export interface RulesOut { rules: RuleView[]; catchall: Catchall; destinations: string[]; destinations_url: string | null; apps: { id: string; name: string; webhook: boolean }[]; warnings: string[] }

const LOCAL_EXACT = /^[A-Za-z0-9._+-]{1,64}$/;
const LOCAL_WILD = /^(\*[A-Za-z0-9._+-]{1,63}|[A-Za-z0-9._+-]{1,63}\*)$/;
const ADDR = /^[^\s@"<>,;]{1,64}@[a-z0-9.-]{1,253}$/;
const DEST_CACHE_KEY = "destinations:v1";
const DEST_TTL_S = 300;

async function liveDomain(env: Env, id: string) {
  const d = await env.DB.prepare("SELECT id, name, receiving_default FROM domains WHERE id = ?1 AND removed_at IS NULL").bind(id).first<{ id: string; name: string; receiving_default: Catchall }>();
  if (!d) throw new HttpError(404, "not_found", "No such domain.");
  return d;
}

/** Verified Email Routing destination addresses (account level), cached 5 minutes in KV; `fresh` bypasses the cache. */
export async function listDestinations(env: Env, fresh = false): Promise<{ emails: string[]; error: string | null }> {
  if (!fresh) {
    const c = await env.KV.get<{ emails: string[] }>(DEST_CACHE_KEY, "json").catch(() => null);
    if (c?.emails) return { emails: c.emails, error: null };
  }
  try {
    const rows = await cfPages<{ email: string; verified?: string | null }>(env, "/accounts/{account_id}/email/routing/addresses?verified=true", 20, 50);
    const emails = [...new Set(rows.filter((r) => r.verified).map((r) => r.email.toLowerCase()))].sort();
    await env.KV.put(DEST_CACHE_KEY, JSON.stringify({ emails, at: nowIso() }), { expirationTtl: DEST_TTL_S }).catch(() => {});
    return { emails, error: null };
  } catch (e) {
    return { emails: [], error: `Cloudflare did not list destination addresses: ${e instanceof Error ? e.message : String(e)}`.slice(0, 512) };
  }
}

/** The account's destination page in the dashboard (the account id is the token's). */
export async function destinationsUrl(env: Env): Promise<string | null> {
  const acct = await env.KV.get<{ account_id?: string }>("token:v1", "json").catch(() => null);
  return acct?.account_id ? `https://dash.cloudflare.com/${acct.account_id}/email-service/routing/destination-addresses` : null;
}

/** Verified and pending destinations, live from Cloudflare (the cache is refreshed on the way). */
export async function destinationsView(env: Env) {
  const rows = await cfPages<{ email: string; verified?: string | null }>(env, "/accounts/{account_id}/email/routing/addresses", 20, 50);
  const verified = [...new Set(rows.filter((r) => r.verified).map((r) => r.email.toLowerCase()))].sort();
  const pending = [...new Set(rows.filter((r) => !r.verified).map((r) => r.email.toLowerCase()))].sort();
  await env.KV.put(DEST_CACHE_KEY, JSON.stringify({ emails: verified, at: nowIso() }), { expirationTtl: DEST_TTL_S }).catch(() => {});
  return { verified, pending, dashboard_url: await destinationsUrl(env) };
}

/**
 * Add a destination address: Cloudflare creates it and emails the owner of that address a verification link; until it is
 * clicked the address is pending and no rule can forward to it. An address Cloudflare already knows is reported as it is.
 */
export async function addDestination(env: Env, body: Body, actor: { sub: string; ip: string }) {
  const raw = str(body, "email", { required: true, max: 254 })!;
  const email = parseAddress(raw)?.address.toLowerCase();
  if (!email) throw new HttpError(422, "validation_error", "email must be one bare address.");
  let verified = false, existed = false;
  try {
    const r = await cfCall<{ email: string; verified?: string | null }>(env, "POST", "/accounts/{account_id}/email/routing/addresses", { email });
    verified = !!r.result?.verified;
  } catch (e) {
    // Already on the account: Cloudflare refuses the duplicate; the list says whether it is verified.
    if (!(e instanceof CfError) || e.status >= 500) throw e;
    const view = await destinationsView(env);
    if (!view.verified.includes(email) && !view.pending.includes(email)) throw new HttpError(422, "provider_refused", `Cloudflare refused the address: ${e.message}`.slice(0, 300));
    existed = true; verified = view.verified.includes(email);
  }
  await env.KV.delete(DEST_CACHE_KEY).catch(() => {});
  await env.DB.batch([auditStatement(env, actor.sub, "destination.add", email, { verified, existed }, actor.ip)]);
  const view = await destinationsView(env);
  return { email, verified, existed, verified_list: view.verified, pending: view.pending, dashboard_url: view.dashboard_url };
}

/** Apps a rule can send mail to: every active app; `webhook` says whether it is also posted to one. */
async function ruleApps(env: Env) {
  return (await env.DB.prepare("SELECT id, name, (webhook_url IS NOT NULL AND webhook_state <> 'off') AS webhook FROM apps WHERE is_system = 0 AND archived_at IS NULL ORDER BY lower(name)").all<{ id: string; name: string; webhook: number | boolean }>()).results
    .map((a) => ({ id: a.id, name: a.name, webhook: !!a.webhook }));
}

export function ruleView(r: RuleRow, appNames: Map<string, string>): RuleView {
  const filter = (() => { try { return (JSON.parse(r.sender_filter_json ?? "[]") as string[]).join("\n"); } catch { return ""; } })();
  return {
    id: r.id, name: r.name, match: r.match_type === "wildcard" ? "wildcard" : "exact", local_part: r.match_value ?? "", sender_filter: filter,
    max_size_mb: r.max_size_bytes === null ? null : Math.round(r.max_size_bytes / (1024 * 1024)),
    action: r.action, target: r.action === "forward" ? r.action_target : r.action === "webhook" ? (r.action_app_id ? appNames.get(r.action_app_id) ?? r.action_target : r.action_target) : null,
    target_id: r.action === "webhook" ? r.action_app_id : null, enabled: !!r.enabled, disabled_reason: r.disabled_reason, hits: r.hits, last_hit_at: r.last_hit_at,
  };
}

export async function getRules(env: Env, domainId: string): Promise<RulesOut> {
  const d = await liveDomain(env, domainId);
  const [rows, apps, dest] = await Promise.all([
    env.DB.prepare("SELECT * FROM rules WHERE domain_id = ?1 ORDER BY position, created_at").bind(d.id).all<RuleRow>(),
    env.DB.prepare("SELECT id, name FROM apps").all<{ id: string; name: string }>(),
    listDestinations(env),
  ]);
  const names = new Map(apps.results.map((a) => [a.id, a.name]));
  return { rules: rows.results.map((r) => ruleView(r, names)), catchall: d.receiving_default, destinations: dest.emails, destinations_url: await destinationsUrl(env), apps: await ruleApps(env), warnings: dest.error ? [dest.error] : [] };
}

interface Incoming { id: string | null; name: string; match_type: "exact" | "wildcard"; match_value: string; sender_filter: string[]; max_size_bytes: number | null; action: RuleRow["action"]; action_target: string | null; action_app_id: string | null; enabled: boolean }

function parseRule(raw: unknown, i: number, apps: { id: string; name: string }[], existing: Map<string, RuleRow>): Incoming {
  const f = (k: string) => `rules[${i}].${k}`;
  if (!raw || typeof raw !== "object") throw invalid(`rules[${i}]`, "must be an object");
  const b = raw as Record<string, unknown>;
  const id = typeof b.id === "string" && /^rule_[0-9A-Z]{26}$/.test(b.id) ? b.id : null; // anything else (null, new_…) is a new rule
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 80) throw invalid(f("name"), "is required (1 to 80 characters)");
  const match = b.match ?? b.match_type;
  if (match !== "exact" && match !== "wildcard") throw invalid(f("match"), "must be exact or wildcard");
  const local = typeof b.local_part === "string" ? b.local_part.trim().toLowerCase() : "";
  if (match === "exact" ? !LOCAL_EXACT.test(local) : !LOCAL_WILD.test(local)) throw invalid(f("local_part"), match === "exact" ? "may use letters, digits, dots, underscores, plus and hyphen (1 to 64)" : "must use exactly one *, at the start or the end");
  let filter: string[] = [];
  if (typeof b.sender_filter === "string") filter = b.sender_filter.split(/[\n,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  else if (Array.isArray(b.sender_filter)) filter = (b.sender_filter as unknown[]).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  else if (b.sender_filter !== undefined && b.sender_filter !== null) throw invalid(f("sender_filter"), "must be a string or a list");
  if (filter.length > MAX_SENDER_FILTER) throw invalid(f("sender_filter"), `takes at most ${MAX_SENDER_FILTER} entries`);
  for (const e of filter) if (!(e.startsWith("@") ? /^@[a-z0-9.-]{1,253}$/.test(e) : ADDR.test(e))) throw invalid(f("sender_filter"), `entry "${e.slice(0, 40)}" is neither an address nor @domain`);
  let size: number | null = null;
  if (b.max_size_mb !== undefined && b.max_size_mb !== null) {
    if (typeof b.max_size_mb !== "number" || !Number.isFinite(b.max_size_mb) || b.max_size_mb < 1 || b.max_size_mb > MAX_SIZE_MB) throw invalid(f("max_size_mb"), `must be 1 to ${MAX_SIZE_MB}`);
    size = Math.round(b.max_size_mb) * 1024 * 1024;
  }
  const action = b.action;
  if (action !== "forward" && action !== "webhook" && action !== "store" && action !== "drop") throw invalid(f("action"), "must be forward, webhook, store or drop");
  let target: string | null = null; let appId: string | null = null;
  if (action === "forward") {
    target = typeof b.target === "string" ? b.target.trim().toLowerCase() : "";
    if (!ADDR.test(target)) throw invalid(f("target"), "must be a destination address");
  }
  const enabled = b.enabled === undefined ? true : b.enabled === true || b.enabled === 1;
  if (action === "webhook") {
    // The name is what the editor changes; `target_id` is what it copied from GET. The name wins when both are given.
    const nameGiven = typeof b.target === "string" && b.target.trim() !== "";
    const byName = nameGiven ? apps.find((a) => a.name.toLowerCase() === (b.target as string).trim().toLowerCase()) : undefined;
    const byId = !nameGiven && typeof b.target_id === "string" ? apps.find((a) => a.id === b.target_id) : undefined;
    const app = byName ?? byId; // a name that resolves to nothing is an error, never a fallback to the stale id
    const prev = id ? existing.get(id) : undefined;
    if (!app) {
      // A disabled rule still pointing at its archived app (apps.archive did that) may be kept as it is, so the rest of the list can be saved; unarchive restores it.
      const kept = prev && prev.action === "webhook" && !enabled && prev.action_app_id && (b.target_id === prev.action_app_id || b.target === prev.action_target);
      if (!kept) throw new HttpError(422, "app_no_webhook", `rules[${i}]: "${String(b.target ?? b.target_id ?? "").slice(0, 60)}" is not an active app.`);
      appId = prev.action_app_id; target = prev.action_target;
    } else { appId = app.id; target = app.name; }
  }
  return { id, name, match_type: match, match_value: local, sender_filter: filter, max_size_bytes: size, action, action_target: target, action_app_id: appId, enabled };
}

/** PUT: validate the final list, check forward targets against the verified destinations (refreshing the cache once), apply the diff in one batch. */
export async function putRules(env: Env, domainId: string, body: unknown, actor: { sub: string; ip: string }): Promise<RulesOut> {
  const d = await liveDomain(env, domainId);
  if (!body || typeof body !== "object") throw invalid("body", "must be a JSON object");
  const b = body as { rules?: unknown; catchall?: unknown };
  if (!Array.isArray(b.rules)) throw invalid("rules", "must be a list");
  if (b.rules.length > MAX_RULES) throw invalid("rules", `takes at most ${MAX_RULES} rules`);
  const catchall = b.catchall === undefined ? d.receiving_default : b.catchall;
  if (catchall !== "drop" && catchall !== "forward_owner" && catchall !== "store") throw invalid("catchall", "must be drop, forward_owner or store");
  const apps = await ruleApps(env);
  const existing = (await env.DB.prepare("SELECT * FROM rules WHERE domain_id = ?1").bind(d.id).all<RuleRow>()).results;
  const byId = new Map(existing.map((r) => [r.id, r]));
  const incoming = b.rules.map((r, i) => parseRule(r, i, apps, byId));
  const forwards = incoming.filter((r) => r.action === "forward").map((r) => r.action_target!);
  if (forwards.length) {
    let dest = await listDestinations(env);
    if (forwards.some((t) => !dest.emails.includes(t))) dest = await listDestinations(env, true);
    if (dest.error) throw new HttpError(502, "provider_error", dest.error);
    const bad = forwards.find((t) => !dest.emails.includes(t));
    if (bad) throw new HttpError(422, "destination_unverified", `${bad} is not a verified destination address in Cloudflare Email Routing. Add and verify it there first.`);
  }
  const seen = new Set<string>();
  for (const r of incoming) {
    if (r.id === null) continue;
    if (!byId.has(r.id)) throw new HttpError(404, "not_found", `Rule ${r.id} does not belong to this domain.`);
    if (seen.has(r.id)) throw invalid("rules", `lists ${r.id} twice`);
    seen.add(r.id);
  }
  const now = nowIso();
  const keep: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  let added = 0, changed = 0;
  incoming.forEach((r, position) => {
    const id = r.id ?? newId("rule");
    keep.push(id);
    const prev = r.id ? byId.get(r.id) : undefined;
    const filterJson = r.sender_filter.length ? JSON.stringify(r.sender_filter) : null;
    if (!prev) added++;
    else if (prev.position !== position || prev.name !== r.name || prev.match_type !== r.match_type || prev.match_value !== r.match_value || prev.sender_filter_json !== filterJson || prev.max_size_bytes !== r.max_size_bytes || prev.action !== r.action || prev.action_target !== r.action_target || prev.action_app_id !== r.action_app_id || !!prev.enabled !== r.enabled) changed++;
    stmts.push(env.DB.prepare(
      `INSERT INTO rules (id, domain_id, position, name, match_type, match_value, sender_filter_json, max_size_bytes, action, action_target, action_app_id, enabled, disabled_reason, hits, last_hit_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, 0, NULL, ?13, ?13)
       ON CONFLICT (id) DO UPDATE SET position = ?3, name = ?4, match_type = ?5, match_value = ?6, sender_filter_json = ?7, max_size_bytes = ?8, action = ?9, action_target = ?10, action_app_id = ?11, enabled = ?12, disabled_reason = CASE WHEN ?12 = 1 THEN NULL ELSE disabled_reason END, updated_at = ?13
       WHERE domain_id = ?2`,
    ).bind(id, d.id, position, r.name, r.match_type, r.match_value, filterJson, r.max_size_bytes, r.action, r.action_target, r.action_app_id, r.enabled ? 1 : 0, now));
  });
  const removed = existing.filter((r) => !keep.includes(r.id)).map((r) => r.id);
  // Delete by the keep-set, not by the ids read before the batch: the list is replaced as of the transaction (two concurrent PUTs cannot leave their union).
  stmts.push(keep.length ? env.DB.prepare(`DELETE FROM rules WHERE domain_id = ?1 AND id NOT IN (${keep.map((_, i) => `?${i + 2}`).join(", ")})`).bind(d.id, ...keep) : env.DB.prepare("DELETE FROM rules WHERE domain_id = ?1").bind(d.id));
  // Written whenever the client said it (not only when it differs from the pre-read value): two concurrent PUTs must each land their own.
  if (b.catchall !== undefined) stmts.push(env.DB.prepare("UPDATE domains SET receiving_default = ?2, updated_at = ?3 WHERE id = ?1 AND removed_at IS NULL").bind(d.id, catchall, now));
  stmts.push(auditStatement(env, actor.sub, "domain.rules", d.id, { name: d.name, rules: incoming.length, added, changed, removed: removed.length, catchall: catchall !== d.receiving_default ? { from: d.receiving_default, to: catchall } : undefined }, actor.ip));
  // One batch: a list the client staged lands whole or not at all (the DELETE goes with the inserts; removed rules cannot be half-removed).
  await env.DB.batch(stmts);
  return getRules(env, d.id);
}
