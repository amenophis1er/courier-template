import type { Env } from "./env";
import { nowIso } from "./ids";
import { alertView, type AlertRow } from "./alerts";
import { sendEmail } from "./send/send";
import type { Authed, AppRow, KeyRow } from "./keys";
import { SYSTEM_APP_ID } from "./apps";
import { HttpError } from "./http";

/**
 * Alert notices (spec §3.9, §6.4): opening an alert sends a notice to the owner, resolving it a recovery notice; both
 * go through the system app on the normal send path (idempotency, log, events). Cooldown per (kind, scope): an alert
 * that re-opens within `alert_cooldown_hours` of the last notice for the same (kind, scope) is held (no mail, no
 * recovery later). Without a sendable domain or an owner address nothing is sent and the alert waits for the next run.
 * The Idempotency-Key is `alert:<id>:open|resolved:<hour>`, so a crash between the send and the stamp cannot mail twice
 * (the replay answers), while a provider failure is tried again fresh the next hour. A 202 `unknown` counts as sent: nothing can
 * tell. A refusal by configuration (4xx) gives up on that notice and reports it, so one bad row never blocks the rest.
 */
export const NOTICES_PER_RUN = 20;
export interface NoticeReport { sent: number; held: number; skipped: number; errors: string[]
  /** Nothing can be sent yet (no owner address, no sendable domain): the rows wait, the run is not an error. */
  waiting?: string;
}

/** The system app's identity for the send path: it has no key (spec §3.3), so the key is a fixed marker. */
export const SYSTEM_KEY: KeyRow = { id: "key_system", app_id: SYSTEM_APP_ID, name: null, prefix: "system", hash: "", state: "active", grace_until: null, last_used_at: null, revoked_at: null, created_at: "", updated_at: "" };
export async function systemAuthed(env: Env): Promise<Authed | null> {
  const app = await env.DB.prepare("SELECT * FROM apps WHERE id = ?1").bind(SYSTEM_APP_ID).first<AppRow>();
  return app ? { app, key: SYSTEM_KEY } : null;
}

/** The oldest sendable domain the system app may send from, as `courier@<name>`. */
export async function systemSender(env: Env): Promise<string | null> {
  const d = await env.DB.prepare(
    "SELECT d.name FROM domains d JOIN grants g ON g.domain_id = d.id AND g.app_id = ?1 WHERE d.removed_at IS NULL AND d.sending_state = 'verified' AND d.drop_suppressed = 1 AND d.drop_suppressed_confirmed_at IS NOT NULL ORDER BY d.created_at LIMIT 1",
  ).bind(SYSTEM_APP_ID).first<{ name: string }>();
  return d ? `courier@${d.name}` : null;
}

interface Settings { alert_to: string | null; owner_email: string | null; alert_cooldown_hours: number }

/** Idempotency bucket: one real send per alert, per notice kind, per hour. A crash after the send replays within the hour; a refusal is retried fresh the next hour. */
export const hourBucket = (now = new Date()) => now.toISOString().slice(0, 13);

export async function sendAlertNotices(env: Env, host?: string, bucket = hourBucket(), stopAt = Infinity): Promise<NoticeReport> {
  const report: NoticeReport = { sent: 0, held: 0, skipped: 0, errors: [] };
  const now = nowIso();
  const settings = await env.DB.prepare("SELECT alert_to, owner_email, alert_cooldown_hours FROM settings WHERE id = 1").first<Settings>();
  const to = settings?.alert_to || settings?.owner_email || null;
  const cooldownMs = Math.max(0, settings?.alert_cooldown_hours ?? 6) * 3_600_000;

  // Resolved before anyone was told: nothing to recover from.
  const quiet = await env.DB.prepare("UPDATE alerts SET recovery_notified_at = ?1 WHERE state = 'resolved' AND recovery_notified_at IS NULL AND last_notified_at IS NULL").bind(now).run();
  report.skipped += quiet.meta.changes;

  const due = await env.DB.prepare(
    `SELECT * FROM alerts WHERE (state = 'open' AND last_notified_at IS NULL) OR (state = 'resolved' AND recovery_notified_at IS NULL) ORDER BY opened_at LIMIT ${NOTICES_PER_RUN}`,
  ).all<AlertRow & { last_notified_at: string | null; recovery_notified_at: string | null }>();
  if (!due.results.length) return report;

  let authed: Authed | null = null; let from: string | null = null;
  const ready = async () => {
    if (authed && from) return true;
    authed ??= await systemAuthed(env);
    from ??= await systemSender(env);
    if (!to) report.waiting = "no owner address (alert_to or owner_email)";
    else if (!from) report.waiting = "no sendable domain for the system app";
    return !!(authed && from && to);
  };

  for (const a of due.results) {
    if (Date.now() > stopAt) break; // the lease's cut-off: the rest waits for the next run
    const opening = a.state === "open";
    if (opening) {
      // Cooldown: the last notice for this (kind, scope) on another row.
      const prev = await env.DB.prepare("SELECT MAX(last_notified_at) AS at FROM alerts WHERE kind = ?1 AND scope = ?2 AND id != ?3 AND last_notified_at IS NOT NULL").bind(a.kind, a.scope, a.id).first<{ at: string | null }>();
      if (prev?.at && Date.parse(prev.at) > Date.now() - cooldownMs) {
        // Held: no mail now and no recovery mail later; stamped with the previous notice's time so the cooldown chain does not extend.
        const r = await env.DB.prepare("UPDATE alerts SET last_notified_at = ?2, recovery_notified_at = ?3 WHERE id = ?1 AND last_notified_at IS NULL").bind(a.id, prev.at, now).run();
        if (r.meta.changes) report.held++;
        continue;
      }
    }
    if (!(await ready())) break;
    const v = alertView(a);
    const link = v.link ? (host ? `https://${host}${v.link}` : v.link) : null;
    // One line, no control characters (the send path refuses them), cut by code points.
    const line = v.text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    const subject = [...(opening ? `[Courier] ${line}` : `[Courier] Resolved: ${line}`)].slice(0, 200).join("");
    const text = opening
      ? `Courier opened an alert.\n\n${v.text}\n\nKind: ${a.kind}\nScope: ${a.scope}\nSince: ${a.opened_at}${link ? `\n\nOpen: ${link}` : ""}\n\nYou get one notice per alert; a recovery notice follows when it resolves.`
      : `Courier resolved an alert.\n\n${v.text}\n\nKind: ${a.kind}\nScope: ${a.scope}\nOpened: ${a.opened_at}\nResolved: ${a.resolved_at ?? now}${link ? `\n\nSee: ${link}` : ""}`;
    const key = `alert:${a.id}:${opening ? "open" : "resolved"}:${bucket}`;
    const req = new Request(`https://${host ?? "courier.internal"}/api/emails`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ from: `Courier <${from}>`, to: [to], subject, text, tags: [{ name: "courier", value: "alert" }] }),
    });
    try {
      const out = await sendEmail(env, authed!, req, "", { ownHost: host });
      if (out.status >= 200 && out.status < 300) {
        const col = opening ? "last_notified_at" : "recovery_notified_at";
        await env.DB.prepare(`UPDATE alerts SET ${col} = ?2 WHERE id = ?1 AND ${col} IS NULL`).bind(a.id, now).run();
        report.sent++;
      } else report.errors.push(`${a.id}: ${out.status} ${String(out.body.name ?? "")}`);
    } catch (e) {
      if (e instanceof HttpError && e.name === "invalid_idempotent_request") {
        // The key is taken from earlier this hour and the alert's detail changed since. What the earlier attempt stored decides:
        // accepted or unanswered → it went (a crash before the stamp); refused → that refusal is handled below like a fresh one.
        const prev = await env.DB.prepare("SELECT response_status FROM idem WHERE app_id = ?1 AND key = ?2").bind(authed!.app.id, `k:${key}`).first<{ response_status: number | null }>();
        const status = prev?.response_status ?? 0;
        if (status < 400) {
          const col = opening ? "last_notified_at" : "recovery_notified_at";
          await env.DB.prepare(`UPDATE alerts SET ${col} = ?2 WHERE id = ?1 AND ${col} IS NULL`).bind(a.id, now).run();
          report.sent++;
          continue;
        }
        e = new HttpError(status, "notice_refused_earlier", `the notice sent earlier this hour was refused (${status})`);
      }
      report.errors.push(`${a.id}: ${e instanceof HttpError ? `${e.statusCode} ${e.name}: ${e.message}` : e instanceof Error ? e.message : String(e)}`.slice(0, 300));
      if (!(e instanceof HttpError)) break; // storage or a bug: stop the run, the rows wait
      if (e.statusCode < 500 && e.name !== "concurrent_idempotent_requests") { // an in-flight earlier attempt is not a refusal: decided later, the row waits
        // A refusal by configuration (the owner's address suppressed, the sender refused): retrying every 15 min would never
        // succeed and would bury newer alerts behind this one. The row is stamped; the error is in the sync report.
        const col = opening ? "last_notified_at" : "recovery_notified_at";
        await env.DB.prepare(`UPDATE alerts SET ${col} = ?2 WHERE id = ?1 AND ${col} IS NULL`).bind(a.id, now).run();
      }
    }
  }
  return report;
}
