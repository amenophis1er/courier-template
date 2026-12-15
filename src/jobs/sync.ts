import type { Env } from "../env";
import { cfCall, CfError } from "../cf";
import { nowIso, plusMs } from "../ids";
import type { Lease } from "./scheduled";
import { loadRow, verify, ensureProbeSuppression, systemGrantsSync, describe, listEventSubscriptions, subscriptionHealthy, silentSince, requeueStaleProbe, repairSubscription, dns, isDropDriftReason, DROP_DRIFT_REASON, stageIndex, type DomainRow } from "../domains";
import { openAlert, resolveAlert, type AlertKind } from "../alerts";
import { findDatabase, storedPermissions, confirmedJson, askedJson, recheckDue, providerDown, d1Detail, D1_READ, type D1Info } from "../setup";
import { DB_ALERT_BYTES } from "../overview";
import { syncSuppressions } from "../suppressions";

/**
 * Sync (spec §6.4, every 15 min): per live domain, re-read the sending-domain flags (drift of drop_suppressed_recipients
 * clears the confirmation and rewinds onboarding to dns_ready), the DNS status (drift unverifies), the event subscription
 * (subscription_ok_at only when present, enabled and complete), and the probe suppression (re-created when missing);
 * a lost probe message is re-queued; then the system app's grants follow sendability. Alerts: domain_failed (parked, or a
 * domain that was sendable and is not any more), events_silent, token_failed. Rows only: notices are .
 */
export interface SyncReport { domains: number; drift: number; alerts_opened: number; alerts_resolved: number; token_ok: boolean; suppressions: number | null; suppressions_partial?: boolean; errors: string[] }

export async function sync(env: Env, lease?: Lease): Promise<SyncReport> {
  const report: SyncReport = { domains: 0, drift: 0, alerts_opened: 0, alerts_resolved: 0, token_ok: true, suppressions: null, errors: [] };
  const now = nowIso();
  // Oldest check first; a domain whose check fails still gets its last_checked_at stamped, so no row can starve the others.
  const rows = await env.DB.prepare("SELECT * FROM domains WHERE removed_at IS NULL ORDER BY last_checked_at LIMIT 25").all<DomainRow>();
  let tokenFailed: string | null = null;
  let okCalls = 0;
  const auth = (e: unknown) => e instanceof CfError && (e.status === 401 || e.status === 403 || e.code === 10000 || e.code === 9109 || e.code === 6003);

  let subs: Awaited<ReturnType<typeof listEventSubscriptions>> | null = null;
  try { subs = await listEventSubscriptions(env); okCalls++; } catch (e) { if (auth(e)) tokenFailed = describe(e); report.errors.push(`subscriptions: ${describe(e)}`); }

  for (const r of rows.results) {
    if (lease && Date.now() > lease.stopAt) break;
    report.domains++;
    const stamp = async (set: Record<string, unknown>) => {
      const all: Record<string, unknown> = { last_checked_at: now, ...set };
      const keys = Object.keys(all);
      await env.DB.prepare(`UPDATE domains SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")}, updated_at = ?${keys.length + 2} WHERE id = ?1 AND removed_at IS NULL`).bind(r.id, ...keys.map((k) => all[k]), now).run();
    };
    const parkedRemove = r.onboarding_stage === "failed" && r.onboarding_failed_stage === "remove";
    try {
      // A row whose creation never reached Cloudflare, or whose removal is half done, is not checked: nothing to check, or
      // only another DELETE may move it. Its alert below still opens.
      if (!r.cf_subdomain_id || parkedRemove) { await stamp({}); throw null; }
      interface SubFlags { drop_suppressed_recipients?: boolean; preview_enabled?: boolean }
      let sub: SubFlags | null = null;
      try { sub = (await cfCall<SubFlags>(env, "GET", `/zones/${r.zone_id}/email/sending/subdomains/${r.cf_subdomain_id}`)).result; okCalls++; } catch (e) {
        if (e instanceof CfError && e.status === 404) {
          // The sending domain is gone at Cloudflare: not sendable, parked for the owner to decide (re-create or remove).
          await stamp({ sending_state: "failed", sending_reason: "the sending domain no longer exists at Cloudflare", drop_suppressed_confirmed_at: null, onboarding_stage: "failed", onboarding_failed_stage: "created", onboarding_error: "The sending domain was deleted at Cloudflare. Resume to create it again, or remove the domain." });
          report.drift++;
          throw e;
        }
        throw e;
      }
      const set: Record<string, unknown> = {};
      if (sub?.preview_enabled !== undefined) set.preview_enabled = sub.preview_enabled ? 1 : 0;
      let dropDrift = false;
      if (sub?.drop_suppressed_recipients === false && r.drop_suppressed === 1) {
        // Drift: the flag was turned off in Cloudflare. Unsendable until a probe confirms it again (spec §3.2); every
        // stage from drop_set on is undone, a parked later stage too.
        dropDrift = true;
        set.drop_suppressed = 0; set.drop_suppressed_confirmed_at = null; set.sending_reason = DROP_DRIFT_REASON;
        const at = r.onboarding_stage === "failed" ? stageIndex(r.onboarding_failed_stage ?? "") : stageIndex(r.onboarding_stage);
        if (at >= stageIndex("drop_set")) { set.onboarding_stage = "dns_ready"; set.onboarding_failed_stage = null; set.onboarding_error = null; set.probe_json = null; }
        report.drift++;
      } else if (sub?.drop_suppressed_recipients === true && r.drop_suppressed === 0) set.drop_suppressed = 1;

      // The flag drift is written before the DNS check: a failing dns/status read must not leave the domain sendable.
      // verify() keeps the drop-drift reason when it sees it on the row (a ready DNS does not clear it).
      await stamp(set);
      if (r.onboarding_stage !== "created" && !(r.onboarding_stage === "failed" && (r.onboarding_failed_stage === "records_added" || r.onboarding_failed_stage === "created"))) {
        const before = r.sending_state;
        await verify(env, await loadRow(env, r.id), false);
        okCalls++;
        const after = await loadRow(env, r.id);
        if (before === "verified" && after.sending_state !== "verified") report.drift++;
      }
      if (!dropDrift && (r.onboarding_stage === "done" || r.onboarding_stage === "subscribed")) {
        // Not for a domain removed since this run read it: the removal took the entry away, and it stays away.
        try { if (await env.DB.prepare("SELECT 1 AS x FROM domains WHERE id = ?1 AND removed_at IS NULL").bind(r.id).first()) { await ensureProbeSuppression(env, r.name); okCalls++; } } catch (e) { if (auth(e)) tokenFailed = describe(e); report.errors.push(`${r.name} probe suppression: ${describe(e)}`); }
      }
      if (subs && r.event_subscription_id) {
        const s = subs.find((x) => x.id === r.event_subscription_id) ?? subs.find((x) => x.source?.type === "email.sending" && x.source.domain?.toLowerCase() === r.name);
        if (subscriptionHealthy(s)) await env.DB.prepare("UPDATE domains SET subscription_ok_at = ?2, event_subscription_id = ?3, updated_at = ?2 WHERE id = ?1").bind(r.id, now, s!.id).run();
      }
      // A finished domain without a healthy subscription has no stage left to run: the sync puts it back.
      if (subs && r.onboarding_stage === "done" && !subscriptionHealthy(subs.find((x) => x.id === r.event_subscription_id) ?? subs.find((x) => x.source?.type === "email.sending" && x.source.domain?.toLowerCase() === r.name))) {
        try { if (await repairSubscription(env, r.id)) { okCalls++; report.errors.push(`${r.name}: event subscription put back`); } } catch (e) { if (auth(e)) tokenFailed = describe(e); report.errors.push(`${r.name} event subscription: ${describe(e)}`); }
      }
      if (!dropDrift && r.onboarding_stage === "drop_set" && (await requeueStaleProbe(env, r))) report.errors.push(`${r.name}: probe re-queued`);
    } catch (e) {
      if (e !== null) {
        if (auth(e)) tokenFailed = describe(e);
        report.errors.push(`${r.name}: ${describe(e)}`);
        await stamp({}).catch(() => {});
      }
    }

    // Alerts per domain.
    const cur = await loadRow(env, r.id);
    const sendable = cur.sending_state === "verified" && cur.drop_suppressed === 1 && !!cur.drop_suppressed_confirmed_at;
    const dj = dns(cur);
    // Failed: parked, or a domain that was sendable and is not any more (DNS drift, the drop flag turned off, the subdomain gone).
    const failed = cur.onboarding_stage === "failed" || (!sendable && (!!dj.drift_since || isDropDriftReason(cur) || cur.onboarding_stage === "done"));
    const changed = failed
      ? await openAlert(env, "domain_failed", cur.id, { domain: cur.name, stage: cur.onboarding_stage, failed_stage: cur.onboarding_failed_stage, error: cur.onboarding_error, sending_reason: cur.sending_reason })
      : await resolveAlert(env, "domain_failed", cur.id);
    if (changed) failed ? report.alerts_opened++ : report.alerts_resolved++;
    const silentAt = await silentSince(env, cur, now);
    const sc = silentAt ? await openAlert(env, "events_silent", cur.id, { domain: cur.name, last_send_at: silentAt, events_last_seen_at: cur.events_last_seen_at }) : await resolveAlert(env, "events_silent", cur.id);
    if (sc) silentAt ? report.alerts_opened++ : report.alerts_resolved++;
  }

  const g = await systemGrantsSync(env);
  if (g.added || g.removed) report.errors.push(`system grants: +${g.added} -${g.removed}`);

  // The suppression cache (spec §3.8): the account list, misses counted, two misses and the row goes.
  if (!lease || Date.now() < lease.stopAt) {
    try { const sr = await syncSuppressions(env); report.suppressions = sr.seen; if (sr.partial) report.suppressions_partial = true; okCalls++; } catch (e) { if (auth(e)) tokenFailed = describe(e); report.errors.push(`suppressions: ${describe(e)}`); }
  }

  // Database size: only with "D1: Read" on the token; a failure here is a report line, never a token alert.
  if (!lease || Date.now() < lease.stopAt) {
    try { const m = await measureDatabase(env, now); if (m.measured) okCalls++; if (m.alert === "opened") report.alerts_opened++; if (m.alert === "resolved") report.alerts_resolved++; }
    catch (e) { report.errors.push(`db size: ${describe(e)}`); }
  }

  // Bounce rate (spec §6.4): per app and per domain over the last hour (by the attempt's admission time, indexed; recipients share it), system app excluded, judged only above the minimum.
  try {
    const b = await bounceRateAlerts(env, now);
    report.alerts_opened += b.opened; report.alerts_resolved += b.resolved;
  } catch (e) { report.errors.push(`bounce rate: ${e instanceof Error ? e.message : String(e)}`); }
  // complaint rate, failing app webhooks, apps near their daily budget, old keys still used as their grace ends.
  for (const [name, run] of [["complaint rate", complaintRateAlerts], ["webhooks", webhookFailingAlerts], ["budgets", budgetAlerts], ["key grace", keyGraceAlerts]] as const) {
    try { const c = await run(env, now); report.alerts_opened += c.opened; report.alerts_resolved += c.resolved; }
    catch (e) { report.errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
  }

  if (tokenFailed) {
    report.token_ok = false;
    if (await openAlert(env, "token_failed", "token", { error: tokenFailed })) report.alerts_opened++;
  } else if (okCalls > 0) {
    // Only a run that actually got answers from Cloudflare says the token works.
    await env.DB.prepare("UPDATE settings SET token_checked_at = ?1, updated_at = ?1 WHERE id = 1").bind(now).run();
    if (await resolveAlert(env, "token_failed", "token")) report.alerts_resolved++;
  }
  return report;
}

interface BounceSettings { alert_bounce_rate_pct: number; alert_bounce_min_recipients: number }
interface BounceRow { scope: string; name: string; recipients: number; bounced: number }
const BOUNCED = "('bounced_hard', 'bounced_soft')";

/** Opens `bounce_rate` for every app and domain over the threshold in the last hour, resolves the rest. */
export async function bounceRateAlerts(env: Env, now = nowIso()): Promise<{ opened: number; resolved: number }> {
  const s = (await env.DB.prepare("SELECT alert_bounce_rate_pct, alert_bounce_min_recipients FROM settings WHERE id = 1").first<BounceSettings>()) ?? { alert_bounce_rate_pct: 5, alert_bounce_min_recipients: 20 };
  const since = new Date(Date.parse(now) - 3_600_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT 'app:' || a.app_id AS scope, p.name AS name, COUNT(*) AS recipients, SUM(CASE WHEN r.status IN ${BOUNCED} THEN 1 ELSE 0 END) AS bounced
       FROM attempts a INDEXED BY attempts_created JOIN recipients r ON r.attempt_id = a.id JOIN apps p ON p.id = a.app_id
       WHERE a.created_at >= ?1 AND p.is_system = 0 AND r.status <> 'suppressed' AND a.canceled_at IS NULL AND a.sandbox = 0 GROUP BY a.app_id
     UNION ALL
     SELECT 'domain:' || a.domain_id, d.name, COUNT(*), SUM(CASE WHEN r.status IN ${BOUNCED} THEN 1 ELSE 0 END)
       FROM attempts a INDEXED BY attempts_created JOIN recipients r ON r.attempt_id = a.id JOIN apps p ON p.id = a.app_id JOIN domains d ON d.id = a.domain_id
       WHERE a.created_at >= ?1 AND p.is_system = 0 AND r.status <> 'suppressed' AND a.canceled_at IS NULL AND a.sandbox = 0 GROUP BY a.domain_id`,
  ).bind(since).all<BounceRow>();
  const over = new Set<string>();
  let opened = 0; let resolved = 0;
  for (const r of rows.results) {
    if (r.recipients < s.alert_bounce_min_recipients) continue;
    if (r.bounced * 100 < s.alert_bounce_rate_pct * r.recipients) continue; // exact, not the rounded display value
    const pct = Math.round((r.bounced * 1000) / r.recipients) / 10;
    over.add(r.scope);
    if (await openAlert(env, "bounce_rate", r.scope, { name: r.name, rate_pct: pct, bounced: r.bounced, recipients: r.recipients, threshold_pct: s.alert_bounce_rate_pct, window: "1h" })) opened++;
  }
  const open = await env.DB.prepare("SELECT scope FROM alerts WHERE kind = 'bounce_rate' AND state = 'open'").all<{ scope: string }>();
  for (const o of open.results) if (!over.has(o.scope) && (await resolveAlert(env, "bounce_rate", o.scope))) resolved++;
  return { opened, resolved };
}

/** Opens `kind` for every scope in `over` (with its detail), resolves the open ones that are not over any more. */
async function keepAlerts(env: Env, kind: AlertKind, over: Map<string, unknown>): Promise<{ opened: number; resolved: number }> {
  let opened = 0; let resolved = 0;
  for (const [scope, detail] of over) if (await openAlert(env, kind, scope, detail)) opened++;
  const open = await env.DB.prepare("SELECT scope FROM alerts WHERE kind = ?1 AND state = 'open'").bind(kind).all<{ scope: string }>();
  for (const o of open.results) if (!over.has(o.scope) && (await resolveAlert(env, kind, o.scope))) resolved++;
  return { opened, resolved };
}

/**
 * Complaint rate per app and per domain over 24 hours (complaints arrive late, so an hour would see none), judged above the
 * bounce alert's minimum of recipients. Cloudflare and the mailbox providers ask for under 0.3 %, the default threshold.
 */
export async function complaintRateAlerts(env: Env, now = nowIso()): Promise<{ opened: number; resolved: number }> {
  const s = (await env.DB.prepare("SELECT alert_complaint_rate_pct, alert_bounce_min_recipients FROM settings WHERE id = 1").first<{ alert_complaint_rate_pct: number; alert_bounce_min_recipients: number }>()) ?? { alert_complaint_rate_pct: 0.3, alert_bounce_min_recipients: 20 };
  const since = new Date(Date.parse(now) - 24 * 3_600_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT 'app:' || a.app_id AS scope, p.name AS name, COUNT(*) AS recipients, SUM(CASE WHEN r.status = 'complained' THEN 1 ELSE 0 END) AS complained
       FROM attempts a INDEXED BY attempts_created JOIN recipients r ON r.attempt_id = a.id JOIN apps p ON p.id = a.app_id
       WHERE a.created_at >= ?1 AND p.is_system = 0 AND r.status <> 'suppressed' AND a.canceled_at IS NULL AND a.sandbox = 0 GROUP BY a.app_id
     UNION ALL
     SELECT 'domain:' || a.domain_id, d.name, COUNT(*), SUM(CASE WHEN r.status = 'complained' THEN 1 ELSE 0 END)
       FROM attempts a INDEXED BY attempts_created JOIN recipients r ON r.attempt_id = a.id JOIN apps p ON p.id = a.app_id JOIN domains d ON d.id = a.domain_id
       WHERE a.created_at >= ?1 AND p.is_system = 0 AND r.status <> 'suppressed' AND a.canceled_at IS NULL AND a.sandbox = 0 GROUP BY a.domain_id`,
  ).bind(since).all<{ scope: string; name: string; recipients: number; complained: number }>();
  const over = new Map<string, unknown>();
  for (const r of rows.results) {
    if (r.recipients < s.alert_bounce_min_recipients || !r.complained) continue;
    if (r.complained * 100 < s.alert_complaint_rate_pct * r.recipients) continue;
    over.set(r.scope, { name: r.name, rate_pct: Math.round((r.complained * 1000) / r.recipients) / 10, complained: r.complained, recipients: r.recipients, threshold_pct: s.alert_complaint_rate_pct, window: "24h" });
  }
  return keepAlerts(env, "complaint_rate", over);
}

/** An app whose webhook is failing (a delivery retrying or given up, spec §3.7): open until the endpoint answers again. */
export async function webhookFailingAlerts(env: Env, now = nowIso()): Promise<{ opened: number; resolved: number }> {
  const since = new Date(Date.parse(now) - 24 * 3_600_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT p.id, p.name,
            (SELECT count(*) FROM deliveries d WHERE d.app_id = p.id AND d.state = 'dead' AND d.dead_at >= ?1) AS dead,
            (SELECT d.last_error FROM deliveries d WHERE d.app_id = p.id AND d.last_error IS NOT NULL ORDER BY d.updated_at DESC LIMIT 1) AS last_error
       FROM apps p WHERE p.webhook_state = 'failing' AND p.webhook_url IS NOT NULL AND p.archived_at IS NULL AND p.is_system = 0`,
  ).bind(since).all<{ id: string; name: string; dead: number; last_error: string | null }>();
  return keepAlerts(env, "webhook_failing", new Map(rows.results.map((r) => [`app:${r.id}`, { name: r.name, dead: r.dead, last_error: r.last_error }])));
}

/** An app that has used `alert_quota_pct` of today's daily budget; it resolves on its own the next day (UTC). */
export async function budgetAlerts(env: Env, now = nowIso()): Promise<{ opened: number; resolved: number }> {
  const pct = (await env.DB.prepare("SELECT alert_quota_pct FROM settings WHERE id = 1").first<number>("alert_quota_pct")) ?? 80;
  const rows = await env.DB.prepare(
    `SELECT p.id, p.name, b.used, b.limit_recipients FROM budgets b JOIN apps p ON p.id = b.app_id
      WHERE b.day = ?1 AND p.is_system = 0 AND p.archived_at IS NULL AND b.limit_recipients > 0 AND b.used * 100 >= ?2 * b.limit_recipients`,
  ).bind(now.slice(0, 10), pct).all<{ id: string; name: string; used: number; limit_recipients: number }>();
  return keepAlerts(env, "budget_near", new Map(rows.results.map((r) => [`app:${r.id}`, { name: r.name, used: r.used, limit: r.limit_recipients, pct: Math.round((r.used * 100) / r.limit_recipients), threshold_pct: pct, day: now.slice(0, 10) }])));
}

/** A rotated key used since its rotation and in the last 24 hours, whose grace ends within 24 hours: the app has not switched yet. */
export async function keyGraceAlerts(env: Env, now = nowIso()): Promise<{ opened: number; resolved: number }> {
  const rows = await env.DB.prepare(
    `SELECT k.id, k.prefix, k.grace_until, k.last_used_at, p.id AS app_id, p.name FROM keys k JOIN apps p ON p.id = k.app_id
      WHERE k.state = 'grace' AND k.grace_until > ?1 AND k.grace_until <= ?2 AND k.last_used_at >= ?3 AND k.last_used_at > coalesce(k.rotated_at, k.updated_at) AND p.archived_at IS NULL`,
  ).bind(now, plusMs(now, 24 * 3_600_000), plusMs(now, -24 * 3_600_000)).all<{ id: string; prefix: string; grace_until: string; last_used_at: string; app_id: string; name: string }>();
  return keepAlerts(env, "key_grace", new Map(rows.results.map((r) => [`key:${r.id}`, { app: r.name, app_id: r.app_id, prefix: r.prefix, grace_until: r.grace_until, last_used_at: r.last_used_at }])));
}

/**
 * Writes settings.db_size_bytes_last from Cloudflare's D1 metadata (the only place the size exists) and keeps the db_size
 * alert in step (opens at DB_ALERT_BYTES, resolves below). With a stored test that says the token has D1: Read, every
 * run measures. With one that says it has not, D1 is not called at every run, only asked again now and then, because
 * the stored "failed" can be wrong:
 *   - at every run while the token is less than an hour old (`pending`, see RECHECK_MS): Cloudflare may not have
 *     accepted it for D1 yet;
 *   - then about once a day (RECHECK_DAILY_MS), for a result recorded wrongly earlier, or a permission added since.
 * An answer makes the stored line pass and the database is measured. A refusal is not an error and changes nothing but
 * the time of the daily question; when Cloudflare is down, not even that, so the next run asks again.
 * No stored test for the connected token: nothing is asked.
 */
export async function measureDatabase(env: Env, now = nowIso()): Promise<{ measured: boolean; bytes: number | null; alert: "opened" | "resolved" | null }> {
  const s = await env.DB.prepare("SELECT token_permissions_json, token_fingerprint FROM settings WHERE id = 1").first<{ token_permissions_json: string | null; token_fingerprint: string | null }>();
  const perms = storedPermissions(s?.token_permissions_json, s?.token_fingerprint ?? undefined, Date.parse(now));
  const d1 = perms?.find((p) => p.name === D1_READ);
  const skipped = { measured: false, bytes: null, alert: null } as const;
  if (!d1) return skipped;
  let db: D1Info;
  if (d1.ok) db = await findDatabase(env);
  else {
    if (!d1.pending && !recheckDue(s?.token_permissions_json, Date.parse(now))) return skipped;
    // Only for the token the test was made on: a token connected meanwhile has its own results.
    const store = (json: string | null) => json ? env.DB.prepare("UPDATE settings SET token_permissions_json = ?1, updated_at = ?2 WHERE id = 1 AND token_fingerprint = ?3").bind(json, now, s?.token_fingerprint ?? null).run() : null;
    try { db = await findDatabase(env); }
    catch (e) {
      if (!d1.pending && !providerDown(e)) await store(askedJson(s?.token_permissions_json, now));
      return skipped;
    }
    await store(confirmedJson(s?.token_permissions_json, D1_READ, d1Detail(db)));
  }
  await env.DB.prepare("UPDATE settings SET db_size_bytes_last = ?1, updated_at = ?2 WHERE id = 1").bind(db.file_size, now).run();
  const gb = `${(db.file_size / 1024 ** 3).toFixed(1)} GB`;
  const changed = db.file_size >= DB_ALERT_BYTES ? await openAlert(env, "db_size", "db", { size: gb, bytes: db.file_size, name: db.name }) : await resolveAlert(env, "db_size", "db");
  return { measured: true, bytes: db.file_size, alert: changed ? (db.file_size >= DB_ALERT_BYTES ? "opened" : "resolved") : null };
}
