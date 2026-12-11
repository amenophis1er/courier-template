import { publicHost } from "../attlinks";
import type { Env, EmailEventMessage, JobMessage } from "../env";
import { newId, nowIso } from "../ids";
import { handleEvent, deadLetterStatement } from "../events";
import { deliverWebhook } from "../webhooks";
import { runProbe, continueAfterProbe } from "../domains";
import { HttpError } from "../http";
import { dispatchQueued } from "../send/queued";

/**
 * Queue entry point. Consumers: courier-events (Email Sending events, §6.1) and courier-jobs (webhooks, probes, sends).
 *
 * Dead letters (spec §3.9) are recorded by these consumers themselves, on a message's last delivery: no
 * dead-letter queue, whose name the deploy form does not rename, so a renamed install's failures used to land in a queue
 * nothing read. Installs from before keep their `*-dlq` queues for a while; a batch from one is still recorded.
 */
/** Must match `max_retries` in wrangler.jsonc: the last delivery is the first one plus that many retries. */
export const MAX_RETRIES = 3;
/** Which of Courier's queues a batch is from. The deploy form prefixes the names with the project's (`courier-acme-events`),
 *  so the kind is read from the end of the name. */
export function queueKind(name: string): "events" | "jobs" | "dlq" | null {
  if (/(^|-)(events|jobs)-dlq$/.test(name)) return "dlq";
  if (/(^|-)events$/.test(name)) return "events";
  if (/(^|-)jobs$/.test(name)) return "jobs";
  return null;
}

export async function queue(batch: MessageBatch<unknown>, env: Env) {
  switch (queueKind(batch.queue)) {
    case "events":
      for (const m of batch.messages) { await onEvent(m as Message<EmailEventMessage>, env, batch.queue); }
      return;
    case "jobs":
      for (const m of batch.messages) { await onJob(m as Message<JobMessage>, env, batch.queue); }
      return;
    case "dlq":
      for (const m of batch.messages) { await deadLetter(batch.queue, m, env); m.ack(); }
      return;
    default:
      console.warn("unknown queue", batch.queue);
      for (const m of batch.messages) m.ack();
  }
}

/** Malformed events are dead-lettered and acked (retrying cannot fix them); storage errors retry. */
export async function onEvent(m: Message<EmailEventMessage>, env: Env, queueName = "courier-events") {
  try {
    const r = await handleEvent(env, m.body);
    if (r.malformed) await deadLetterStatement(env, queueName, m.body, `malformed: ${r.malformed}`).run();
    m.ack();
  } catch (e) {
    console.warn("event failed", e instanceof Error ? e.message : String(e));
    await retryOrDeadLetter(m, env, queueName, e);
  }
}

/**
 * A failed delivery: retried, or on the last one recorded as a dead letter and acked (Settings › Diagnostics lists it).
 * Should recording fail too (D1 down), the message is retried, and Cloudflare drops it after its last retry.
 */
export async function retryOrDeadLetter(m: Message<unknown>, env: Env, queueName: string, e: unknown) {
  if (m.attempts <= MAX_RETRIES) { m.retry(); return; }
  try {
    await deadLetterStatement(env, queueName, m.body, `failed after ${m.attempts} attempts: ${e instanceof Error ? e.message : String(e)}`).run();
    m.ack();
  } catch (err) {
    console.error("dead letter not recorded", queueName, err instanceof Error ? err.message : String(err));
    m.retry();
  }
}

export async function onJob(m: Message<JobMessage>, env: Env, queueName = "courier-jobs") {
  const b = m.body;
  try {
    if (!b || typeof b !== "object" || typeof (b as { kind?: unknown }).kind !== "string") { await deadLetterStatement(env, queueName, b, "malformed: no kind").run(); m.ack(); return; }
    switch (b.kind) {
      case "webhook.deliver":
      case "inbound.webhook":
        await deliverWebhook(env, b.delivery_id, await publicHost(env));
        m.ack();
        return;
      case "email.send":
        // At most once (the claim in dispatchQueued); whatever happens it is recorded on the attempt, so the message is done.
        await dispatchQueued(env, b.attempt_id);
        m.ack();
        return;
      case "domain.probe": {
        // The probe schedules its own retries (30 s apart, ≤ 10); a confirmed probe finishes the pipeline. A domain that is
        // gone or has no owner address is not a retryable message: ack it (the stage button reports the reason).
        let r: Awaited<ReturnType<typeof runProbe>>;
        try { r = await runProbe(env, b.domain_id, { fromQueue: true, tryNo: typeof b.try === "number" ? b.try : undefined }); } catch (e) {
          if (e instanceof HttpError) { console.warn("probe not run", e.message); m.ack(); return; }
          throw e;
        }
        if (r === "confirmed") await continueAfterProbe(env, b.domain_id).catch((e) => console.warn("post-probe stages", e instanceof Error ? e.message : String(e)));
        m.ack();
        return;
      }
      default:
        // Unknown kinds (a newer Worker's messages, or garbage): dead-letter, do not loop.
        await deadLetterStatement(env, queueName, b, `unknown kind: ${String((b as { kind: string }).kind).slice(0, 40)}`).run();
        m.ack();
    }
  } catch (e) {
    console.warn("job failed", (b as { kind?: unknown } | null)?.kind, e instanceof Error ? e.message : String(e));
    await retryOrDeadLetter(m, env, queueName, e);
  }
}

/** A batch from an older install's dead-letter queue. DLQ consumers have no DLQ of their own: a failed insert is logged and the message acked, so the batch never loops. */
async function deadLetter(queue: string, m: Message<unknown>, env: Env) {
  try {
    const body = JSON.stringify(m.body ?? null).slice(0, 65536);
    const raw = (m.body as { app_id?: unknown } | null)?.app_id;
    const appId = typeof raw === "string" && raw.length <= 64 ? raw : null;
    await env.DB.prepare("INSERT INTO dead_letters (id, queue, app_id, body_json, error, received_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(newId("dl"), queue.replace(/-dlq$/, ""), appId, body, `attempts=${m.attempts}`, nowIso()).run();
  } catch (e) {
    console.error("dead letter not recorded", queue, e instanceof Error ? e.message : String(e));
  }
}
