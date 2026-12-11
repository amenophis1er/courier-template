import type { Env, EmailEventMessage } from "./env";
import { newId, nowIso, plusMs, ulid } from "./ids";
import { apply, evidenceFromEvent, type RecipientState, type RecipientStatus } from "./send/apply";
import { enqueueDeliveries, notifyRecipient } from "./webhooks";

/**
 * Event consumer (spec §6.1, A15). One batch per message: insert the event (PK = Cloudflare's eventId, duplicates insert nothing),
 * apply it to the recipient through the transition function (write guarded by the state it was computed from), touch the domain's
 * `events_last_seen_at`, insert the webhook delivery (guarded on the recipient write). A duplicate run recomputes the same
 * transition from the already-updated row, so its side statements are no-ops; every side statement is also guarded on "this run stored
 * the event" through a per-run token on the row (a replayed message with a different body must not move anything).
 * `events.applied_at` marks events the transition function has seen (applied or ignored); NULL ones are what reconciliation re-applies.
 * If the recipient write loses its guard to a concurrent writer, the event is still stored: `applyAttachedEvents` re-applies it.
 * Events for unknown message ids are stored as orphans (attempt_id NULL) and attached later (Batch C, reconciliation).
 */
export const PAYLOAD_CAP = 16 * 1024;
export const SEEN_COALESCE_MS = 60_000;

export interface EventOutcome { stored: boolean; attached: boolean; applied: boolean; orphan: boolean; malformed?: string }

interface AttemptRow { id: string; app_id: string; domain_id: string | null; from_addr: string; from_name: string | null; subject: string; created_at: string; rfc_message_id: string | null; webhook_url: string | null; webhook_state: string }
interface RecipientRow { id: string; address: string; status: RecipientStatus; terminal: number; rank: number; last_event_at: string | null; stale: number; reason: string | null; next_check_at: string | null }

export function parseEvent(body: unknown): { type: string; eventId: string; messageId: string | null; recipient: string | null; terminal: number | null; eventAt: string; payload: Record<string, unknown> } | { malformed: string } {
  if (!body || typeof body !== "object") return { malformed: "body is not an object" };
  const b = body as Partial<EmailEventMessage> & { metadata?: { eventTimestamp?: unknown } };
  const type = typeof b.type === "string" ? b.type : null;
  const p = b.payload && typeof b.payload === "object" ? b.payload : null;
  if (!type || !p) return { malformed: "missing type or payload" };
  const eventId = typeof p.eventId === "string" && p.eventId ? p.eventId : null;
  if (!eventId || eventId.length > 128) return { malformed: "missing eventId" };
  const ts = b.metadata?.eventTimestamp;
  const eventAt = typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? new Date(ts).toISOString() : nowIso();
  return {
    type, eventId,
    messageId: typeof p.messageId === "string" && p.messageId ? p.messageId : null,
    recipient: typeof p.recipient === "string" && p.recipient ? p.recipient : null,
    terminal: typeof p.terminal === "boolean" ? (p.terminal ? 1 : 0) : null,
    eventAt, payload: p as Record<string, unknown>,
  };
}

/** Payload to store: whole when it fits, else the essential fields with every string cut to 2 KB (still valid JSON). */
export function storedPayload(p: Record<string, unknown>): { json: string; truncated: number } {
  const whole = JSON.stringify(p);
  if (whole.length <= PAYLOAD_CAP) return { json: whole, truncated: 0 };
  const cut = (v: unknown): unknown => typeof v === "string" ? v.slice(0, 2048) : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 32).map(([k, x]) => [k, cut(x)])) : Array.isArray(v) ? v.slice(0, 8).map(cut) : v;
  const keep = ["eventId", "messageId", "recipient", "sender", "subject", "terminal", "delivery", "bounce", "failure", "rejection", "complaint"];
  const reduced = Object.fromEntries(keep.filter((k) => k in p).map((k) => [k, cut(p[k])]));
  let json = JSON.stringify({ truncated: true, ...reduced });
  if (json.length > PAYLOAD_CAP) {
    // Still too big (many or nested fields): keep scalars and the two fields the transition function reads.
    const scalars = Object.fromEntries(keep.filter((k) => k in p && (typeof p[k] !== "object" || p[k] === null)).map((k) => [k, cut(p[k])]));
    const b = p.bounce as Record<string, unknown> | undefined;
    const d = p.delivery as Record<string, unknown> | undefined;
    json = JSON.stringify({ truncated: true, ...scalars, bounce: b && typeof b === "object" ? { type: typeof b.type === "string" ? b.type.slice(0, 16) : null } : undefined, delivery: d && typeof d === "object" ? { status: typeof d.status === "string" ? d.status.slice(0, 32) : null } : undefined });
  }
  return { json, truncated: 1 };
}

export async function handleEvent(env: Env, body: unknown): Promise<EventOutcome> {
  const ev = parseEvent(body);
  if ("malformed" in ev) return { stored: false, attached: false, applied: false, orphan: false, malformed: ev.malformed };
  const now = nowIso();
  const { json: payloadJson, truncated } = storedPayload(ev.payload);
  const recipientNorm = ev.recipient?.toLowerCase() ?? null;

  const attempt = ev.messageId
    ? await env.DB.prepare("SELECT a.id, a.app_id, a.domain_id, a.from_addr, a.from_name, a.subject, a.created_at, a.rfc_message_id, p.webhook_url, p.webhook_state FROM attempts a JOIN apps p ON p.id = a.app_id WHERE a.cf_message_id = ?1").bind(ev.messageId).first<AttemptRow>()
    : null;
  const recipient = attempt && recipientNorm
    ? await env.DB.prepare("SELECT id, address, status, terminal, rank, last_event_at, stale, reason, next_check_at FROM recipients WHERE attempt_id = ?1 AND address_norm = ?2").bind(attempt.id, recipientNorm).first<RecipientRow>()
    : null;

  const run = ulid();
  // "This run stored the event": the row carries our token. Every side statement is guarded on it, so a replayed message (same id,
  // whatever its body, whatever the millisecond) changes nothing.
  const mine = "EXISTS (SELECT 1 FROM events x WHERE x.id = ?13 AND x.run_token = ?14)";
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, payload_json, payload_truncated, event_at, received_at, attempt_id, recipient_id, run_token) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) ON CONFLICT (id) DO NOTHING RETURNING id",
    ).bind(ev.eventId, ev.messageId, recipientNorm, ev.type, ev.terminal, payloadJson, truncated, ev.eventAt, now, attempt?.id ?? null, recipient?.id ?? null, run),
  ];
  let applied = false;
  let deliveryId: string | null = null;
  if (attempt && recipient) {
    const cur: RecipientState = { status: recipient.status, terminal: !!recipient.terminal, rank: recipient.rank, last_event_at: recipient.last_event_at, stale: !!recipient.stale, reason: recipient.reason, next_check_at: recipient.next_check_at };
    const evidence = evidenceFromEvent(ev.type, ev.terminal, ev.eventAt, payloadJson);
    const next = evidence ? apply(cur, evidence) : null;
    if (next && evidence) {
      applied = true;
      stmts.push(env.DB.prepare(
        `UPDATE recipients SET status = ?2, terminal = ?3, rank = ?4, last_event_at = ?5, stale = 0, reason = ?6, next_check_at = ?7, provider = COALESCE(?8, provider), delivery_ms = COALESCE(?9, delivery_ms), updated_at = ?10
         WHERE id = ?1 AND status = ?15 AND rank = ?11 AND last_event_at IS ?12 AND ${mine}`,
      ).bind(recipient.id, next.status, next.terminal ? 1 : 0, next.rank, next.last_event_at, next.reason, next.next_check_at, evidence.provider, evidence.delivery_ms, now, cur.rank, cur.last_event_at, ev.eventId, run, cur.status));
      // Seen by the transition function: marked only if the write above went through (same state and evidence time).
      stmts.push(env.DB.prepare("UPDATE events SET applied_at = ?2 WHERE id = ?1 AND run_token = ?3 AND EXISTS (SELECT 1 FROM recipients r WHERE r.id = ?4 AND r.status = ?5 AND r.last_event_at = ?6 AND r.terminal = ?7)").bind(ev.eventId, now, run, recipient.id, next.status, next.last_event_at, next.terminal ? 1 : 0));
      if (attempt.webhook_url && attempt.webhook_state !== "off") {
        const d = notifyRecipient(env, attempt, await toList(env, attempt.id), recipient, next, now);
        stmts.push(d.stmt); deliveryId = d.id;
      }
    } else {
      // Nothing to apply (older non-terminal, lower rank, or a type the function does not know): seen, settled.
      stmts.push(env.DB.prepare("UPDATE events SET applied_at = ?2 WHERE id = ?1 AND run_token = ?3").bind(ev.eventId, now, run));
    }
  }
  if (attempt?.domain_id) {
    stmts.push(env.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1 AND (events_last_seen_at IS NULL OR events_last_seen_at < ?3) AND EXISTS (SELECT 1 FROM events x WHERE x.id = ?4 AND x.run_token = ?5)").bind(attempt.domain_id, now, plusMs(now, -SEEN_COALESCE_MS), ev.eventId, run));
  }
  const results = await env.DB.batch(stmts);
  const stored = results[0].results.length === 1;
  if (!stored) return { stored: false, attached: !!attempt, applied: false, orphan: !attempt };
  if (applied && results[1].meta.changes !== 1) {
    // A concurrent writer moved the recipient between our read and our write: recompute from the row as it is now.
    applied = false;
    await applyAttachedEvents(env, attempt!.id);
  } else if (deliveryId) {
    await enqueueDeliveries(env, [deliveryId]);
  }
  return { stored: true, attached: !!attempt, applied, orphan: !attempt };
}

async function toList(env: Env, attemptId: string) {
  const r = await env.DB.prepare("SELECT address FROM recipients WHERE attempt_id = ?1 AND field = 'to' ORDER BY rowid").bind(attemptId).all<{ address: string }>();
  return r.results.map((x) => x.address);
}

/**
 * Apply every event attached to an attempt through the transition function (orphans attached by Batch C or reconciliation; events a
 * consumer stored but could not apply). Each write is guarded by the state it was computed from; each applied transition gets its
 * webhook delivery, guarded on that write. Idempotent: re-running changes nothing.
 */
export async function applyAttachedEvents(env: Env, attemptId: string): Promise<number> {
  const evs = await env.DB.prepare("SELECT e.id, e.type, e.terminal, e.event_at, e.recipient_id, e.payload_json FROM events e WHERE e.attempt_id = ?1 AND e.recipient_id IS NOT NULL AND e.applied_at IS NULL AND e.type NOT LIKE 'reconciliation.%' ORDER BY e.event_at, e.received_at LIMIT 200").bind(attemptId)
    .all<{ id: string; type: string; terminal: number | null; event_at: string; recipient_id: string; payload_json: string | null }>();
  if (!evs.results.length) return 0;
  const [attempt, rows] = await Promise.all([
    env.DB.prepare("SELECT a.id, a.app_id, a.domain_id, a.from_addr, a.from_name, a.subject, a.created_at, a.rfc_message_id, p.webhook_url, p.webhook_state FROM attempts a JOIN apps p ON p.id = a.app_id WHERE a.id = ?1").bind(attemptId).first<AttemptRow>(),
    env.DB.prepare("SELECT id, address, status, terminal, rank, last_event_at, stale, reason, next_check_at FROM recipients WHERE attempt_id = ?1 ORDER BY rowid").bind(attemptId).all<RecipientRow & { address: string }>(),
  ]);
  if (!attempt) return 0;
  const states = new Map(rows.results.map((r) => [r.id, { status: r.status, terminal: !!r.terminal, rank: r.rank, last_event_at: r.last_event_at, stale: !!r.stale, reason: r.reason, next_check_at: r.next_check_at } as RecipientState]));
  const starts = new Map([...states].map(([k, v]) => [k, { rank: v.rank, last_event_at: v.last_event_at }]));
  const now = nowIso();
  const startStatus = new Map([...states].map(([k, v]) => [k, v.status]));
  const finals = new Map<string, { next: RecipientState; provider: string | null; delivery_ms: number | null }>();
  const byRecipient = new Map<string, string[]>();
  for (const e of evs.results) {
    (byRecipient.get(e.recipient_id) ?? byRecipient.set(e.recipient_id, []).get(e.recipient_id)!).push(e.id);
    const cur = states.get(e.recipient_id);
    const ev = evidenceFromEvent(e.type, e.terminal, e.event_at, e.payload_json);
    if (!cur || !ev) continue;
    const next = apply(cur, ev);
    if (next) { states.set(e.recipient_id, next); finals.set(e.recipient_id, { next, provider: ev.provider, delivery_ms: ev.delivery_ms }); }
  }
  // One guarded write per recipient (its final state); intermediate states are in the events trail, not notified separately.
  // Events are marked seen: unconditionally when they changed nothing, guarded on the recipient write otherwise.
  const stmts: D1PreparedStatement[] = [];
  const deliveries: string[] = [];
  const to = attempt.webhook_url && attempt.webhook_state !== "off" ? await toList(env, attemptId) : null;
  for (const [rid, ids] of byRecipient) {
    const f = finals.get(rid);
    const marks = ids.map((_, i) => `?${i + 2}`).join(", ");
    if (!f) {
      if (states.has(rid)) stmts.push(env.DB.prepare(`UPDATE events SET applied_at = ?1 WHERE id IN (${marks})`).bind(now, ...ids));
      continue;
    }
    const start = starts.get(rid)!;
    stmts.push(env.DB.prepare(
      `UPDATE recipients SET status = ?2, terminal = ?3, rank = ?4, last_event_at = ?5, stale = 0, reason = ?6, next_check_at = ?7, provider = COALESCE(?8, provider), delivery_ms = COALESCE(?9, delivery_ms), updated_at = ?10
       WHERE id = ?1 AND status = ?13 AND rank = ?11 AND last_event_at IS ?12`,
    ).bind(rid, f.next.status, f.next.terminal ? 1 : 0, f.next.rank, f.next.last_event_at, f.next.reason, f.next.next_check_at, f.provider, f.delivery_ms, now, start.rank, start.last_event_at, startStatus.get(rid)));
    stmts.push(env.DB.prepare(`UPDATE events SET applied_at = ?1 WHERE id IN (${marks}) AND EXISTS (SELECT 1 FROM recipients r WHERE r.id = ?${ids.length + 2} AND r.status = ?${ids.length + 3} AND r.last_event_at = ?${ids.length + 4} AND r.terminal = ?${ids.length + 5})`)
      .bind(now, ...ids, rid, f.next.status, f.next.last_event_at, f.next.terminal ? 1 : 0));
    if (to) {
      const r = rows.results.find((x) => x.id === rid)!;
      const d = notifyRecipient(env, attempt, to, r, f.next, now);
      stmts.push(d.stmt); deliveries.push(d.id);
    }
  }
  if (!stmts.length) return 0;
  if (attempt.domain_id) stmts.push(env.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1 AND (events_last_seen_at IS NULL OR events_last_seen_at < ?3)").bind(attempt.domain_id, now, plusMs(now, -SEEN_COALESCE_MS)));
  await env.DB.batch(stmts);
  if (deliveries.length) await enqueueDeliveries(env, deliveries);
  return finals.size;
}

/** Dead-letter row for a message the consumer refuses (malformed), acked rather than retried. */
export function deadLetterStatement(env: Env, queue: string, body: unknown, error: string) {
  // The app the message was for, when it names one (a webhook delivery does), so Diagnostics can say whose it was.
  const raw = (body as { app_id?: unknown } | null)?.app_id;
  const appId = typeof raw === "string" && raw.length <= 64 ? raw : null;
  return env.DB.prepare("INSERT INTO dead_letters (id, queue, app_id, body_json, error, received_at) VALUES (?1, ?2, ?6, ?3, ?4, ?5)")
    .bind(newId("dl"), queue, JSON.stringify(body ?? null).slice(0, 65536), error.slice(0, 1024), nowIso(), appId);
}
