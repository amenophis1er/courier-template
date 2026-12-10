import type { Env } from "../env";
import { HttpError } from "../http";
import { nowIso, plusMs } from "../ids";
import type { AppRow } from "../keys";
import { enqueueDeliveries, notifyRecipient } from "../webhooks";
import { deliver, HELD, HELD_UNDO, type Recipient, type SendDeps, type Settings } from "./send";
import type { SendRequest } from "./request";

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

interface Job { parsed: SendRequest; unique: Recipient[]; suppressed: string[]; n: number; idemKey: string; recipientIds: [string, string][] }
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

export async function dispatchQueued(env: Env, attemptId: string, deps: SendDeps = {}): Promise<Result> {
  const row = await env.DB.prepare(
    `SELECT a.app_id, a.domain_id, a.state, a.queued_at, a.dispatched_at, a.created_at, j.payload_json FROM attempts a LEFT JOIN send_jobs j ON j.attempt_id = a.id WHERE a.id = ?1`,
  ).bind(attemptId).first<{ app_id: string; domain_id: string; state: string; queued_at: string | null; dispatched_at: string | null; created_at: string; payload_json: string | null }>();
  if (row?.queued_at === HELD || row?.queued_at === HELD_UNDO) return "skipped"; // its batch is not fully admitted: never sent from here
  if (!row || row.state !== "accepted") { await dropJob(env, attemptId); return "skipped"; }
  // Claimed by someone else (a consumer, or failQueued, whose claim is undone if its batch fails: keep the job for that case).
  if (row.dispatched_at || !row.payload_json) return "skipped";
  const [app, settings] = await Promise.all([
    env.DB.prepare("SELECT * FROM apps WHERE id = ?1").bind(row.app_id).first<AppRow>(),
    env.DB.prepare("SELECT kill_switch, db_size_bytes_last, retention_bodies_days FROM settings WHERE id = 1").first<Settings>(),
  ]);
  if (!app) { await dropJob(env, attemptId); return "skipped"; }

  // The gates again: what the owner stopped while the email waited is not sent.
  const gate = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM domains d WHERE d.id = ?1 AND d.removed_at IS NULL AND d.sending_state = 'verified' AND d.drop_suppressed = 1 AND d.drop_suppressed_confirmed_at IS NOT NULL
       AND (?3 = 1 OR EXISTS (SELECT 1 FROM grants g WHERE g.app_id = ?2 AND g.domain_id = d.id))) AS domain_ok`,
  ).bind(row.domain_id, app.id, app.is_system ? 1 : 0).first<{ domain_ok: number }>();
  const stop = settings?.kill_switch && !app.is_system ? ["sending_disabled", "Sending was switched off by the owner before this email left the queue. Nothing was sent."]
    : app.state !== "active" || app.archived_at ? ["app_paused", "The app was paused before this email left the queue. Nothing was sent."]
    : !gate?.domain_ok ? ["forbidden_sender", "The sending domain stopped being sendable for this app before this email left the queue. Nothing was sent."]
    : null;
  if (stop) return (await failQueued(env, attemptId, stop[0], stop[1])) ? "failed" : "skipped";

  // The claim: from here the attempt is sent at most once.
  const now = nowIso();
  const claim = await env.DB.prepare(`UPDATE attempts SET dispatched_at = ?2, updated_at = ?2 WHERE id = ?1 AND state = 'accepted' AND dispatched_at IS NULL AND queued_at IS NOT NULL AND queued_at NOT LIKE 'held%'`).bind(attemptId, now).run();
  if (claim.meta.changes !== 1) return "skipped";

  const job = JSON.parse(row.payload_json) as Job;
  const suppressed = new Set(job.suppressed);
  let result: Result = "sent";
  try {
    await deliver(env, app, settings, {
      id: attemptId, admitted: row.created_at, parsed: job.parsed, attachments: [], unique: job.unique, suppressed,
      charged: job.unique.filter((u) => !suppressed.has(u.a.norm)), n: job.n, recipientIds: new Map(job.recipientIds), idemKey: job.idemKey,
    }, deps);
  } catch (e) {
    // deliver recorded the outcome (a refusal: failed; anything else: undone as rejected). Nothing here to retry.
    result = e instanceof HttpError ? "refused" : "failed";
    if (!(e instanceof HttpError)) console.warn("queued send failed", attemptId, e instanceof Error ? e.message : String(e));
  }
  await dropJob(env, attemptId);
  return result;
}

/**
 * Fail a queued attempt that was never claimed: refund its budget, fail its recipients (email.failed webhooks), finish its
 * idempotency row with the error, drop its job. False when the consumer claimed it first.
 */
export async function failQueued(env: Env, attemptId: string, name: string, message: string, o: { releaseKey?: boolean } = {}): Promise<boolean> {
  const now = nowIso();
  // Claimed the way the consumer claims, so the two never both act; then every effect commits in one batch. Should that batch
  // fail, the claim is released and the next reconciliation tries again.
  const a = await env.DB.prepare(
    "UPDATE attempts SET dispatched_at = ?2, updated_at = ?2 WHERE id = ?1 AND state = 'accepted' AND dispatched_at IS NULL AND queued_at IS NOT NULL RETURNING app_id, charged, budget_day, from_addr, from_name, subject, created_at",
  ).bind(attemptId, now).first<{ app_id: string; charged: number; budget_day: string | null; from_addr: string; from_name: string | null; subject: string; created_at: string }>();
  if (!a) return false;
  try {
    await commitFailure(env, attemptId, a, name, message, now, !!o.releaseKey);
  } catch (e) {
    // Nothing of the failure was committed: release the claim, so the next reconciliation tries again.
    await env.DB.prepare("UPDATE attempts SET dispatched_at = NULL WHERE id = ?1 AND dispatched_at = ?2 AND state = 'accepted'").bind(attemptId, now).run().catch(() => {});
    throw e;
  }
  return true;
}

async function commitFailure(env: Env, attemptId: string, a: { app_id: string; charged: number; budget_day: string | null; from_addr: string; from_name: string | null; subject: string; created_at: string }, name: string, message: string, now: string, releaseKey: boolean) {
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE attempts SET state = 'failed', reason = ?2, finished_at = ?3, refunded_at = ?3, updated_at = ?3 WHERE id = ?1 AND refunded_at IS NULL").bind(attemptId, name, now),
  ];
  if (a.budget_day) stmts.push(env.DB.prepare("UPDATE budgets SET used = MAX(0, used - ?3) WHERE app_id = ?1 AND day = ?2").bind(a.app_id, a.budget_day, a.charged));
  stmts.push(
    env.DB.prepare("UPDATE recipients SET status = 'failed', terminal = 1, rank = 6, reason = ?2, last_event_at = ?3, next_check_at = NULL, updated_at = ?3 WHERE attempt_id = ?1 AND status = 'accepted'").bind(attemptId, message.slice(0, 512), now),
    releaseKey
      ? env.DB.prepare("DELETE FROM idem WHERE attempt_id = ?1").bind(attemptId)
      : env.DB.prepare("UPDATE idem SET state = 'done', response_status = 422, response_json = ?2 WHERE attempt_id = ?1").bind(attemptId, JSON.stringify({ statusCode: 422, name, message })),
    env.DB.prepare("DELETE FROM send_jobs WHERE attempt_id = ?1").bind(attemptId),
  );
  const app = await env.DB.prepare("SELECT webhook_url, webhook_state FROM apps WHERE id = ?1").bind(a.app_id).first<{ webhook_url: string | null; webhook_state: string }>();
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
  if (ids.length) await enqueueDeliveries(env, ids);
}

/**
 * Reconciliation's share: undo strict batches whose request died before releasing them (no email of theirs was sent, and the
 * keys are released so the batch can be retried); re-enqueue what the queue has not taken for 5 minutes; fail what it has
 * not taken in an hour; drop jobs whose attempt no longer waits (a cleanup that failed after the send).
 */
export async function reconcileQueued(env: Env): Promise<{ requeued: number; abandoned: number; held: number }> {
  const now = nowIso();
  const heldRows = await env.DB.prepare(`SELECT id FROM attempts WHERE queued_at LIKE 'held%' AND state = 'accepted' AND dispatched_at IS NULL AND created_at < ?1 LIMIT 100`).bind(plusMs(now, -HELD_SWEEP_MS)).all<{ id: string }>();
  let held = 0;
  for (const r of heldRows.results) if (await failQueued(env, r.id, "batch_refused", "Its batch was not fully admitted. Nothing was sent.", { releaseKey: true })) held++;
  // Jobs of attempts that are finished (or gone). An accepted attempt keeps its job, claimed or not: a failure claim can be undone.
  await env.DB.prepare("DELETE FROM send_jobs WHERE created_at < ?1 AND attempt_id NOT IN (SELECT id FROM attempts WHERE state = 'accepted')").bind(plusMs(now, -REQUEUE_AFTER_MS)).run();
  const old = await env.DB.prepare(`SELECT id FROM attempts WHERE queued_at IS NOT NULL AND queued_at NOT LIKE 'held%' AND dispatched_at IS NULL AND state = 'accepted' AND queued_at < ?1 LIMIT 100`).bind(plusMs(now, -GIVE_UP_AFTER_MS)).all<{ id: string }>();
  let abandoned = 0;
  for (const r of old.results) if (await failQueued(env, r.id, "queue_timeout", "Courier's send queue did not take this email within an hour. Nothing was sent.")) abandoned++;
  const late = await env.DB.prepare(`SELECT id FROM attempts WHERE queued_at IS NOT NULL AND queued_at NOT LIKE 'held%' AND dispatched_at IS NULL AND state = 'accepted' AND queued_at < ?1 LIMIT 100`).bind(plusMs(now, -REQUEUE_AFTER_MS)).all<{ id: string }>();
  if (late.results.length) await enqueueSends(env, late.results.map((r) => r.id));
  return { requeued: late.results.length, abandoned, held };
}

async function dropJob(env: Env, attemptId: string) {
  await env.DB.prepare("DELETE FROM send_jobs WHERE attempt_id = ?1").bind(attemptId).run().catch(() => {});
}
