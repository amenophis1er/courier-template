import type { Env } from "./env";
import { HttpError } from "./http";
import { nowIso } from "./ids";
import { auditStatement } from "./access";
import { queryLog, type LogRow } from "./log";
import { tokenStatus, getCredentials } from "./token";
import { CfError, CfTransportError } from "./cf";
import { explainDnsInline, stageName } from "./reasons";
import { STAGES } from "./domains";

const STAGE_KEYS: string[] = STAGES.map((s) => s.key);
import { syncSuppressions, asOf as suppressionsAsOf, LIVE_SQL } from "./suppressions";
import { openAlert, resolveAlert } from "./alerts";
import { describe } from "./domains";
import { storedPermissions, D1_READ } from "./setup";
import { queueCounts } from "./settings";

/**
 * Overview (04 §2, 07 §3): totals over 24 h and 30 d, what needs attention, the last failures; and the account panel.
 * Cloudflare exposes no quota, allowance or reputation for Email Sending, so the account panel shows what Ownsend can
 * read (token, sending domains, the suppression list) and what it counts itself (bounce and complaint rates over 30 d
 * against Cloudflare's published guidance). Everything is one D1 round trip per panel; nothing here calls Cloudflare
 * except Refresh.
 */

const DAY_MS = 86_400_000;
/** Cloudflare's published guidance for a healthy sender: hard bounces under 2 %, complaints under 0.1 %. */
export const THRESHOLDS = { bounce_rate: 0.02, complaint_rate: 0.001 };
/** Below this many recipients in the window the rates say nothing. */
export const MIN_RECIPIENTS_JUDGED = 100;
export const DB_ALERT_BYTES = 7 * 1024 ** 3;
export const OUTBOX_STUCK_MS = 15 * 60_000;
export const ORPHAN_AGE_MS = 60 * 60_000;
export const LAG_WARN_MS = 30 * 60_000;

export interface Window { attempts: number; recipients_charged: number; delivered: number; bounced: number; complained: number; failed_or_unknown: number; inbound: number }
export interface Attention { kind: string; chip: [string, string]; text: string; href: string; destination: string }

function windowStatement(env: Env, since: string) {
  return env.DB.prepare(
    `SELECT (SELECT count(*) FROM attempts WHERE created_at >= ?1 AND sandbox = 0) AS attempts,
            (SELECT coalesce(sum(charged), 0) FROM attempts WHERE created_at >= ?1 AND refunded_at IS NULL) AS recipients_charged,
            (SELECT count(*) FROM recipients WHERE created_at >= ?1 AND status = 'delivered' AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.id = recipients.attempt_id AND a.sandbox = 1)) AS delivered,
            (SELECT count(*) FROM recipients WHERE created_at >= ?1 AND status IN ('bounced_hard', 'bounced_soft')) AS bounced,
            (SELECT count(*) FROM recipients WHERE created_at >= ?1 AND status = 'complained') AS complained,
            (SELECT count(*) FROM attempts WHERE created_at >= ?1 AND state IN ('failed', 'unknown') AND canceled_at IS NULL AND sandbox = 0 AND coalesce(request_ip, '') <> 'probe') AS failed_or_unknown,
            (SELECT count(*) FROM inbound WHERE created_at >= ?1) AS inbound`,
  ).bind(since);
}

const nextStage = (key: string) => { const i = STAGE_KEYS.indexOf(key); return i >= 0 && i + 1 < STAGE_KEYS.length ? STAGE_KEYS[i + 1] : key; };
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`}`;

export async function needsAttention(env: Env, now = Date.now()): Promise<Attention[]> {
  const nowIsoStr = new Date(now).toISOString();
  const [domains, apps, jobs, stuck, orphans, dl, settings] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, sending_state, sending_reason, receiving_state, receiving_reason, onboarding_stage, onboarding_failed_stage, onboarding_error FROM domains WHERE removed_at IS NULL AND (onboarding_stage = 'failed' OR sending_state <> 'verified' OR receiving_state = 'degraded') ORDER BY name"),
    env.DB.prepare(
      `SELECT a.id, a.name, a.state, a.paused_reason, a.webhook_state, a.daily_budget_recipients,
              (SELECT used FROM budgets b WHERE b.app_id = a.id AND b.day = ?1) AS used,
              (SELECT count(*) FROM deliveries d WHERE d.app_id = a.id AND d.state = 'dead' AND d.updated_at >= ?2) AS dead
       FROM apps a WHERE a.archived_at IS NULL AND a.is_system = 0
         AND (a.state = 'paused' OR a.webhook_state = 'failing' OR (a.daily_budget_recipients IS NOT NULL AND coalesce((SELECT used FROM budgets b WHERE b.app_id = a.id AND b.day = ?1), 0) >= a.daily_budget_recipients))
       ORDER BY a.name`,
    ).bind(nowIsoStr.slice(0, 10), new Date(now - DAY_MS).toISOString()),
    env.DB.prepare("SELECT name, last_error, cursor_json FROM jobs WHERE last_error IS NOT NULL OR name = 'reconcile' ORDER BY name"),
    env.DB.prepare("SELECT count(*) AS n FROM deliveries WHERE state IN ('pending', 'queued') AND updated_at < ?1").bind(new Date(now - OUTBOX_STUCK_MS).toISOString()),
    env.DB.prepare("SELECT count(*) AS n FROM events WHERE attempt_id IS NULL AND received_at < ?1").bind(new Date(now - ORPHAN_AGE_MS).toISOString()),
    env.DB.prepare("SELECT count(*) AS n FROM dead_letters WHERE replayed_at IS NULL"),
    env.DB.prepare("SELECT db_size_bytes_last, token_permissions_json, token_fingerprint FROM settings WHERE id = 1"),
  ]);
  const out: Attention[] = [];
  for (const d of domains.results as { id: string; name: string; sending_state: string; sending_reason: string | null; receiving_state: string; receiving_reason: string | null; onboarding_stage: string; onboarding_failed_stage: string | null; onboarding_error: string | null }[]) {
    if (d.onboarding_stage === "failed") out.push({ kind: "domain_failed", chip: ["onboarding", "failed"], text: d.onboarding_failed_stage === "remove" ? `Removing ${d.name} did not finish${d.onboarding_error ? `: ${explainDnsInline(d.onboarding_error)}` : ""}.` : `Adding ${d.name} stopped at “${stageName(d.onboarding_failed_stage ?? "onboarding")}”${d.onboarding_error ? `: ${explainDnsInline(d.onboarding_error)}` : ""}.`, href: `/app/domains/${d.id}/add`, destination: "Resume" });
    else if (d.sending_state !== "verified" && d.onboarding_stage !== "done") out.push({ kind: "domain_onboarding", chip: ["onboarding", d.onboarding_stage], text: `${d.name} is still being added; the next step is “${stageName(nextStage(d.onboarding_stage))}”.`, href: `/app/domains/${d.id}/add`, destination: "Resume" });
    else if (d.sending_state !== "verified") out.push({ kind: "domain_pending", chip: ["sending", d.sending_state], text: `${d.name} ${d.sending_state === "failed" ? "cannot send" : "cannot send yet"}${d.sending_reason ? `: ${explainDnsInline(d.sending_reason)}` : ""}.`, href: `/app/domains/${d.id}`, destination: "Domain detail" });
    if (d.receiving_state === "degraded") out.push({ kind: "receiving_degraded", chip: ["receiving", "degraded"], text: `Receiving on ${d.name} is degraded${d.receiving_reason ? `: ${d.receiving_reason}` : ""}.`, href: `/app/domains/${d.id}/receiving`, destination: "Domain detail › Receiving" });
  }
  for (const a of apps.results as { id: string; name: string; state: string; paused_reason: string | null; webhook_state: string; daily_budget_recipients: number | null; used: number | null; dead: number }[]) {
    if (a.state === "paused") out.push({ kind: "app_paused", chip: ["app", "paused"], text: `${a.name} is paused${a.paused_reason ? `: ${a.paused_reason}` : ""}.`, href: `/app/apps/${a.id}`, destination: "App detail" });
    if (a.daily_budget_recipients !== null && (a.used ?? 0) >= a.daily_budget_recipients) out.push({ kind: "budget_exhausted", chip: ["budget", "exhausted"], text: `${a.name} has used its daily budget (${a.used} of ${a.daily_budget_recipients} recipients); sends are refused until 00:00 UTC.`, href: `/app/apps/${a.id}/sending`, destination: "App detail › Sending" });
    if (a.webhook_state === "failing") out.push({ kind: "webhook_failing", chip: ["webhook", "failing"], text: `Webhook for ${a.name} is failing${a.dead ? `; ${plural(a.dead, "delivery")} died in the last 24 h` : ""}.`, href: `/app/apps/${a.id}/webhook`, destination: "App detail › Webhook" });
  }
  for (const j of jobs.results as { name: string; last_error: string | null; cursor_json: string | null }[]) {
    if (j.last_error) out.push({ kind: "job_failing", chip: ["job", "failing"], text: `The ${j.name} job failed on its last run: ${j.last_error.slice(0, 200)}`, href: "/app/settings/system#diagnostics", destination: "Settings › Diagnostics" });
    else if (j.name === "reconcile" && j.cursor_json) {
      let lag: number | null = null;
      try { lag = (JSON.parse(j.cursor_json) as { lag_ms?: number | null }).lag_ms ?? null; } catch { lag = null; }
      // lag_ms is the age of the oldest send still awaiting Cloudflare's delivery event, not a job falling behind:
      // name it that way, with what Ownsend does about it (src/jobs/reconcile.ts: rechecks every 2 h, stale after 24 h).
      if (lag !== null && lag > LAG_WARN_MS) {
        const m = Math.round(lag / 60_000), age = m >= 120 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
        out.push({ kind: "reconcile_lag", chip: ["events", "awaiting"], text: `A send from ${age} ago still has no delivery event from Cloudflare. Ownsend keeps asking every 2 hours and marks it stale after a day; the Log shows it as awaiting evidence.`, href: "/app/log", destination: "Log" });
      }
    }
  }
  const n = (r: D1Result<unknown>) => (r.results[0] as { n: number } | undefined)?.n ?? 0;
  if (n(stuck)) out.push({ kind: "outbox_stuck", chip: ["delivery", "pending"], text: `${plural(n(stuck), "webhook delivery")} waited over 15 minutes to be posted; the outbox job may not be running.`, href: "/app/settings/system#diagnostics", destination: "Settings › Diagnostics" });
  if (n(orphans)) out.push({ kind: "orphan_events", chip: ["events", "orphan"], text: `${plural(n(orphans), "event")} from Cloudflare refer to messages Ownsend does not know.`, href: "/app/settings/system#diagnostics", destination: "Settings › Diagnostics" });
  if (n(dl)) out.push({ kind: "dead_letters", chip: ["queue", "dead"], text: `${plural(n(dl), "background task")} could not be done; Diagnostics lists ${n(dl) === 1 ? "it" : "them"}.`, href: "/app/settings/system#diagnostics", destination: "Settings › Diagnostics" });
  const st = settings.results[0] as { db_size_bytes_last: number | null; token_permissions_json: string | null; token_fingerprint: string | null } | undefined;
  // A connected token whose test found no D1: Read: the size is not measured (measureDatabase only asks D1 again once a day), so the limits below never act.
  // Not said of a token connected within the hour, whose D1 line the sync asks again at every run (RECHECK_MS).
  const perms = storedPermissions(st?.token_permissions_json, st?.token_fingerprint ?? undefined);
  const d1 = perms?.find((p) => p.name === D1_READ);
  if (perms && !d1?.ok && !d1?.pending) out.push({ kind: "db_unmeasured", chip: ["storage", "unmeasured"], text: `Ownsend cannot measure its database: its Cloudflare token has no D1: Read. Until it has, the storage limits (alert at 7 GB, bodies stop at 8, sends at 9) ${st?.db_size_bytes_last == null ? "do not apply" : `keep using the last size measured, ${(st.db_size_bytes_last / 1024 ** 3).toFixed(1)} GB`}.`, href: "/app/settings/account#token", destination: "Settings › Cloudflare token" });
  const db = st?.db_size_bytes_last ?? 0;
  if (db >= DB_ALERT_BYTES) out.push({ kind: "db_size", chip: ["alert", "open"], text: `Ownsend's database is ${(db / 1024 ** 3).toFixed(1)} GB: bodies stop at 8 GB, sends at 9 GB. Shorten retention.`, href: "/app/settings/data#retention", destination: "Settings › Retention" });
  return out;
}

/** The last five failures in 24 h: attempts failed or unknown, recipients hard-bounced or complained, inbound not delivered. */
export async function recentFailures(env: Env, now = Date.now()): Promise<LogRow[]> {
  const from = new Date(now - DAY_MS).toISOString();
  const [a, b, c] = await Promise.all([
    queryLog(env, { direction: "out", attempt: ["failed", "unknown"], no_probes: true, from, limit: 5 }),
    queryLog(env, { direction: "out", recipient_outcome: ["bounced_hard", "complained"], from, limit: 5 }),
    queryLog(env, { direction: "in", inbound_outcome: ["forward_failed", "webhook_dead", "unknown"], from, limit: 5 }),
  ]);
  const seen = new Set<string>();
  // "unknown" also matches inbound rows still being processed (outcome NULL, stage received): not failures.
  return [...a.rows, ...b.rows, ...c.rows].filter((r) => !(r.kind === "inbound" && r.state[1] === "received")).filter((r) => !seen.has(r.id) && seen.add(r.id)).sort((x, y) => (x.at === y.at ? (x.id < y.id ? 1 : -1) : x.at < y.at ? 1 : -1)).slice(0, 5);
}

export async function overview(env: Env) {
  const now = Date.now();
  const [w24, w30, last] = await env.DB.batch([
    windowStatement(env, new Date(now - DAY_MS).toISOString()),
    windowStatement(env, new Date(now - 30 * DAY_MS).toISOString()),
    env.DB.prepare("SELECT max(m) AS m FROM (SELECT max(created_at) AS m FROM attempts UNION ALL SELECT max(created_at) FROM inbound UNION ALL SELECT max(received_at) FROM events UNION ALL SELECT max(created_at) FROM rejections)"),
  ]);
  const [needs_attention, recent_failures] = await Promise.all([needsAttention(env, now), recentFailures(env, now)]);
  return {
    totals: { "24h": w24.results[0] as Window, "30d": w30.results[0] as Window, failed_windows: [] as string[] },
    needs_attention, recent_failures,
    last_event_at: (last.results[0] as { m: string | null } | undefined)?.m ?? null,
    generated_at: new Date(now).toISOString(),
  };
}

/* ---------- account panel ---------- */

export type Reputation = "healthy" | "warning" | "at_risk" | "unknown";

export function judge(recipients: number, bounceRate: number, complaintRate: number): Reputation {
  if (recipients < MIN_RECIPIENTS_JUDGED) return "unknown";
  const b = bounceRate >= THRESHOLDS.bounce_rate, c = complaintRate >= THRESHOLDS.complaint_rate;
  if ((b && c) || bounceRate >= 2 * THRESHOLDS.bounce_rate || complaintRate >= 3 * THRESHOLDS.complaint_rate) return "at_risk";
  return b || c ? "warning" : "healthy";
}

export async function accountView(env: Env) {
  const [tok, row, sup, supAt, dom, rates, alert] = await Promise.all([
    tokenStatus(env),
    env.DB.prepare("SELECT token_checked_at, db_size_bytes_last FROM settings WHERE id = 1").first<{ token_checked_at: string | null; db_size_bytes_last: number | null }>(),
    env.DB.prepare(`SELECT count(*) AS n FROM suppressions WHERE ${LIVE_SQL}`).first<{ n: number }>(),
    suppressionsAsOf(env),
    env.DB.prepare("SELECT count(*) AS total, coalesce(sum(CASE WHEN sending_state = 'verified' AND drop_suppressed = 1 AND drop_suppressed_confirmed_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS sendable, coalesce(sum(CASE WHEN receiving_state = 'enabled' THEN 1 ELSE 0 END), 0) AS receiving FROM domains WHERE removed_at IS NULL").first<{ total: number; sendable: number; receiving: number }>(),
    env.DB.prepare(
      `SELECT count(*) AS recipients,
              coalesce(sum(CASE WHEN r.status = 'bounced_hard' THEN 1 ELSE 0 END), 0) AS bounced_hard,
              coalesce(sum(CASE WHEN r.status = 'complained' THEN 1 ELSE 0 END), 0) AS complained
       FROM recipients r JOIN attempts a ON a.id = r.attempt_id
       WHERE r.status IN ('accepted', 'sent', 'delivered', 'deferred', 'bounced_soft', 'bounced_hard', 'failed', 'complained', 'unknown')
         AND r.created_at >= ?1 AND a.app_id <> 'app_system' AND a.canceled_at IS NULL AND a.sandbox = 0`,
    ).bind(new Date(Date.now() - 30 * DAY_MS).toISOString()).first<{ recipients: number; bounced_hard: number; complained: number }>(),
    env.DB.prepare("SELECT detail_json, opened_at FROM alerts WHERE kind = 'token_failed' AND scope = 'token' AND state = 'open'").first<{ detail_json: string | null; opened_at: string }>(),
  ]);
  const recipients = rates?.recipients ?? 0;
  const bounce_rate = recipients ? (rates!.bounced_hard) / recipients : 0;
  const complaint_rate = recipients ? (rates!.complained) / recipients : 0;
  let tokenError: string | null = null;
  if (alert) { try { tokenError = (JSON.parse(alert.detail_json ?? "{}") as { error?: string }).error ?? "refused"; } catch { tokenError = "refused"; } }
  const stamps = [row?.token_checked_at ?? null, supAt].filter((x): x is string => !!x).sort();
  return {
    as_of: stamps.length ? stamps[stamps.length - 1] : null,
    account_id: tok.connected ? tok.account_id ?? null : null,
    token: { connected: tok.connected, fingerprint: tok.connected ? tok.fingerprint ?? null : null, checked_at: row?.token_checked_at ?? null, ok: tok.connected && !alert, error: tok.connected ? tokenError : null, failing_since: tok.connected ? alert?.opened_at ?? null : null },
    domains: { total: dom?.total ?? 0, sendable: dom?.sendable ?? 0, receiving: dom?.receiving ?? 0 },
    suppressions: { count: sup?.n ?? 0, as_of: supAt },
    rates: { window_days: 30, recipients, bounced_hard: rates?.bounced_hard ?? 0, complained: rates?.complained ?? 0, bounce_rate, complaint_rate, thresholds: THRESHOLDS, min_recipients: MIN_RECIPIENTS_JUDGED },
    reputation: { status: judge(recipients, bounce_rate, complaint_rate) },
    db: { size_bytes: row?.db_size_bytes_last ?? null },
  };
}

/**
 * POST /api/account/refresh: reads Cloudflare now. The suppression sync is the read (it proves the token and refreshes
 * the mirror); a 401/403 marks the token failed, a 5xx or no answer is 502 and nothing is judged.
 */
export async function refreshAccount(env: Env, actor: { sub: string; ip: string }) {
  await getCredentials(env);
  const now = nowIso();
  let tokenError: string | null = null;
  try { await syncSuppressions(env); }
  catch (e) {
    if (e instanceof CfError && (e.status === 401 || e.status === 403)) tokenError = describe(e);
    else if (e instanceof CfTransportError || e instanceof CfError) throw new HttpError(502, "provider_error", `Cloudflare did not answer properly, nothing was judged: ${describe(e)}`.slice(0, 1024));
    else throw e;
  }
  if (tokenError) await openAlert(env, "token_failed", "token", { error: tokenError });
  else {
    await env.DB.prepare("UPDATE settings SET token_checked_at = ?1, updated_at = ?1 WHERE id = 1").bind(now).run();
    // One read proves the token works for sending, not that every required group is there: an alert opened by a
    // permission test stays until a test passes (or a new token is connected).
    const tok = await tokenStatus(env);
    const s = await env.DB.prepare("SELECT token_permissions_json FROM settings WHERE id = 1").first<{ token_permissions_json: string | null }>();
    const perms = storedPermissions(s?.token_permissions_json, tok.fingerprint);
    if (!perms || !perms.some((c) => c.required && !c.ok)) await resolveAlert(env, "token_failed", "token");
  }
  await auditStatement(env, actor.sub, "account.refresh", null, { token_ok: !tokenError }, actor.ip).run();
  return accountView(env);
}
