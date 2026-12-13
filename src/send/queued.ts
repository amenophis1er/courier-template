import type { Env } from "../env";
import { HttpError } from "../http";
import { nowIso, plusMs } from "../ids";
import type { AppRow } from "../keys";
import { enqueueDeliveries, notifyRecipient } from "../webhooks";
import { allowed, deliver, HELD, HELD_UNDO, jobAttachmentsKey, type Recipient, type SendDeps, type Settings } from "./send";
import { scheduledAt, type SendRequest, type Attachment } from "./request";

/**
 * Sends admitted in a request and sent from the courier-jobs queue.
 *
 * At most once: the consumer claims the attempt (`dispatched_at`, a conditional UPDATE) before calling Cloudflare, so a
 * redelivered message, or a second message for the same attempt, does nothing. Once claimed, the attempt is like any other:
 * Batch C, the refusal, or `unknown` (and reconciliation after 2 minutes). Before the claim, the gates are checked again: an
 * email the owner stopped while it waited (kill switch, paused app, domain no longer sendable) fails and is refunded.
 * A queued attempt the queue never took is re-enqueued by reconciliation, and failed after an hour.
 */
export const REQUEUE_AFTER_MS = 5 * 60_000;
export const GIVE_UP_AFTER_MS = 60 * 60_000;
/** A strict batch's emails are held until the whole batch is admitted; held this long means the request died: undone. */
export const HELD_SWEEP_MS = 10 * 60_000;
/**
 * Scheduled sends go on the queue when they are this close to due, with a delay that makes them leave on time:
 * at admission or reschedule when already that close, else from the 5-minute reconciliation (the window is wider than the
 * cron's period, so every email is put on the queue at least once before it is due).
 */
export const SCHEDULE_AHEAD_MS = 6 * 60_000;
/** A message may arrive this much before the time it was delayed to; earlier than that, the email is not due. */
export const DUE_SLACK_MS = 5_000;

interface Job { parsed: SendRequest; unique: Recipient[]; suppressed: string[]; n: number; idemKey: string; recipientIds: [string, string][]; attachments?: boolean }
type Result = "sent" | "refused" | "failed" | "skipped";

export async function enqueueSends(env: Env, ids: string[]): Promise<boolean> {
  try {
    for (let i = 0; i < ids.length; i += 100) await env.JOBS.sendBatch(ids.slice(i, i + 100).map((id) => ({ body: { kind: "email.send" as const, attempt_id: id } })));
    return true;
  } catch (e) {
    // Reconciliation re-enqueues queued attempts the queue never took (REQUEUE_AFTER_MS).
    console.warn("send enqueue failed", e instanceof Error ? e.message : String(e));
    return false;
  }
}

/**
 * Put on the queue what is due within SCHEDULE_AHEAD_MS (due null: now), each delayed to its time; the rest waits for
 * reconciliation. A failed enqueue is retried by reconciliation too.
 */
export async function enqueueDue(env: Env, items: { id: string; due: string | null }[]): Promise<boolean> {
  const now = Date.now();
  const msgs = items.flatMap(({ id, due }) => {
    const wait = due ? Date.parse(due) - now : 0;
    if (wait >= SCHEDULE_AHEAD_MS) return [];
    return [{ body: { kind: "email.send" as const, attempt_id: id }, ...(wait > 0 ? { delaySeconds: Math.ceil(wait / 1000) } : {}) }];
  });
  try {
    for (let i = 0; i < msgs.length; i += 100) await env.JOBS.sendBatch(msgs.slice(i, i + 100));
    return true;
  } catch (e) {
    console.warn("send enqueue failed", e instanceof Error ? e.message : String(e));
    return false;
  }
}

export async function dispatchQueued(env: Env, attemptId: string, deps: SendDeps = {}): Promise<Result> {
  const row = await env.DB.prepare(
    `SELECT a.app_id, a.key_id, a.domain_id, a.state, a.queued_at, a.dispatched_at, a.created_at, a.sandbox, j.payload_json FROM attempts a LEFT JOIN send_jobs j ON j.attempt_id = a.id WHERE a.id = ?1`,
  ).bind(attemptId).first<{ app_id: string; key_id: string | null; domain_id: string; state: string; queued_at: string | null; dispatched_at: string | null; created_at: string; sandbox: number; payload_json: string | null }>();
  if (row?.queued_at === HELD || row?.queued_at === HELD_UNDO) return "skipped"; // its batch is not fully admitted: never sent from here
  if (!row || row.state !== "accepted") { await dropJob(env, attemptId); return "skipped"; }
  // Claimed by someone else (a consumer, or failQueued, whose claim is undone if its batch fails: keep the job for that case).
  if (row.dispatched_at || !row.payload_json) return "skipped";
  // Not due yet (rescheduled later since this message was sent): the job waits; reconciliation enqueues it again in time.
  const dueBy = plusMs(nowIso(), DUE_SLACK_MS);
  if (row.queued_at && row.queued_at > dueBy) return "skipped";
  const [app, settings] = await Promise.all([
    env.DB.prepare("SELECT * FROM apps WHERE id = ?1").bind(row.app_id).first<AppRow>(),
    env.DB.prepare("SELECT kill_switch, db_size_bytes_last, retention_bodies_days FROM settings WHERE id = 1").first<Settings>(),
  ]);
  if (!app) { await dropJob(env, attemptId); return "skipped"; }

  // The gates again: what the owner stopped while the email waited is not sent.
  const job = JSON.parse(row.payload_json) as Job;
  // The key that created it: a revoke stops what the key had waiting. A rotation does not, whatever its grace: the app
  // is the same, only its secret changed (rotateKey stamps rotated_at with the revoke it does itself, hence the comparison).
  const key = row.key_id ? await env.DB.prepare("SELECT state, revoked_at, rotated_at FROM keys WHERE id = ?1").bind(row.key_id).first<{ state: string; revoked_at: string | null; rotated_at: string | null }>() : null;
  const keyRevoked = key?.state === "revoked" && key.revoked_at !== key.rotated_at;
  // The allowed recipients as they are now: a list tightened since (a staging app pointed at real addresses by mistake) holds.
  const allow: string[] | null = app.recipient_allow_json ? (JSON.parse(app.recipient_allow_json) as string[]) : null;
  const outside = allow ? job.unique.find((u) => !allowed(allow, u.a.norm)) : undefined;
  const gate = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM domains d WHERE d.id = ?1 AND d.removed_at IS NULL AND d.sending_state = 'verified' AND d.drop_suppressed = 1 AND d.drop_suppressed_confirmed_at IS NOT NULL
       AND (?3 = 1 OR EXISTS (SELECT 1 FROM grants g WHERE g.app_id = ?2 AND g.domain_id = d.id))) AS domain_ok`,
  ).bind(row.domain_id, app.id, app.is_system ? 1 : 0).first<{ domain_ok: number }>();
  const stop = settings?.kill_switch && !app.is_system ? ["sending_disabled", "Sending was switched off by the owner before this email left the queue. Nothing was sent."]
    : app.state !== "active" || app.archived_at ? ["app_paused", "The app was paused before this email left the queue. Nothing was sent."]
    : !gate?.domain_ok ? ["forbidden_sender", "The sending domain stopped being sendable for this app before this email left the queue. Nothing was sent."]
    : keyRevoked ? ["key_revoked", "The key that created this email was revoked before it left the queue. Nothing was sent."]
    : outside ? ["recipient_not_allowed", `${outside.a.address} is outside this app's allowed recipients, which changed before this email left the queue. Nothing was sent.`]
    : null;
  if (stop) return (await failQueued(env, attemptId, stop[0], stop[1], { dueBy })) ? "failed" : "skipped";

  // Attachments of a scheduled send, read before the claim: when R2 cannot answer, nothing is claimed and the email is tried
  // again by reconciliation; when they are gone, the email fails (refunded) rather than leaving without them.
  let attachments: Attachment[] = [];
  if (job.attachments) {
    let o: R2ObjectBody | null;
    try { o = await env.R2.get(jobAttachmentsKey(attemptId)); } catch (e) { console.warn("scheduled attachments unreadable", attemptId, e instanceof Error ? e.message : String(e)); return "skipped"; }
    if (!o) return (await failQueued(env, attemptId, "attachments_missing", "The attachments of this scheduled email were no longer stored when it was due. Nothing was sent.", { dueBy })) ? "failed" : "skipped";
    attachments = (await o.json()) as Attachment[];
  }

  // The claim: from here the attempt is sent at most once. Only when due: a reschedule may have moved it since.
  const now = nowIso();
  const claim = await env.DB.prepare(`UPDATE attempts SET dispatched_at = ?2, updated_at = ?2 WHERE id = ?1 AND state = 'accepted' AND dispatched_at IS NULL AND queued_at IS NOT NULL AND queued_at NOT LIKE 'held%' AND queued_at <= ?3`).bind(attemptId, now, plusMs(now, DUE_SLACK_MS)).run();
  if (claim.meta.changes !== 1) return "skipped";

  const suppressed = new Set(job.suppressed);
  let result: Result = "sent";
  try {
    await deliver(env, app, settings, {
      id: attemptId, admitted: row.created_at, parsed: job.parsed, attachments, unique: job.unique, suppressed,
      charged: job.unique.filter((u) => !suppressed.has(u.a.norm)), n: job.n, recipientIds: new Map(job.recipientIds), idemKey: job.idemKey,
      sandbox: row.sandbox === 1,
    }, deps);
  } catch (e) {
    // deliver recorded the outcome (a refusal: failed; anything else: undone as rejected). Nothing here to retry.
    result = e instanceof HttpError ? "refused" : "failed";
    if (!(e instanceof HttpError)) console.warn("queued send failed", attemptId, e instanceof Error ? e.message : String(e));
  }
  await dropJob(env, attemptId, !!job.attachments);
  return result;
}

/**
 * Fail a queued attempt that was never claimed: refund its budget, fail its recipients (email.failed webhooks), finish its
 * idempotency row with the error, drop its job. False when the consumer claimed it first.
 */
export async function failQueued(env: Env, attemptId: string, name: string, message: string, o: { releaseKey?: boolean; cancel?: { appId: string }; dueBy?: string } = {}): Promise<boolean> {
  const now = nowIso();
  // A cancel takes only a scheduled email of that app, released (not held by its batch). `dueBy`: only if still due by then,
  // checked in the claim itself, so a reschedule that lands between a decision and the claim wins.
  const binds: unknown[] = [attemptId, now];
  let only = "";
  if (o.cancel) { binds.push(o.cancel.appId); only += ` AND app_id = ?${binds.length} AND scheduled_at IS NOT NULL AND queued_at NOT LIKE 'held%'`; }
  if (o.dueBy) { binds.push(o.dueBy); only += ` AND queued_at <= ?${binds.length}`; }
  // Claimed the way the consumer claims, so the two never both act; then every effect commits in one batch. Should that batch
  // fail, the claim is released and the next reconciliation tries again.
  const a = await env.DB.prepare(
    `UPDATE attempts SET dispatched_at = ?2, updated_at = ?2 WHERE id = ?1 AND state = 'accepted' AND dispatched_at IS NULL AND queued_at IS NOT NULL${only} RETURNING app_id, charged, budget_day, from_addr, from_name, subject, created_at`,
  ).bind(...binds).first<{ app_id: string; charged: number; budget_day: string | null; from_addr: string; from_name: string | null; subject: string; created_at: string }>();
  if (!a) return false;
  try {
    await commitFailure(env, attemptId, a, name, message, now, !!o.releaseKey, !!o.cancel);
  } catch (e) {
    // Nothing of the failure was committed: release the claim, so the next reconciliation tries again.
    await env.DB.prepare("UPDATE attempts SET dispatched_at = NULL WHERE id = ?1 AND dispatched_at = ?2 AND state = 'accepted'").bind(attemptId, now).run().catch(() => {});
    throw e;
  }
  return true;
}

async function commitFailure(env: Env, attemptId: string, a: { app_id: string; charged: number; budget_day: string | null; from_addr: string; from_name: string | null; subject: string; created_at: string }, name: string, message: string, now: string, releaseKey: boolean, cancel = false) {
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`UPDATE attempts SET state = 'failed', reason = ?2, finished_at = ?3, refunded_at = ?3, updated_at = ?3${cancel ? ", canceled_at = ?3" : ""} WHERE id = ?1 AND refunded_at IS NULL`).bind(attemptId, name, now),
  ];
  if (a.budget_day) stmts.push(env.DB.prepare("UPDATE budgets SET used = MAX(0, used - ?3) WHERE app_id = ?1 AND day = ?2").bind(a.app_id, a.budget_day, a.charged));
  stmts.push(
    env.DB.prepare("UPDATE recipients SET status = 'failed', terminal = 1, rank = 6, reason = ?2, last_event_at = ?3, next_check_at = NULL, updated_at = ?3 WHERE attempt_id = ?1 AND status = 'accepted'").bind(attemptId, message.slice(0, 512), now),
    env.DB.prepare("DELETE FROM send_jobs WHERE attempt_id = ?1").bind(attemptId),
  );
  // A canceled email keeps its key's answer ({ id }: a retry of the send replays the id, and GET says canceled).
  if (releaseKey) stmts.push(env.DB.prepare("DELETE FROM idem WHERE attempt_id = ?1").bind(attemptId));
  else if (!cancel) stmts.push(env.DB.prepare("UPDATE idem SET state = 'done', response_status = 422, response_json = ?2 WHERE attempt_id = ?1").bind(attemptId, JSON.stringify({ statusCode: 422, name, message })));
  // Resend has no webhook for a cancel; the email reads canceled.
  const app = cancel ? null : await env.DB.prepare("SELECT webhook_url, webhook_state FROM apps WHERE id = ?1").bind(a.app_id).first<{ webhook_url: string | null; webhook_state: string }>();
  const ids: string[] = [];
  if (app?.webhook_url && app.webhook_state !== "off") {
    const recs = await env.DB.prepare("SELECT id, address, field, status FROM recipients WHERE attempt_id = ?1 ORDER BY rowid").bind(attemptId).all<{ id: string; address: string; field: string; status: string }>();
    const to = recs.results.filter((r) => r.field === "to").map((r) => r.address);
    const lite = { id: attemptId, app_id: a.app_id, from_addr: a.from_addr, from_name: a.from_name, subject: a.subject, created_at: a.created_at };
    for (const r of recs.results.filter((r) => r.status === "accepted")) {
      const d = notifyRecipient(env, lite, to, r, { status: "failed", terminal: true, reason: message.slice(0, 512), last_event_at: now }, now);
      stmts.push(d.stmt); ids.push(d.id);
    }
  }
  await env.DB.batch(stmts);
  await env.R2.delete(jobAttachmentsKey(attemptId)).catch(() => {}); // a scheduled send's attachments, if it had any
  if (ids.length) await enqueueDeliveries(env, ids);
}

/**
 * Reconciliation's share: undo strict batches whose request died before releasing them (no email of theirs was sent, and the
 * keys are released so the batch can be retried); re-enqueue what the queue has not taken for 5 minutes; fail what it has
 * not taken in an hour; drop jobs whose attempt no longer waits (a cleanup that failed after the send).
 */
export async function reconcileQueued(env: Env): Promise<{ requeued: number; abandoned: number; held: number; scheduled: number }> {
  const now = nowIso();
  const heldRows = await env.DB.prepare(`SELECT id FROM attempts WHERE queued_at LIKE 'held%' AND state = 'accepted' AND dispatched_at IS NULL AND created_at < ?1 LIMIT 100`).bind(plusMs(now, -HELD_SWEEP_MS)).all<{ id: string }>();
  let held = 0;
  for (const r of heldRows.results) if (await failQueued(env, r.id, "batch_refused", "Its batch was not fully admitted. Nothing was sent.", { releaseKey: true })) held++;
  // Jobs of attempts that are finished (or gone), with their attachments. An accepted attempt keeps its job, claimed or not: a
  // failure claim can be undone.
  const done = await env.DB.prepare("DELETE FROM send_jobs WHERE created_at < ?1 AND attempt_id NOT IN (SELECT id FROM attempts WHERE state = 'accepted') RETURNING attempt_id, json_extract(payload_json, '$.attachments') AS att").bind(plusMs(now, -REQUEUE_AFTER_MS)).all<{ attempt_id: string; att: number | null }>();
  const stale = done.results.filter((d) => d.att).map((d) => jobAttachmentsKey(d.attempt_id));
  if (stale.length) await env.R2.delete(stale).catch(() => {});
  const old = await env.DB.prepare(`SELECT id FROM attempts WHERE queued_at IS NOT NULL AND queued_at NOT LIKE 'held%' AND dispatched_at IS NULL AND state = 'accepted' AND queued_at < ?1 LIMIT 100`).bind(plusMs(now, -GIVE_UP_AFTER_MS)).all<{ id: string }>();
  let abandoned = 0;
  for (const r of old.results) if (await failQueued(env, r.id, "queue_timeout", "Ownsend's send queue did not take this email within an hour. Nothing was sent.", { dueBy: plusMs(now, -GIVE_UP_AFTER_MS) })) abandoned++;
  const late = await env.DB.prepare(`SELECT id FROM attempts WHERE queued_at IS NOT NULL AND queued_at NOT LIKE 'held%' AND dispatched_at IS NULL AND state = 'accepted' AND queued_at < ?1 LIMIT 100`).bind(plusMs(now, -REQUEUE_AFTER_MS)).all<{ id: string }>();
  if (late.results.length) await enqueueSends(env, late.results.map((r) => r.id));
  // Scheduled sends coming due before the next run: on the queue now, each delayed to its time. ('held' sorts after any time.)
  // An overdue one the queue lost is the late rule's (above).
  const due = (await env.DB.prepare(`SELECT id, queued_at FROM attempts WHERE queued_at >= ?1 AND queued_at < ?2 AND scheduled_at IS NOT NULL AND dispatched_at IS NULL AND state = 'accepted' LIMIT 1000`).bind(now, plusMs(now, SCHEDULE_AHEAD_MS)).all<{ id: string; queued_at: string }>()).results;
  if (due.length) await enqueueDue(env, due.map((r) => ({ id: r.id, due: r.queued_at })));
  return { requeued: late.results.length, abandoned, held, scheduled: due.length };
}

async function dropJob(env: Env, attemptId: string, attachments = false) {
  await env.DB.prepare("DELETE FROM send_jobs WHERE attempt_id = ?1").bind(attemptId).run().catch(() => {});
  if (attachments) await env.R2.delete(jobAttachmentsKey(attemptId)).catch(() => {});
}

type ScheduledRow = { state: string; scheduled_at: string | null; queued_at: string | null; dispatched_at: string | null; canceled_at: string | null };

/** Why a scheduled email cannot be changed any more, as the API says it (422, as Resend's validation errors). */
function notChangeable(row: ScheduledRow, verb: "canceled" | "rescheduled"): HttpError {
  const why = row.canceled_at ? "it was canceled"
    : !row.scheduled_at ? "it was not scheduled"
    : row.state !== "accepted" || row.dispatched_at ? "it has already been sent, or is being sent"
    : row.queued_at?.startsWith(HELD) ? "its batch is still being admitted; try again in a moment"
    : "it is no longer waiting";
  return new HttpError(422, "validation_error", `This email cannot be ${verb}: ${why}.`);
}

async function scheduledRow(env: Env, id: string, appId: string | null): Promise<ScheduledRow> {
  const row = await env.DB.prepare(`SELECT state, scheduled_at, queued_at, dispatched_at, canceled_at FROM attempts WHERE id = ?1${appId ? " AND app_id = ?2" : ""}`).bind(...(appId ? [id, appId] : [id])).first<ScheduledRow>();
  if (!row) throw new HttpError(404, "not_found", "No such email.");
  return row;
}

/**
 * `POST /emails/:id/cancel`: a scheduled email that has not left is canceled: refunded, its recipients failed with
 * the reason, its job and attachments deleted; GET then says `canceled`. Canceling twice answers the same. `appId` null: the
 * owner, from the dashboard.
 */
export async function cancelScheduled(env: Env, id: string, appId: string | null): Promise<{ object: "email"; id: string }> {
  const row = await scheduledRow(env, id, appId);
  if (row.canceled_at) return { object: "email", id };
  const owner = appId ?? (await env.DB.prepare("SELECT app_id FROM attempts WHERE id = ?1").bind(id).first<string>("app_id"))!;
  if (await failQueued(env, id, "canceled", "Canceled before it was sent.", { cancel: { appId: owner } })) return { object: "email", id };
  throw notChangeable(await scheduledRow(env, id, appId), "canceled");
}

/**
 * `PATCH /emails/:id` with `scheduled_at`: a scheduled email that has not left gets a new time. The consumer claims
 * an email only once due, so a message already on the queue for the old time sends nothing early.
 */
export async function rescheduleEmail(env: Env, id: string, appId: string | null, body: unknown): Promise<{ object: "email"; id: string }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(422, "validation_error", "The request body must be a JSON object with scheduled_at.");
  const fields = Object.keys(body);
  const extra = fields.find((f) => f !== "scheduled_at");
  if (extra) throw new HttpError(422, "validation_error", `${extra} cannot be changed; only scheduled_at can.`);
  if (!fields.length) throw new HttpError(422, "validation_error", "scheduled_at is required.");
  const at = scheduledAt((body as { scheduled_at: unknown }).scheduled_at);
  if (!at) throw new HttpError(422, "validation_error", "scheduled_at is required; to send it now, use \"now\".");
  const now = nowIso();
  const r = await env.DB.prepare(
    `UPDATE attempts SET scheduled_at = ?3, queued_at = ?3, updated_at = ?4 WHERE id = ?1 AND (?2 = '' OR app_id = ?2)
       AND state = 'accepted' AND dispatched_at IS NULL AND scheduled_at IS NOT NULL AND canceled_at IS NULL AND queued_at IS NOT NULL AND queued_at NOT LIKE 'held%'`,
  ).bind(id, appId ?? "", at, now).run();
  if (r.meta.changes !== 1) throw notChangeable(await scheduledRow(env, id, appId), "rescheduled");
  await enqueueDue(env, [{ id, due: at }]);
  return { object: "email", id };
}
