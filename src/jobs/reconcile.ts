import type { Env } from "../env";
import { nowIso, plusMs } from "../ids";
import type { Lease } from "./scheduled";
import { getCredentials } from "../token";
import { outbound } from "../outbound";
import { apply, evidenceFromEvent, type RecipientState, type RecipientStatus } from "../send/apply";
import { applyAttachedEvents } from "../events";
import { enqueueDeliveries, notifyRecipient } from "../webhooks";
import { newId } from "../ids";
import { reconcileQueued } from "../send/queued";
import { sandboxMessageId } from "../send/send";
import { RANK } from "../send/apply";
import { adoptUnownedInbound } from "../inbound";

/**
 * Reconciliation (spec §6.3), due-work scheduling, no cursor:
 * (a) `accepted` attempts older than 2 min: without a message id → `unknown` (the response never came back); with one → `unknown`
 *     too, recipients `accepted` → `unknown` (Batch C never ran), the idempotency claim finished so replays answer.
 * (b) non-terminal recipients due (`next_check_at <= now`), oldest first, ≤ 200: GraphQL `emailSendingAdaptive` by message id,
 *     evidence applied through the transition function, `next_check_at = now + 2 h`; no evidence after 24 h → `stale = 1`.
 * (c) orphan events attached where an attempt now has the message id, then applied.
 * (d) inbound `received` older than 10 min → `unknown`.
 */
export const ACCEPTED_GRACE_MS = 2 * 60_000;
export const RECHECK_MS = 2 * 3600_000;
export const STALE_AFTER_MS = 24 * 3600_000;
export const DUE_BATCH = 200;
export const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
export const timing = { graphqlTimeoutMs: 20_000 };

export interface ReconcileReport { finished_attempts: number; checked: number; applied: number; stale: number; orphans_attached: number; graphql_error: string | null; lag_ms: number | null }

export async function reconcile(env: Env, lease?: Lease): Promise<ReconcileReport> {
  const now = nowIso();
  const report: ReconcileReport = { finished_attempts: 0, checked: 0, applied: 0, stale: 0, orphans_attached: 0, graphql_error: null, lag_ms: null };

  // (a)
  const cutoff = plusMs(now, -ACCEPTED_GRACE_MS);
  const stuck = await env.DB.prepare("SELECT a.id, a.app_id, a.from_addr, a.from_name, a.subject, a.created_at, a.rfc_message_id, p.webhook_url, p.webhook_state FROM attempts a JOIN apps p ON p.id = a.app_id WHERE a.state = 'accepted' AND a.sandbox = 0 AND ((a.queued_at IS NULL AND a.created_at < ?1) OR a.dispatched_at < ?1) LIMIT 200").bind(cutoff)
    .all<{ id: string; app_id: string; from_addr: string; from_name: string | null; subject: string; created_at: string; webhook_url: string | null; webhook_state: string ; rfc_message_id: string | null}>();
  for (const a of stuck.results) {
    const stmts = [
      env.DB.prepare("UPDATE attempts SET state = 'unknown', reason = COALESCE(reason, 'no answer from Cloudflare recorded'), finished_at = COALESCE(finished_at, ?2), updated_at = ?2 WHERE id = ?1 AND state = 'accepted'").bind(a.id, now),
      env.DB.prepare("UPDATE recipients SET status = 'unknown', rank = 2, reason = COALESCE(reason, 'no answer from Cloudflare recorded'), last_event_at = ?2, next_check_at = ?2, updated_at = ?2 WHERE attempt_id = ?1 AND status = 'accepted'").bind(a.id, now),
      env.DB.prepare("UPDATE idem SET state = 'done', response_status = 202, response_json = ?2 WHERE attempt_id = ?1 AND state = 'claimed'").bind(a.id, JSON.stringify({ id: a.id, status: "unknown" })),
    ];
    const ids: string[] = [];
    if (a.webhook_url && a.webhook_state !== "off") {
      const recs = await env.DB.prepare("SELECT id, address, field FROM recipients WHERE attempt_id = ?1 ORDER BY rowid").bind(a.id).all<{ id: string; address: string; field: string; status: string }>();
      const to = recs.results.filter((r) => r.field === "to").map((r) => r.address);
      const accepted = await env.DB.prepare("SELECT id, address FROM recipients WHERE attempt_id = ?1 AND status = 'accepted'").bind(a.id).all<{ id: string; address: string }>();
      for (const r of accepted.results) {
        const d = notifyRecipient(env, a, to, r, { status: "unknown", terminal: false, reason: "no answer from Cloudflare recorded", last_event_at: now }, now);
        stmts.push(d.stmt); ids.push(d.id);
      }
    }
    const r = await env.DB.batch(stmts);
    if (r[0].meta.changes === 1) { report.finished_attempts++; if (ids.length) await enqueueDeliveries(env, ids); }
  }

  // (a-sandbox) a sandbox send interrupted before its outcome was written: nothing went to Cloudflare, so it is
  // finished as it would have been (every accepted recipient delivered), never marked unknown or looked up in analytics.
  const stuckSandbox = await env.DB.prepare("SELECT a.id, a.app_id, a.from_addr, a.from_name, a.subject, a.created_at, p.webhook_url, p.webhook_state FROM attempts a JOIN apps p ON p.id = a.app_id WHERE a.state = 'accepted' AND a.sandbox = 1 AND ((a.queued_at IS NULL AND a.created_at < ?1) OR a.dispatched_at < ?1) LIMIT 200").bind(cutoff)
    .all<{ id: string; app_id: string; from_addr: string; from_name: string | null; subject: string; created_at: string; webhook_url: string | null; webhook_state: string }>();
  for (const a of stuckSandbox.results) {
    const mid = sandboxMessageId(a.id);
    const recs = (await env.DB.prepare("SELECT id, address, field, status FROM recipients WHERE attempt_id = ?1 ORDER BY rowid").bind(a.id).all<{ id: string; address: string; field: string; status: string }>()).results;
    // As deliver() would have finished it: `partial` when a recipient was suppressed before sending, else `sent`.
    const state = recs.some((r) => r.status === "suppressed") ? "partial" : "sent";
    const stmts = [
      env.DB.prepare("UPDATE attempts SET state = ?4, cf_message_id = COALESCE(cf_message_id, ?2), rfc_message_id = COALESCE(rfc_message_id, ?2), finished_at = COALESCE(finished_at, ?3), updated_at = ?3 WHERE id = ?1 AND state = 'accepted' AND sandbox = 1").bind(a.id, mid, now, state),
      env.DB.prepare("UPDATE recipients SET status = 'delivered', terminal = 1, rank = ?3, reason = NULL, last_event_at = ?2, next_check_at = NULL, updated_at = ?2 WHERE attempt_id = ?1 AND status = 'accepted' AND EXISTS (SELECT 1 FROM attempts WHERE id = ?1 AND state = ?4)").bind(a.id, now, RANK.delivered, state),
      env.DB.prepare("UPDATE idem SET state = 'done', response_status = 200, response_json = ?3 WHERE app_id = ?1 AND attempt_id = ?2 AND state = 'claimed'").bind(a.app_id, a.id, JSON.stringify({ id: a.id, message_id: mid })),
    ];
    // The app's webhook hears email.delivered as it would have: one row per recipient, guarded on that recipient's write.
    const ids: string[] = [];
    if (a.webhook_url && a.webhook_state !== "off") {
      const to = recs.filter((r) => r.field === "to").map((r) => r.address);
      for (const r of recs.filter((x) => x.status === "accepted")) {
        const d = notifyRecipient(env, { ...a, rfc_message_id: mid }, to, r, { status: "delivered", terminal: true, reason: null, last_event_at: now }, now);
        stmts.push(d.stmt); ids.push(d.id);
      }
    }
    const res = await env.DB.batch(stmts);
    if (res[0].meta.changes === 1) { report.finished_attempts++; if (ids.length) await enqueueDeliveries(env, ids); }
  }

  // (a') sends waiting for the queue: re-enqueued after 5 minutes, failed after an hour.
  await reconcileQueued(env).catch((e) => console.warn("queued sends", e instanceof Error ? e.message : String(e)));
  // (a'') inbound mail an older Worker finished during an upgrade, given its app.
  await adoptUnownedInbound(env).catch((e) => console.warn("unowned inbound", e instanceof Error ? e.message : String(e)));

  // (c) before (b): attached orphans are evidence (b) need not fetch.
  const orphanMsgs = await env.DB.prepare("SELECT DISTINCT e.cf_message_id FROM events e JOIN attempts a ON a.cf_message_id = e.cf_message_id WHERE e.attempt_id IS NULL AND e.cf_message_id IS NOT NULL LIMIT 200").all<{ cf_message_id: string }>();
  for (const o of orphanMsgs.results) {
    const att = await env.DB.prepare("SELECT id FROM attempts WHERE cf_message_id = ?1").bind(o.cf_message_id).first<{ id: string }>();
    if (!att) continue;
    const r = await env.DB.prepare("UPDATE events SET attempt_id = ?1, recipient_id = (SELECT r.id FROM recipients r WHERE r.attempt_id = ?1 AND r.address_norm = events.recipient_norm) WHERE cf_message_id = ?2 AND attempt_id IS NULL").bind(att.id, o.cf_message_id).run();
    report.orphans_attached += r.meta.changes;
    await applyAttachedEvents(env, att.id);
  }

  // (c') attached events the transition function has not seen (`applied_at IS NULL`: a lost guard, an orphan attached by Batch C,
  // a consumer that died after its batch): re-apply, oldest first. applyAttachedEvents marks what it saw, so this converges.
  const unapplied = await env.DB.prepare(
    "SELECT e.attempt_id, min(e.received_at) AS first FROM events e WHERE e.attempt_id IS NOT NULL AND e.recipient_id IS NOT NULL AND e.applied_at IS NULL AND e.type NOT LIKE 'reconciliation.%' GROUP BY e.attempt_id ORDER BY first LIMIT 100",
  ).all<{ attempt_id: string }>();
  for (const u of unapplied.results) await applyAttachedEvents(env, u.attempt_id);

  // (b)
  const due = await env.DB.prepare(
    `SELECT r.id, r.attempt_id, r.address, r.address_norm, r.status, r.terminal, r.rank, r.last_event_at, r.stale, r.reason, r.next_check_at, r.created_at,
            a.cf_message_id, a.rfc_message_id, a.app_id, a.from_addr, a.from_name, a.subject, a.created_at AS attempt_created_at, p.webhook_url, p.webhook_state
     FROM recipients r JOIN attempts a ON a.id = r.attempt_id JOIN apps p ON p.id = a.app_id
     WHERE r.terminal = 0 AND r.next_check_at IS NOT NULL AND r.next_check_at <= ?1 AND a.cf_message_id IS NOT NULL AND a.sandbox = 0
     ORDER BY r.next_check_at LIMIT ?2`,
  ).bind(now, DUE_BATCH).all<DueRow>();
  if (due.results.length) {
    let creds: { token: string; accountId: string } | null = null;
    try { creds = await getCredentials(env); } catch (e) { report.graphql_error = e instanceof Error ? e.message : String(e); }
    if (creds) {
      const byMessage = new Map<string, DueRow[]>();
      for (const r of due.results) { const l = byMessage.get(r.cf_message_id) ?? []; l.push(r); byMessage.set(r.cf_message_id, l); }
      for (const [messageId, rows] of byMessage) {
        if (lease && Date.now() > lease.stopAt) break;
        let evs: GraphEvent[];
        try { evs = await fetchEvents(creds, messageId, rows[0].attempt_created_at); } catch (e) { report.graphql_error = e instanceof Error ? e.message : String(e); break; }
        for (const r of rows) {
          report.checked++;
          const mine = evs.filter((e) => recipientOf(e) === r.address_norm).sort((x, y) => x.datetime.localeCompare(y.datetime));
          const cur: RecipientState = { status: r.status, terminal: !!r.terminal, rank: r.rank, last_event_at: r.last_event_at, stale: !!r.stale, reason: r.reason, next_check_at: r.next_check_at };
          let next: RecipientState | null = null;
          let last: { status: RecipientStatus; terminal: boolean; reason: string | null; at: string } | null = null;
          for (const e of mine) {
            const ev = graphEvidence(e);
            if (!ev) continue;
            const n = apply(next ?? cur, ev);
            if (n) { next = n; last = ev; }
          }
          // The same row read again (an open soft bounce or delay, every pass) is nothing new: no write, no trail row.
          if (next && next.status === cur.status && next.terminal === cur.terminal && next.last_event_at === cur.last_event_at && next.reason === cur.reason) { next = null; last = null; }
          const checkAt = plusMs(now, RECHECK_MS);
          const stale = !next && Date.parse(r.created_at) < Date.now() - STALE_AFTER_MS ? 1 : r.stale;
          if (next && last) {
            report.applied++;
            const stmts = [env.DB.prepare(
              "UPDATE recipients SET status = ?2, terminal = ?3, rank = ?4, last_event_at = ?5, stale = 0, reason = ?6, next_check_at = ?7, updated_at = ?8 WHERE id = ?1 AND rank = ?9 AND last_event_at IS ?10 AND status = ?11",
            ).bind(r.id, next.status, next.terminal ? 1 : 0, next.rank, next.last_event_at, next.reason, next.terminal ? null : checkAt, now, cur.rank, cur.last_event_at, cur.status)];
            // Evidence trail (04 §7: source Reconciliation): a synthetic event row, ignored by the transition passes.
            stmts.push(env.DB.prepare(
              "INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, payload_json, payload_truncated, event_at, received_at, attempt_id, recipient_id, applied_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10, ?8 WHERE EXISTS (SELECT 1 FROM recipients x WHERE x.id = ?10 AND x.status = ?11 AND x.last_event_at = ?7)",
            ).bind(newId("rec"), messageId, r.address_norm, `reconciliation.${last.status}`, last.terminal ? 1 : 0, JSON.stringify({ status: last.status, reason: last.reason, source: "emailSendingAdaptive" }), last.at, now, r.attempt_id, r.id, next.status));
            const ids: string[] = [];
            if (r.webhook_url && r.webhook_state !== "off") {
              const toRows = await env.DB.prepare("SELECT address FROM recipients WHERE attempt_id = ?1 AND field = 'to' ORDER BY rowid").bind(r.attempt_id).all<{ address: string }>();
              const d = notifyRecipient(env, { id: r.attempt_id, app_id: r.app_id, from_addr: r.from_addr, from_name: r.from_name, subject: r.subject, created_at: r.attempt_created_at, rfc_message_id: r.rfc_message_id }, toRows.results.map((x) => x.address), { id: r.id, address: r.address }, next, now);
              stmts.push(d.stmt); ids.push(d.id);
            }
            const res = await env.DB.batch(stmts);
            if (res[0].meta.changes === 1 && ids.length) await enqueueDeliveries(env, ids);
          } else {
            if (stale && !r.stale) report.stale++;
            await env.DB.prepare("UPDATE recipients SET next_check_at = ?2, stale = ?3, updated_at = ?4 WHERE id = ?1 AND terminal = 0").bind(r.id, checkAt, stale, now).run();
          }
        }
      }
    }
  }

  // (d) A row nobody finished in 10 minutes is `unknown`; a late Cloudflare retry may still resume it (A20). Expired dedup keys go.
  await env.DB.prepare("UPDATE inbound SET outcome = 'unknown', reason = COALESCE(reason, 'processing did not finish'), updated_at = ?1 WHERE stage = 'received' AND outcome IS NULL AND updated_at < ?2").bind(now, plusMs(now, -10 * 60_000)).run();
  await env.DB.prepare("DELETE FROM inbound_seen WHERE expires_at <= ?1").bind(now).run();

  // Oldest recipient still being checked. A row already marked stale is reported as stale and excluded: Cloudflare has nothing
  // for it, so counting it made the lag grow without bound (seen at 25 h on a domain probe that never got an event).
  const lag = await env.DB.prepare("SELECT min(r.created_at) AS m FROM recipients r JOIN attempts a ON a.id = r.attempt_id WHERE r.terminal = 0 AND r.stale = 0 AND a.cf_message_id IS NOT NULL AND a.sandbox = 0").first<{ m: string | null }>();
  report.lag_ms = lag?.m ? Date.now() - Date.parse(lag.m) : null;
  return report;
}

interface DueRow { id: string; attempt_id: string; address: string; address_norm: string; status: RecipientStatus; terminal: number; rank: number; last_event_at: string | null; stale: number; reason: string | null; next_check_at: string | null; created_at: string; cf_message_id: string; rfc_message_id: string | null; app_id: string; from_addr: string; from_name: string | null; subject: string; attempt_created_at: string; webhook_url: string | null; webhook_state: string }

export interface GraphEvent { datetime: string; status: string; to: string; envelopeTo?: string | null; errorCause: string | null; errorDetail: string | null; isLastEvent: number }

/**
 * Whose row it is: `envelopeTo`, the one recipient the row is about. `to` is the message's whole To list
 * ("owner@x, suppressed-probe@d" for a domain probe, seen live 12 Dec 2026), so matching on it never resolved a send with
 * several recipients. A row without `envelopeTo` falls back to a `to` naming a single address, as before.
 */
export const recipientOf = (e: GraphEvent) => (e.envelopeTo || e.to).trim().toLowerCase(); // a list never equals one address

/** `emailSendingAdaptive` rows for one message id, from the attempt's day to today (31-day retention, at most). */
export async function fetchEvents(creds: { token: string; accountId: string }, messageId: string, since: string): Promise<GraphEvent[]> {
  // emailSendingAdaptive filters on `datetime_*` with Time values (there is no `date_*` argument on this dataset).
  const start = new Date(Math.max(Date.parse(since) - 86400_000, Date.now() - 30 * 86400_000)).toISOString();
  const end = new Date(Date.now() + 3600_000).toISOString();
  const query = `query ($accountTag: string!, $start: Time!, $end: Time!, $mid: string!) { viewer { accounts(filter: { accountTag: $accountTag }) {
    emailSendingAdaptive(filter: { datetime_geq: $start, datetime_leq: $end, messageId: $mid }, limit: 2000, orderBy: [datetime_ASC]) { datetime status to envelopeTo errorCause errorDetail isLastEvent } } } }`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timing.graphqlTimeoutMs);
  try {
    const res = await outbound.fetch(GRAPHQL_URL, { method: "POST", signal: ctrl.signal, headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { accountTag: creds.accountId, start, end, mid: messageId } }) });
    if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
    const j = (await res.json()) as { data?: { viewer?: { accounts?: { emailSendingAdaptive?: GraphEvent[] }[] } }; errors?: { message: string }[] };
    if (j.errors?.length) throw new Error(`GraphQL: ${j.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
    const rows = j.data?.viewer?.accounts?.[0]?.emailSendingAdaptive;
    if (!Array.isArray(rows)) throw new Error("GraphQL: no data");
    return rows.filter((r) => r && typeof r.datetime === "string" && typeof r.status === "string" && typeof r.to === "string");
  } finally { clearTimeout(timer); }
}

/** Analytics status → recipient evidence (source reconciliation). Unknown statuses are ignored, never guessed. */
const GRAPH_STATUS: Record<string, RecipientStatus> = {
  delivered: "delivered", queued: "sent", sent: "sent", deferred: "deferred", delivery_delayed: "deferred", deliveryDelayed: "deferred",
  bounced: "bounced_hard", bounce: "bounced_hard", failed: "failed", rejected: "rejected", suppressed: "suppressed", complained: "complained", complaint: "complained",
};
/** deliveryFailed is "bounced (hard or soft)" (Email Service docs, Activity log). While Cloudflare may still retry
 *  (isLastEvent 0) it is a soft bounce, open, whatever the reply says ("552 mailbox full" is retried). On the last
 *  event the remote server's reply says which: permanent / 5xx → hard; temporary / 4xx → soft; neither → hard. */
const BOUNCE_WORD = /(?<![a-z])(?:permanent|temporar|transient)|(?<![\w.-])[45](?:\d\d|\.\d{1,3}\.\d{1,3})(?!\w|\.\d)/i;
export function bounceKind(e: Pick<GraphEvent, "errorCause" | "errorDetail" | "isLastEvent">): "bounced_hard" | "bounced_soft" {
  // The first word or reply code decides: a diagnostic id further on ("…dsi534228585a.550 - gsmtp") must not.
  // A code stands alone: not glued to letters, digits, dots or a preceding hyphen.
  if (!e.isLastEvent) return "bounced_soft";
  const m = BOUNCE_WORD.exec(`${e.errorDetail ?? ""} ${e.errorCause ?? ""}`);
  return !m || /^(?:permanent|5)/i.test(m[0]) ? "bounced_hard" : "bounced_soft";
}

export function graphEvidence(e: GraphEvent): { status: RecipientStatus; terminal: boolean; at: string; reason: string | null; source: "reconciliation" } | null {
  const status = e.status === "deliveryFailed" ? bounceKind(e) : GRAPH_STATUS[e.status];
  if (!status) return null;
  // A soft bounce stays open (Cloudflare may retry) until Cloudflare marks it the last event, as the event feed's terminal flag does.
  const terminal = status === "bounced_soft" ? !!e.isLastEvent : status === "delivered" || status === "bounced_hard" || status === "failed" || status === "rejected" || status === "suppressed" || status === "complained";
  const at = Number.isNaN(Date.parse(e.datetime)) ? nowIso() : new Date(e.datetime).toISOString();
  const reason = e.errorDetail || e.errorCause || null;
  return { status, terminal, at, reason: reason ? String(reason).slice(0, 512) : null, source: "reconciliation" };
}
