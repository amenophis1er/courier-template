import type { Env } from "../env";
import { HttpError, internal } from "../http";
import { nowIso } from "../ids";
import { sha256Hex } from "../crypto";
import type { Authed } from "../keys";
import { canonical } from "./request";
import { prepareSend, admit, batchB, isSandbox, jobBytes, HELD, HELD_UNDO, rejecter, AdmittedError, IDEM_HEADER_TTL_MS, IDEM_FINGERPRINT_TTL_MS, type Prepared, type PrepareCache, type SendDeps, type SendOutcome } from "./send";
import { enqueueDue } from "./queued";

/**
 * `POST /api/emails/batch`, Resend's batch: up to 100 emails, ids returned in request order.
 *
 * Every email is checked and admitted (charged, its attempt and recipients written) in the request, then sent from the
 * courier-jobs queue (`dispatchQueued`): the request does no Cloudflare call, so its time and query count do not grow with
 * Cloudflare's latency, and the ids come back at once. GET /emails/:id says `accepted` until the queue has sent the email.
 *
 * Validation (header `x-batch-validation`, as Resend's SDK sends it):
 *   strict (default): one refused email refuses the batch; whatever was admitted is undone and nothing is sent.
 *   permissive: refused emails are listed in `errors` ({ index, message }) and the others are sent.
 * Attachments are refused in a batch, as on Resend, and so is an email over 1 MiB (it waits in D1 for the queue).
 *
 * Idempotency, per email: with an Idempotency-Key, email i claims `<key>:<i>` for 24 hours, so a retried batch returns
 * the same ids and a different email at the same position is a conflict. Without one, email i claims the batch's
 * fingerprint and its position for 60 seconds: an accidental double POST replays, while two identical emails inside
 * one batch stay two sends.
 */
export const BATCH_MAX = 100;
export const BATCH_EMAIL_MAX_BYTES = 1024 * 1024;
// (strict batches are held until fully admitted: see HELD in send.ts and HELD_SWEEP_MS in queued.ts)
const CONCURRENCY = 4;

type Slot = { ready: Prepared } | { id: string } | { error: HttpError };
type Admitted = { id: string; fresh?: { n: number; minute: string; idemKey: string; due: string | null } } | { error: HttpError };

export async function sendBatch(env: Env, authed: Authed, req: Request, ip: string, deps: SendDeps = {}): Promise<SendOutcome> {
  const { app } = authed;
  const reject = rejecter(env, authed, ip);
  const idemHeader = req.headers.get("Idempotency-Key");
  if (idemHeader !== null && (idemHeader.length < 1 || idemHeader.length > 256)) throw await reject(400, "invalid_idempotency_key", "Idempotency-Key must be 1 to 256 characters.");
  const mode = (req.headers.get("x-batch-validation") ?? "strict").trim().toLowerCase();
  if (mode !== "strict" && mode !== "permissive") throw await reject(422, "validation_error", "x-batch-validation must be strict or permissive.");

  let body: unknown;
  try { body = await req.json(); } catch { throw await reject(400, "invalid_parameter", "The request body must be a JSON array of emails."); }
  if (!Array.isArray(body)) throw await reject(422, "validation_error", "The request body must be a JSON array of emails.");
  if (body.length < 1 || body.length > BATCH_MAX) throw await reject(422, "validation_error", `A batch holds 1 to ${BATCH_MAX} emails; this one has ${body.length}.`);

  const batchFp = idemHeader === null ? await sha256Hex(canonical(body)) : "";
  const idemFor = (i: number) => () => idemHeader !== null
    ? { key: `bk:${idemHeader}:${i}`, ttl: IDEM_HEADER_TTL_MS, header: idemHeader }
    : { key: `bf:${batchFp}:${i}`, ttl: IDEM_FINGERPRINT_TTL_MS, header: null };
  const cache: PrepareCache = { domains: new Map() };

  // 1. Check every email; nothing is charged or written yet.
  const slots: Slot[] = await pool(body, CONCURRENCY, async (item, i): Promise<Slot> => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { error: await reject(422, "validation_error", "Each email in a batch must be a JSON object.") };
    try {
      const r = await prepareSend(env, authed, item as Record<string, unknown>, idemFor(i), reject, deps, { noAttachments: true, cache });
      if ("replay" in r) return { id: String(r.replay.body.id) };
      if (r.ready.sizeBytes > BATCH_EMAIL_MAX_BYTES || jobBytes(r.ready.parsed, r.ready.unique) > BATCH_EMAIL_MAX_BYTES * 1.5) return { error: await reject(422, "validation_error", `An email in a batch is limited to ${BATCH_EMAIL_MAX_BYTES} bytes; send this one on its own.`) };
      return r;
    } catch (e) {
      if (e instanceof AdmittedError) return { id: e.attemptId };
      if (e instanceof HttpError) return { error: e };
      throw e;
    }
  });

  const strict = mode === "strict";
  const refuse = (i: number, e: HttpError) => new HttpError(e.statusCode, e.name, `emails[${i}]: ${e.message} Nothing in this batch was sent.`, e.headers);
  if (strict) {
    const bad = slots.findIndex((s) => "error" in s);
    if (bad >= 0) throw refuse(bad, (slots[bad] as { error: HttpError }).error);
    // The batch as a whole against the budget and the burst, for a clear error before anything is admitted.
    const ready = slots.filter((s): s is { ready: Prepared } => "ready" in s).map((s) => s.ready);
    const now = nowIso();
    if (app.daily_budget_recipients !== null && !isSandbox(authed)) {
      const used = (await env.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1 AND day = ?2").bind(app.id, now.slice(0, 10)).first<number>("used")) ?? 0;
      const need = ready.reduce((t, p) => t + p.n, 0);
      if (used + need > app.daily_budget_recipients) throw await reject(429, "daily_quota_exceeded", `This batch needs ${need} recipients and this app has ${Math.max(0, app.daily_budget_recipients - used)} left of its daily budget of ${app.daily_budget_recipients} for ${now.slice(0, 10)} (UTC). Nothing in this batch was sent.`);
    }
    if (app.burst_per_minute !== null) {
      const used = (await env.DB.prepare("SELECT used FROM bursts WHERE app_id = ?1 AND minute = ?2").bind(app.id, now.slice(0, 16)).first<number>("used")) ?? 0;
      if (used + ready.length > app.burst_per_minute) throw await reject(429, "rate_limit_exceeded", `This batch has ${ready.length} emails and this app may send ${app.burst_per_minute} per minute (${Math.max(0, app.burst_per_minute - used)} left this minute). Nothing in this batch was sent.`, undefined, { "Retry-After": String(Math.max(1, 60 - new Date(now).getUTCSeconds())) });
    }
  }

  // 2. Admit (Batch A, queued). A refusal here is a race the checks above could not see: a pause, the budget, a concurrent batch.
  // Strict admits the batch held (queued_at 'held': no consumer or reconciliation sends it) and releases it in one UPDATE once
  // every email is in, so a batch that fails, or a request that dies, halfway never sends part of itself.
  let fatal: unknown = null;
  const out: Admitted[] = await pool(slots, CONCURRENCY, async (s): Promise<Admitted> => {
    if (!("ready" in s)) return s;
    try {
      const r = await admit(env, authed, s.ready, ip, reject, { queued: true, held: strict });
      if ("replay" in r) return { id: String(r.replay.body.id) };
      return { id: r.admission.id, fresh: { n: s.ready.n, minute: r.admission.minute, idemKey: s.ready.idem.key, due: s.ready.parsed.scheduled_at } };
    } catch (e) {
      if (e instanceof AdmittedError) return { id: e.attemptId };
      if (e instanceof HttpError) return { error: e };
      console.warn("batch admission failed", e instanceof Error ? e.message : String(e));
      fatal ??= e;
      return { error: internal() };
    }
  });

  const fresh = out.filter((o): o is { id: string; fresh: { n: number; minute: string; idemKey: string; due: string | null } } => "fresh" in o && !!o.fresh);
  if (strict) {
    const bad = out.findIndex((o) => "error" in o);
    if (bad >= 0) {
      // Nothing has been sent: undo every admission of this request (refund, release the burst slot and the key). What this
      // misses stays held and is undone by reconciliation (HELD_SWEEP_MS).
      // Only what is still held is undone (a concurrent retry of this batch may have released it): marked first, atomically.
      for (const o of fresh) {
        try {
          const mine = await env.DB.prepare(`UPDATE attempts SET queued_at = '${HELD_UNDO}' WHERE id = ?1 AND queued_at = '${HELD}' AND state = 'accepted'`).bind(o.id).run();
          if (mine.meta.changes === 1) await batchB(env, app.id, o.id, o.fresh.n, "batch_refused", { idemKey: o.fresh.idemKey, burstMinute: o.fresh.minute });
        } catch (e) { console.warn("batch undo failed", o.id, e instanceof Error ? e.message : String(e)); }
      }
      if (fatal) throw fatal;
      throw refuse(bad, (out[bad] as { error: HttpError }).error);
    }
  }

  // 3. Release the batch, replayed members included (a retry of a strict batch whose first request died before releasing
  // it replays the members that request admitted: they are released with the rest), and hand them to the queue.
  const ids = out.flatMap((o) => ("id" in o ? [o.id] : []));
  const now = nowIso();
  const release: D1PreparedStatement[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    // Released to be due now, or at its scheduled time (scheduled_at, per email, as on Resend).
    release.push(env.DB.prepare(`UPDATE attempts SET queued_at = COALESCE(scheduled_at, ?1) WHERE queued_at = '${HELD}' AND state = 'accepted' AND id IN (${chunk.map((_, j) => `?${j + 2}`).join(", ")}) RETURNING id, scheduled_at`).bind(now, ...chunk));
  }
  const released = release.length ? (await env.DB.batch<{ id: string; scheduled_at: string | null }>(release)).flatMap((r) => r.results) : [];
  // A failed enqueue is retried by reconciliation; what is due later is enqueued by it.
  const due = new Map<string, string | null>([...fresh.map((o) => [o.id, o.fresh.due] as const), ...released.map((r) => [r.id, r.scheduled_at] as const)]);
  await enqueueDue(env, [...due].map(([id, d]) => ({ id, due: d })));

  const data = out.filter((o): o is { id: string } => "id" in o).map((o) => ({ id: o.id }));
  const errors = out.flatMap((o, index) => ("error" in o ? [{ index, message: `${o.error.name}: ${o.error.message}` }] : []));
  return { status: 200, body: strict ? { data } : { data, errors } };
}

/** Map with at most `n` at a time, results in input order. */
async function pool<T, R>(items: readonly T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}
