import type { Env } from "./env";
import { nowIso } from "./ids";
import { alertView, type AlertRow } from "./alerts";
import { sendEmail } from "./send/send";
import type { Authed, AppRow, KeyRow } from "./keys";
import { SYSTEM_APP_ID } from "./apps";
import { HttpError } from "./http";
import { open as unseal } from "./crypto";
import { signPayload, WEBHOOK_TIMEOUT_MS } from "./webhooks";
import { outbound } from "./outbound";
import { checkOutboundUrl } from "./urlpolicy";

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
  /** , present only when non-zero: notices of muted kinds, rows in a digest, webhook posts made and failed. */
  muted?: number; digest?: number; hooks?: number; hook_errors?: string[];
  /** Quiet hours: nothing is sent; the rows wait and go out together afterwards. */
  quiet?: string;
}
/** At this many emails due in one run, they go out as one digest (after quiet hours, or a burst of alerts). */
export const DIGEST_MIN = 3;
/** The webhook is retried every run (15 min) for this long after the alert opened or resolved, then given up. */
export const HOOK_GIVE_UP_MS = 24 * 3_600_000;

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

interface Settings {
  alert_to: string | null; owner_email: string | null; alert_cooldown_hours: number;
  alert_kinds_off: string | null; alert_quiet_start: number | null; alert_quiet_end: number | null; alert_quiet_tz: string | null;
  alert_webhook_url: string | null; alert_webhook_secret_ct: string | null; alert_webhook_secret_iv: string | null;
}
type DueRow = AlertRow & { last_notified_at: string | null; recovery_notified_at: string | null; hook_notified_at: string | null; hook_recovery_notified_at: string | null; hook_attempts: number; hook_error: string | null; hook_sent_at: string | null };

/** Idempotency bucket: one real send per alert, per notice kind, per hour. A crash after the send replays within the hour; a refusal is retried fresh the next hour. */
export const hourBucket = (now = new Date()) => now.toISOString().slice(0, 13);

/** The hour (0-23) at `at` in the time zone; UTC when the zone is unknown. */
export function hourIn(at: Date, tz: string | null): number {
  try { return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz || "UTC", hour: "numeric", hourCycle: "h23" }).format(at)) % 24; }
  catch { return at.getUTCHours(); }
}
/** Inside quiet hours [start, end), which may run over midnight (22 → 7). */
export function inQuietHours(at: Date, s: { alert_quiet_start: number | null; alert_quiet_end: number | null; alert_quiet_tz: string | null }): boolean {
  if (s.alert_quiet_start === null || s.alert_quiet_end === null || s.alert_quiet_start === s.alert_quiet_end) return false;
  const h = hourIn(at, s.alert_quiet_tz);
  return s.alert_quiet_start < s.alert_quiet_end ? h >= s.alert_quiet_start && h < s.alert_quiet_end : h >= s.alert_quiet_start || h < s.alert_quiet_end;
}
const mutedKinds = (raw: string | null) => { try { const v = JSON.parse(raw || "[]"); return new Set(Array.isArray(v) ? (v as string[]) : []); } catch { return new Set<string>(); } };

/** The alert's notice, for email and webhook alike: one line, no control characters (the send path refuses them). */
function noticeText(a: AlertRow, opening: boolean, host: string | undefined, now: string) {
  const v = alertView(a);
  const link = v.link ? (host ? `https://${host}${v.link}` : v.link) : null;
  const line = v.text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const subject = [...(opening ? `[Ownsend] ${line}` : `[Ownsend] Resolved: ${line}`)].slice(0, 200).join("");
  const text = opening
    ? `Ownsend opened an alert.\n\n${v.text}\n\nKind: ${a.kind}\nScope: ${a.scope}\nSince: ${a.opened_at}${link ? `\n\nOpen: ${link}` : ""}\n\nYou get one notice per alert; a recovery notice follows when it resolves.`
    : `Ownsend resolved an alert.\n\n${v.text}\n\nKind: ${a.kind}\nScope: ${a.scope}\nOpened: ${a.opened_at}\nResolved: ${a.resolved_at ?? now}${link ? `\n\nSee: ${link}` : ""}`;
  return { line, subject, text, link, view: v };
}

export async function sendAlertNotices(env: Env, host?: string, bucket = hourBucket(), stopAt = Infinity, at = new Date()): Promise<NoticeReport> {
  const report: NoticeReport = { sent: 0, held: 0, skipped: 0, errors: [] };
  const now = at.toISOString();
  const settings = await env.DB.prepare("SELECT * FROM settings WHERE id = 1").first<Settings>();
  const to = settings?.alert_to || settings?.owner_email || null;
  const cooldownMs = Math.max(0, (settings as { alert_cooldown_hours?: number } | null)?.alert_cooldown_hours ?? 6) * 3_600_000;
  const muted = mutedKinds(settings?.alert_kinds_off ?? null);
  const hookOn = !!(settings?.alert_webhook_url && settings.alert_webhook_secret_ct && settings.alert_webhook_secret_iv);

  // Resolved before anyone was told: nothing to recover from, on either channel.
  const quietSkip = await env.DB.prepare("UPDATE alerts SET recovery_notified_at = ?1 WHERE state = 'resolved' AND recovery_notified_at IS NULL AND last_notified_at IS NULL").bind(now).run();
  report.skipped += quietSkip.meta.changes;
  await env.DB.prepare("UPDATE alerts SET hook_recovery_notified_at = ?1 WHERE state = 'resolved' AND hook_recovery_notified_at IS NULL AND hook_notified_at IS NULL").bind(now).run();
  // No webhook configured: nothing is owed to it, so setting one up later does not replay old alerts.
  // Its recovery is stamped too, open or not: a webhook set up later never hears "resolved" for an opening it never got.
  if (!hookOn) await env.DB.prepare("UPDATE alerts SET hook_notified_at = coalesce(hook_notified_at, ?1), hook_recovery_notified_at = coalesce(hook_recovery_notified_at, ?1) WHERE hook_notified_at IS NULL OR hook_recovery_notified_at IS NULL").bind(now).run();

  // Each channel picks its own due rows, so rows one channel cannot deliver (no sendable domain) never starve the other.
  const [emailRows, hookRows] = await Promise.all([
    env.DB.prepare(`SELECT * FROM alerts WHERE (state = 'open' AND last_notified_at IS NULL) OR (state = 'resolved' AND recovery_notified_at IS NULL) ORDER BY opened_at LIMIT ${NOTICES_PER_RUN}`).all<DueRow>(),
    hookOn ? env.DB.prepare(`SELECT * FROM alerts WHERE (state = 'open' AND hook_notified_at IS NULL) OR (state = 'resolved' AND hook_recovery_notified_at IS NULL) ORDER BY opened_at LIMIT ${NOTICES_PER_RUN}`).all<DueRow>() : Promise.resolve({ results: [] as DueRow[] }),
  ]);
  const byId = new Map<string, DueRow>();
  for (const r of [...emailRows.results, ...hookRows.results]) byId.set(r.id, r);
  const due = { results: [...byId.values()].sort((x, y) => (x.opened_at < y.opened_at ? -1 : x.opened_at > y.opened_at ? 1 : 0)) };
  if (!due.results.length) return report;

  // Quiet hours: nothing goes out; the rows wait (one that resolves meanwhile is never announced at all) and leave together.
  if (settings && inQuietHours(at, settings)) {
    report.quiet = `quiet hours (${settings.alert_quiet_start}:00-${settings.alert_quiet_end}:00 ${settings.alert_quiet_tz || "UTC"})`;
    return report;
  }

  // One decision per row: muted, held by the cooldown, or announced (on each channel not yet done).
  const stamp = (id: string, cols: string[]) => env.DB.prepare(`UPDATE alerts SET ${cols.map((c) => `${c} = coalesce(${c}, ?2)`).join(", ")} WHERE id = ?1`).bind(id, now).run();
  const emailDue: DueRow[] = []; const hookDue: DueRow[] = [];
  for (const a of due.results) {
    const opening = a.state === "open";
    if (muted.has(a.kind)) {
      // Muted: stamped on both channels as told, for the opening and its recovery.
      await stamp(a.id, ["last_notified_at", "recovery_notified_at", "hook_notified_at", "hook_recovery_notified_at"]);
      report.muted = (report.muted ?? 0) + 1;
      continue;
    }
    if (opening && a.last_notified_at === null && (!hookOn || a.hook_notified_at === null)) {
      // Cooldown: the last notice for this (kind, scope) on another row, by email or delivered to the webhook.
      const prev = await env.DB.prepare("SELECT MAX(max(coalesce(last_notified_at, ''), coalesce(hook_sent_at, ''))) AS at FROM alerts WHERE kind = ?1 AND scope = ?2 AND id != ?3 AND (last_notified_at IS NOT NULL OR hook_sent_at IS NOT NULL)").bind(a.kind, a.scope, a.id).first<{ at: string | null }>();
      if (prev?.at && Date.parse(prev.at) > at.getTime() - cooldownMs) {
        // Held: no notice now and no recovery later; stamped with the previous notice's time so the cooldown chain does not extend.
        const r = await env.DB.prepare("UPDATE alerts SET last_notified_at = ?2, recovery_notified_at = ?3, hook_notified_at = coalesce(hook_notified_at, ?3), hook_recovery_notified_at = coalesce(hook_recovery_notified_at, ?3) WHERE id = ?1 AND last_notified_at IS NULL").bind(a.id, prev.at, now).run();
        if (r.meta.changes) report.held++;
        continue;
      }
    }
    if (opening ? a.last_notified_at === null : a.recovery_notified_at === null) emailDue.push(a);
    if (hookOn && (opening ? a.hook_notified_at === null : a.hook_recovery_notified_at === null)) hookDue.push(a);
  }

  await emailNotices(env, report, emailDue, { to, host, bucket, stopAt, now });
  if (hookOn && hookDue.length) await hookNotices(env, report, hookDue, settings!, { host, stopAt, now, at });
  return report;
}

/** Email: one notice per alert, or one digest when DIGEST_MIN or more are due (after quiet hours, or a burst). */
async function emailNotices(env: Env, report: NoticeReport, rows: DueRow[], o: { to: string | null; host?: string; bucket: string; stopAt: number; now: string }) {
  if (!rows.length) return;
  const authed = await systemAuthed(env);
  const from = await systemSender(env);
  if (!o.to) { report.waiting = "no owner address (alert_to or owner_email)"; return; }
  if (!from) { report.waiting = "no sendable domain for the system app"; return; }
  if (!authed) return;
  const col = (a: DueRow) => (a.state === "open" ? "last_notified_at" : "recovery_notified_at");
  const doneStmt = (a: DueRow) => env.DB.prepare(`UPDATE alerts SET ${col(a)} = ?2 WHERE id = ?1 AND ${col(a)} IS NULL`).bind(a.id, o.now);
  const done = (a: DueRow) => doneStmt(a).run();
  const sendDigest = async (members: DueRow[], key: string) => {
    const parts = members.map((a) => noticeText(a, a.state === "open", o.host, o.now));
    const opened = members.filter((a) => a.state === "open").length; const resolved = members.length - opened;
    const subject = `[Ownsend] ${[opened ? `${opened} alert${opened === 1 ? "" : "s"} opened` : "", resolved ? `${resolved} resolved` : ""].filter(Boolean).join(", ")}`;
    const text = `Ownsend has ${members.length} alert notices for you.\n\n${members.map((a, i) => `${a.state === "open" ? "Opened" : "Resolved"}: ${parts[i].line}${parts[i].link ? `\n  ${parts[i].link}` : ""}`).join("\n\n")}\n\nEach alert gets one notice; a recovery notice follows when it resolves.`;
    const outcome = await sendOne(env, authed, report, { from, to: o.to!, subject, text, key, host: o.host, label: "digest" });
    // Stamped together: a digest is never half done.
    if (outcome === "sent" || outcome === "refused") { await env.DB.batch(members.map(doneStmt)); if (outcome === "sent") { report.sent += members.length; report.digest = (report.digest ?? 0) + members.length; } }
    return outcome;
  };
  if (rows.length >= DIGEST_MIN) {
    if (Date.now() >= o.stopAt) return;
    // Same members in the same hour, same key: a retry after a send whose stamps were lost is answered from the first.
    const ids = rows.map((a) => `${a.id}:${a.state}`).sort().join(",");
    await sendDigest(rows, `alert-digest:${await shortHash(ids)}:${o.bucket}`);
    return;
  }
  for (const a of rows) {
    if (Date.now() > o.stopAt) break; // the lease's cut-off: the rest waits for the next run
    const opening = a.state === "open";
    const n = noticeText(a, opening, o.host, o.now);
    const outcome = await sendOne(env, authed, report, { from, to: o.to, subject: n.subject, text: n.text, key: `alert:${a.id}:${opening ? "open" : "resolved"}:${o.bucket}`, host: o.host, label: a.id });
    if (outcome === "sent") { await done(a); report.sent++; }
    else if (outcome === "refused") await done(a);
    else if (outcome === "stop") break;
  }
}

async function shortHash(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(d.slice(0, 8), (x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * One email through the system app. sent: accepted (or accepted earlier this hour); refused: a refusal by configuration
 * (4xx), given up and reported so one bad row never blocks the rest; retry: try again next run; stop: storage or a bug.
 */
async function sendOne(env: Env, authed: Authed, report: NoticeReport, m: { from: string; to: string; subject: string; text: string; key: string; host?: string; label: string }): Promise<"sent" | "refused" | "retry" | "stop"> {
  const req = new Request(`https://${m.host ?? "courier.internal"}/api/emails`, {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": m.key },
    body: JSON.stringify({ from: `Ownsend <${m.from}>`, to: [m.to], subject: m.subject, text: m.text, tags: [{ name: "courier", value: "alert" }] }),
  });
  try {
    const out = await sendEmail(env, authed, req, "", { ownHost: m.host });
    if (out.status >= 200 && out.status < 300) return "sent"; // a 202 `unknown` counts as sent: nothing can tell
    report.errors.push(`${m.label}: ${out.status} ${String(out.body.name ?? "")}`);
    return "retry";
  } catch (e) {
    if (e instanceof HttpError && e.name === "invalid_idempotent_request") {
      // The key is taken from earlier this hour and the alert's detail changed since. What the earlier attempt stored decides:
      // accepted or unanswered → it went (a crash before the stamp); refused → that refusal is handled below like a fresh one.
      const prev = await env.DB.prepare("SELECT response_status FROM idem WHERE app_id = ?1 AND key = ?2").bind(authed.app.id, `k:${m.key}`).first<{ response_status: number | null }>();
      const status = prev?.response_status ?? 0;
      if (status < 400) return "sent";
      e = new HttpError(status, "notice_refused_earlier", `the notice sent earlier this hour was refused (${status})`);
    }
    report.errors.push(`${m.label}: ${e instanceof HttpError ? `${e.statusCode} ${e.name}: ${e.message}` : e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    if (!(e instanceof HttpError)) return "stop"; // storage or a bug: stop the run, the rows wait
    // An in-flight earlier attempt is not a refusal: decided later, the row waits. Other 4xx: retrying every 15 min would never succeed.
    return e.statusCode < 500 && e.name !== "concurrent_idempotent_requests" ? "refused" : "retry";
  }
}

/** The alert webhook's body: Slack reads `text`, Discord `content`; everything else is in `data`. No secrets, no message bodies. */
export function hookPayload(type: "alert.opened" | "alert.resolved" | "alert.test", a: AlertRow | null, host: string | undefined, now: string) {
  if (!a) {
    const text = "Ownsend: test alert. If you can read this, alerts reach this webhook.";
    return { type, created_at: now, text, content: text, data: { courier: host ?? null } };
  }
  const n = noticeText(a, type === "alert.opened", host, now);
  const text = `${type === "alert.opened" ? "Ownsend alert" : "Ownsend, resolved"}: ${n.line}${n.link ? ` ${n.link}` : ""}`;
  return { type, created_at: now, text, content: text.slice(0, 2000), data: { id: a.id, kind: a.kind, scope: a.scope, state: a.state, opened_at: a.opened_at, resolved_at: a.resolved_at, text: n.view.text, link: n.link, courier: host ?? null } };
}

/** POST one signed alert payload. Never throws: { ok, status, error }. */
export async function postAlertHook(env: Env, s: Pick<Settings, "alert_webhook_url" | "alert_webhook_secret_ct" | "alert_webhook_secret_iv">, eventId: string, payload: unknown, ownHost?: string): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  let url: URL;
  try { url = checkOutboundUrl(s.alert_webhook_url ?? "", "alerts.webhook_url", ownHost); } catch (e) { return { ok: false, status: null, error: e instanceof HttpError ? e.message : "URL refused" }; }
  let secret: string;
  try { secret = await unseal(env, { ciphertext: s.alert_webhook_secret_ct!, iv: s.alert_webhook_secret_iv! }); } catch { return { ok: false, status: null, error: "the signing secret cannot be read; issue a new one" }; }
  const body = JSON.stringify(payload);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const res = await outbound.fetch(url, { method: "POST", redirect: "manual", signal: ctrl.signal, body,
      headers: { "Content-Type": "application/json", "User-Agent": `Courier/${env.COURIER_VERSION ?? "dev"}`, "Courier-Signature": await signPayload([secret], body), "Courier-Event-Id": eventId } });
    await res.body?.cancel().catch(() => {});
    return res.status >= 200 && res.status < 300 ? { ok: true, status: res.status, error: null } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: null, error: ctrl.signal.aborted ? "timed out after 10 s" : `network error: ${e instanceof Error ? e.message : String(e)}` };
  } finally { clearTimeout(timer); }
}

/** Webhook: one signed POST per notice, tried every run until it answers 2xx or HOOK_GIVE_UP_MS has passed. */
async function hookNotices(env: Env, report: NoticeReport, rows: DueRow[], s: Settings, o: { host?: string; stopAt: number; now: string; at: Date }) {
  for (const a of rows) {
    if (Date.now() > o.stopAt) break;
    const opening = a.state === "open";
    const col = opening ? "hook_notified_at" : "hook_recovery_notified_at";
    const r = await postAlertHook(env, s, `alert_${a.id}_${opening ? "opened" : "resolved"}`, hookPayload(opening ? "alert.opened" : "alert.resolved", a, o.host, o.now), o.host);
    if (r.ok) {
      await env.DB.prepare(`UPDATE alerts SET ${col} = ?2, hook_attempts = 0, hook_error = NULL${opening ? ", hook_sent_at = ?2" : ""} WHERE id = ?1 AND ${col} IS NULL`).bind(a.id, o.now).run();
      report.hooks = (report.hooks ?? 0) + 1;
      continue;
    }
    (report.hook_errors ??= []).push(`${a.id}: ${r.error}`.slice(0, 300));
    const since = Date.parse((opening ? a.opened_at : a.resolved_at) ?? o.now);
    const giveUp = o.at.getTime() - since >= HOOK_GIVE_UP_MS;
    // Giving up an opening gives up its recovery too: the endpoint never heard of the alert.
    const cols = giveUp ? (opening ? ", hook_notified_at = ?2, hook_recovery_notified_at = coalesce(hook_recovery_notified_at, ?2)" : `, ${col} = ?2`) : "";
    await env.DB.prepare(`UPDATE alerts SET hook_attempts = hook_attempts + 1, hook_error = ?3${cols} WHERE id = ?1`).bind(a.id, o.now, (giveUp ? `given up: ${r.error}` : r.error ?? "").slice(0, 512)).run();
  }
}
