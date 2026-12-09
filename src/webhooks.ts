import type { Env } from "./env";
import { newId, nowIso, plusMs } from "./ids";
import { open } from "./crypto";
import { checkOutboundUrl } from "./urlpolicy";
import { outbound } from "./outbound";
import { HttpError } from "./http";
import type { RecipientStatus } from "./send/apply";
import { eventTypeFor } from "./send/apply";
import { mintInboundLinks, publicHost } from "./attlinks";

/**
 * Webhooks to apps (spec §3.7, §6.2): the deliveries outbox. Rows are inserted `pending` in the same batch as the state change
 * that caused them, enqueued best-effort right after, swept by the five-minute cron; the consumer claims a row with a 2-minute lease,
 * signs the payload for every live secret, and drives the business retries itself.
 */
export const API_VERSION = "2026-12-01";
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 12 * 3600_000];
export const DELIVERY_DEADLINE_MS = 24 * 3600_000;
export const CLAIM_LEASE_MS = 2 * 60_000;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const RESPONSE_READ_CAP = 64 * 1024;
export const PAYLOAD_INLINE_CAP = 64 * 1024;
export const OUTBOX_BATCH = 500;

export interface DeliveryRow {
  id: string; app_id: string; event_id: string; event_type: string; subject_id: string; recipient_id: string | null; payload_json: string | null; payload_r2_key: string | null;
  endpoint_url: string; state: "pending" | "queued" | "delivered" | "retrying" | "dead"; attempts: number; last_status: number | null; last_error: string | null;
  next_at: string | null; deadline_at: string; lease_until: string | null; delivered_at: string | null; dead_at: string | null; replay_of: string; created_at: string; updated_at: string;
}

export interface AttemptLite { id: string; from_addr: string; from_name: string | null; subject: string; created_at: string; rfc_message_id?: string | null }
export interface RecipientEvidence { address: string; status: RecipientStatus; terminal: boolean; reason: string | null; at: string }

/** Payload per §3.7 for a recipient state change. */
export const eventIdFor = (attemptId: string, recipientId: string, status: string) => `evt_${attemptId}_${recipientId}_${status}`;

export function recipientEventPayload(a: AttemptLite, to: string[], r: RecipientEvidence & { recipient_id: string }) {
  const type = eventTypeFor(r.status) ?? "email.unknown";
  return {
    type,
    id: eventIdFor(a.id, r.recipient_id, r.status),
    created_at: r.at,
    api_version: API_VERSION,
    data: {
      email: { id: a.id, from: a.from_name ? `${a.from_name} <${a.from_addr}>` : a.from_addr, to, subject: a.subject, created_at: a.created_at, message_id: a.rfc_message_id ?? null },
      recipient: { address: r.address, status: r.status, terminal: r.terminal, reason: r.reason, at: r.at },
    },
  };
}

/**
 * A pending delivery, written only if the app has a live webhook and no delivery for this event id exists yet. The endpoint URL is
 * snapshotted from the app at insert time. `event_id` is stable across retries and replays: `evt_<attempt>_<recipient id>_<status>`.
 */
export function deliveryInsert(env: Env, d: { app_id: string; subject_id: string; recipient_id: string | null; status: RecipientStatus | "inbound"; payload: unknown; now: string; event_type?: string; guard?: { recipient_id: string; status: string; last_event_at: string; terminal: boolean }; guardSql?: string }) {
  const id = newId("dl");
  const event_type = d.event_type ?? eventTypeFor(d.status as RecipientStatus) ?? "email.unknown";
  const event_id = d.recipient_id ? eventIdFor(d.subject_id, d.recipient_id, d.status) : `evt_${d.subject_id}`;
  const json = JSON.stringify(d.payload);
  // `guard`: the delivery exists only if the recipient write it announces went through in the same batch (state and evidence time match).
  // `guardSql`: a caller-built condition on code-owned values only (inbound uses it to tie the row to its still-open inbound row).
  const guard = (d.guard ? " AND EXISTS (SELECT 1 FROM recipients r WHERE r.id = ?10 AND r.status = ?11 AND r.last_event_at = ?12 AND r.terminal = ?13)" : "") + (d.guardSql ? ` AND ${d.guardSql}` : "");
  const stmt = env.DB.prepare(
    `INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, recipient_id, payload_json, endpoint_url, state, attempts, deadline_at, replay_of, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, a.webhook_url, 'pending', 0, ?8, '', ?9, ?9 FROM apps a
     WHERE a.id = ?2 AND a.webhook_url IS NOT NULL AND a.webhook_state <> 'off' AND a.archived_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM deliveries x WHERE x.app_id = ?2 AND x.event_id = ?3 AND x.replay_of = '')${guard}`,
  );
  const binds: unknown[] = [id, d.app_id, event_id, event_type, d.subject_id, d.recipient_id, json.length <= PAYLOAD_INLINE_CAP ? json : JSON.stringify({ ...(d.payload as object), data: { truncated: true } }), plusMs(d.now, DELIVERY_DEADLINE_MS), d.now];
  if (d.guard) binds.push(d.guard.recipient_id, d.guard.status, d.guard.last_event_at, d.guard.terminal ? 1 : 0);
  return { id, event_id, stmt: stmt.bind(...binds) };
}

/** One notification for a recipient transition: the delivery row, guarded on the recipient write it announces. */
export function notifyRecipient(env: Env, a: AttemptLite & { app_id: string }, to: string[], r: { id: string; address: string }, next: { status: RecipientStatus; terminal: boolean; reason: string | null; last_event_at: string | null }, now: string) {
  return deliveryInsert(env, {
    app_id: a.app_id, subject_id: a.id, recipient_id: r.id, status: next.status, now,
    payload: recipientEventPayload(a, to, { recipient_id: r.id, address: r.address, status: next.status, terminal: next.terminal, reason: next.reason, at: next.last_event_at ?? now }),
    guard: next.last_event_at ? { recipient_id: r.id, status: next.status, last_event_at: next.last_event_at, terminal: next.terminal } : undefined,
  });
}

/** Best-effort enqueue after the batch committed; rows that stay `pending` are picked up by the outbox pass. */
export async function enqueueDeliveries(env: Env, ids: string[]) {
  for (const id of ids) {
    try {
      const row = await env.DB.prepare("UPDATE deliveries SET state = 'queued', updated_at = ?2 WHERE id = ?1 AND state IN ('pending', 'retrying', 'queued') AND (lease_until IS NULL OR lease_until < ?2) RETURNING id").bind(id, nowIso()).first();
      if (!row) continue;
      await env.JOBS.send({ kind: "webhook.deliver", delivery_id: id });
    } catch (e) {
      // Put it back for the outbox pass.
      await env.DB.prepare("UPDATE deliveries SET state = CASE WHEN attempts = 0 THEN 'pending' ELSE 'retrying' END, next_at = COALESCE(next_at, ?2) WHERE id = ?1 AND state = 'queued'").bind(id, nowIso()).run().catch(() => {});
      console.warn("enqueue failed", id, e instanceof Error ? e.message : String(e));
    }
  }
}

export const STALE_QUEUED_MS = 5 * 60_000;

/**
 * Outbox pass (§6.2): enqueue due rows, bounded. Also sweeps `queued` rows nobody owns any more (the queue message was lost, or the
 * consumer died after claiming): no lease and untouched for 5 minutes. Returns how many were enqueued.
 */
export async function outboxRun(env: Env): Promise<number> {
  const now = nowIso();
  const due = await env.DB.prepare(
    `SELECT id FROM deliveries WHERE (lease_until IS NULL OR lease_until < ?1)
       AND ((state IN ('pending', 'retrying') AND (next_at IS NULL OR next_at <= ?1)) OR (state = 'queued' AND updated_at < ?3))
     ORDER BY next_at LIMIT ?2`,
  ).bind(now, OUTBOX_BATCH, plusMs(now, -STALE_QUEUED_MS)).all<{ id: string }>();
  await enqueueDeliveries(env, due.results.map((r) => r.id));
  return due.results.length;
}

const te = new TextEncoder();
async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, te.encode(data));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** `Courier-Signature: t=<unix>,v1=<hmac>[,v1=<hmac>]` over `<t>.<body>` for every live secret (active and retiring). */
export async function signPayload(secrets: string[], body: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  const parts = [`t=${t}`];
  for (const s of secrets) parts.push(`v1=${await hmacHex(s, `${t}.${body}`)}`);
  return parts.join(",");
}

export interface DeliverResult { outcome: "delivered" | "retrying" | "dead" | "skipped"; status?: number; error?: string }

/** Consumer for `webhook.deliver` (§6.2). Idempotent per row through the lease; never throws for business failures. */
export async function deliverWebhook(env: Env, deliveryId: string, ownHost?: string): Promise<DeliverResult> {
  const now = nowIso();
  const row = await env.DB.prepare(
    "UPDATE deliveries SET lease_until = ?2, updated_at = ?3 WHERE id = ?1 AND state IN ('pending', 'queued', 'retrying') AND (lease_until IS NULL OR lease_until < ?3) AND (next_at IS NULL OR next_at <= ?3) RETURNING *",
  ).bind(deliveryId, plusMs(now, CLAIM_LEASE_MS), now).first<DeliveryRow>();
  if (!row) return { outcome: "skipped" };
  if (row.deadline_at <= now) { await finish(env, row, { dead: true, status: null, error: "deadline passed" }); return { outcome: "dead", error: "deadline passed" }; }

  let url: URL;
  try { url = checkOutboundUrl(row.endpoint_url, "webhook_url", ownHost); } catch (e) {
    const error = e instanceof HttpError ? e.message : "URL refused";
    await finish(env, row, { dead: true, status: null, error });
    return { outcome: "dead", error };
  }
  let body = row.payload_json ?? (row.payload_r2_key ? await env.R2.get(row.payload_r2_key).then((o) => o?.text() ?? null) : null);
  if (body === null) { await finish(env, row, { dead: true, status: null, error: "payload missing" }); return { outcome: "dead", error: "payload missing" }; }
  // Inbound payloads carry attachment links minted for this attempt only (15 min, spec §3.7); without a public host they are null.
  if (row.event_type === "inbound.received") body = await mintInboundLinks(env, body, (await publicHost(env)) ?? ownHost);

  const secretRows = await env.DB.prepare("SELECT ciphertext, iv FROM webhook_secrets WHERE app_id = ?1 AND (state = 'active' OR (state = 'retiring' AND retire_at > ?2)) ORDER BY state").bind(row.app_id, now).all<{ ciphertext: string; iv: string }>();
  const secrets: string[] = [];
  for (const s of secretRows.results) { try { secrets.push(await open(env, s)); } catch { /* an undecryptable secret signs nothing */ } }
  if (!secrets.length) { await finish(env, row, { dead: true, status: null, error: "no live signing secret" }); return { outcome: "dead", error: "no live signing secret" }; }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WEBHOOK_TIMEOUT_MS);
  let status: number | null = null;
  let error: string | null = null;
  try {
    const res = await outbound.fetch(url, {
      method: "POST", redirect: "manual", signal: ctrl.signal, body,
      headers: { "Content-Type": "application/json", "User-Agent": `Courier/${env.COURIER_VERSION ?? "dev"}`, "Courier-Signature": await signPayload(secrets, body), "Courier-Event-Id": row.event_id, "Courier-Delivery-Id": row.id },
    });
    status = res.status;
    await readCapped(res, RESPONSE_READ_CAP);
    if (!(res.status >= 200 && res.status < 300)) error = `HTTP ${res.status}`;
  } catch (e) {
    error = ctrl.signal.aborted ? "timed out after 10 s" : `network error: ${e instanceof Error ? e.message : String(e)}`;
  } finally { clearTimeout(timer); }

  if (error === null) { await finish(env, row, { dead: false, delivered: true, status, error: null }); return { outcome: "delivered", status: status ?? undefined }; }
  const attempts = row.attempts + 1;
  const delay = RETRY_DELAYS_MS[attempts - 1];
  const nextAt = delay === undefined ? null : plusMs(nowIso(), delay);
  if (nextAt === null || nextAt > row.deadline_at) { await finish(env, row, { dead: true, status, error }); return { outcome: "dead", status: status ?? undefined, error }; }
  await env.DB.batch([
    env.DB.prepare("UPDATE deliveries SET state = 'retrying', attempts = ?2, last_status = ?3, last_error = ?4, next_at = ?5, lease_until = NULL, updated_at = ?6 WHERE id = ?1").bind(row.id, attempts, status, error.slice(0, 1024), nextAt, nowIso()),
    env.DB.prepare("UPDATE apps SET webhook_state = 'failing', updated_at = ?2 WHERE id = ?1 AND webhook_state = 'active'").bind(row.app_id, nowIso()),
  ]);
  return { outcome: "retrying", status: status ?? undefined, error };
}

async function finish(env: Env, row: DeliveryRow, r: { dead: boolean; delivered?: boolean; status: number | null; error: string | null }) {
  const now = nowIso();
  if (r.delivered) {
    await env.DB.batch([
      env.DB.prepare("UPDATE deliveries SET state = 'delivered', attempts = attempts + 1, last_status = ?2, last_error = NULL, delivered_at = ?3, lease_until = NULL, next_at = NULL, updated_at = ?3 WHERE id = ?1").bind(row.id, r.status, now),
      // The endpoint answers again: back to active when nothing else of this app is dead or retrying.
      env.DB.prepare("UPDATE apps SET webhook_state = 'active', updated_at = ?2 WHERE id = ?1 AND webhook_state = 'failing' AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.app_id = ?1 AND (d.state IN ('retrying', 'dead') OR (d.state = 'queued' AND d.attempts > 0)) AND d.id <> ?3 AND d.created_at > ?4)").bind(row.app_id, now, row.id, plusMs(now, -DELIVERY_DEADLINE_MS)),
      // An inbound message's outcome follows its delivery (§3.6): acknowledged → webhook_delivered (also after a replay of a dead one).
      ...(row.event_type === "inbound.received" ? [env.DB.prepare("UPDATE inbound SET outcome = 'webhook_delivered', stage = 'done', updated_at = ?2 WHERE id = ?1 AND outcome IN ('webhook_queued', 'webhook_dead')").bind(row.subject_id, now)] : []),
    ]);
    return;
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE deliveries SET state = 'dead', attempts = attempts + 1, last_status = ?2, last_error = ?3, dead_at = ?4, lease_until = NULL, next_at = NULL, updated_at = ?4 WHERE id = ?1").bind(row.id, r.status, (r.error ?? "").slice(0, 1024), now),
    env.DB.prepare("UPDATE apps SET webhook_state = 'failing', updated_at = ?2 WHERE id = ?1 AND webhook_state = 'active'").bind(row.app_id, now),
    ...(row.event_type === "inbound.received" ? [env.DB.prepare("UPDATE inbound SET outcome = 'webhook_dead', stage = 'done', reason = ?3, updated_at = ?2 WHERE id = ?1 AND outcome = 'webhook_queued'").bind(row.subject_id, now, `webhook not acknowledged: ${(r.error ?? "").slice(0, 200)}`)] : []),
  ]);
}

async function readCapped(res: Response, cap: number) {
  if (!res.body) return;
  const reader = res.body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    total += value.length;
    if (total > cap) { await reader.cancel().catch(() => {}); return; }
  }
}

/**
 * Replay (§3.7): a new row with the same event id, the app's current URL, a fresh deadline, `replay_of` = the row replayed; audited
 * in the same batch, guarded on the insert. Refused while the source (or an earlier replay of it) is still in flight.
 */
/** onlyIfLatest: refuse (as replay_in_flight) when a newer delivery of the event exists, whatever its state, checked in
 *  the same statement as the insert, so a bulk replay never resends an event someone else replayed meanwhile. */
export async function replayDelivery(env: Env, appId: string, deliveryId: string, actor: { sub: string; ip: string }, o: { onlyIfLatest?: boolean } = {}) {
  const src = await env.DB.prepare("SELECT * FROM deliveries WHERE id = ?1 AND app_id = ?2").bind(deliveryId, appId).first<DeliveryRow>();
  if (!src) throw new HttpError(404, "not_found", "No such delivery.");
  const app = await env.DB.prepare("SELECT webhook_url, webhook_state, archived_at FROM apps WHERE id = ?1").bind(appId).first<{ webhook_url: string | null; webhook_state: string; archived_at: string | null }>();
  if (!app || app.archived_at) throw new HttpError(409, "app_archived", "This app is archived.");
  if (!app.webhook_url || app.webhook_state === "off") throw new HttpError(409, "no_webhook", "This app has no webhook URL.");
  if (src.state !== "delivered" && src.state !== "dead") throw new HttpError(409, "delivery_in_flight", "This delivery is still being attempted. Replay it once it is delivered or dead.");
  const now = nowIso();
  const id = newId("dl");
  const r = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, recipient_id, payload_json, payload_r2_key, endpoint_url, state, attempts, deadline_at, replay_of, created_at, updated_at)
       SELECT ?1, app_id, event_id, event_type, subject_id, recipient_id, payload_json, payload_r2_key, ?3, 'pending', 0, ?4, ?2, ?5, ?5 FROM deliveries WHERE id = ?2 AND app_id = ?6 AND state IN ('delivered', 'dead')
         AND NOT EXISTS (SELECT 1 FROM deliveries p WHERE p.app_id = ?6 AND p.event_id = deliveries.event_id AND p.state IN ('pending', 'queued', 'retrying'))${o.onlyIfLatest ? `
         AND NOT EXISTS (SELECT 1 FROM deliveries n WHERE n.app_id = ?6 AND n.event_id = deliveries.event_id AND (n.created_at > deliveries.created_at OR (n.created_at = deliveries.created_at AND n.id > deliveries.id)))` : ""}`,
    ).bind(id, deliveryId, app.webhook_url, plusMs(now, DELIVERY_DEADLINE_MS), now, appId),
    env.DB.prepare("INSERT INTO audit (id, actor, action, target, detail_json, ip, created_at) SELECT ?1, ?2, 'delivery.replay', ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM deliveries WHERE id = ?3)")
      .bind(newId("au"), actor.sub, id, JSON.stringify({ replay_of: deliveryId, event_id: src.event_id, endpoint_url: app.webhook_url }), actor.ip, now),
  ]);
  if (r[0].meta.changes !== 1) throw new HttpError(409, "replay_in_flight", "A delivery of this event is already in flight.");
  await enqueueDeliveries(env, [id]);
  return (await env.DB.prepare("SELECT * FROM deliveries WHERE id = ?1").bind(id).first<DeliveryRow>())!;
}

/** Replay every event whose latest delivery is dead (oldest first, at most REPLAY_ALL_MAX per call): each goes through
 *  replayDelivery, so the same checks and audit apply. An event delivered or in flight since is skipped. */
export const REPLAY_ALL_MAX = 100;
/** Deliveries that are the latest of their event and dead, oldest first: what "Replay all dead" would replay. */
export async function deadEvents(env: Env, appId: string, limit: number): Promise<{ id: string }[]> {
  return (await env.DB.prepare(
    `SELECT d.id FROM deliveries d WHERE d.app_id = ?1 AND d.state = 'dead'
       AND NOT EXISTS (SELECT 1 FROM deliveries x WHERE x.app_id = ?1 AND x.event_id = d.event_id AND (x.created_at > d.created_at OR (x.created_at = d.created_at AND x.id > d.id)))
     ORDER BY d.created_at, d.id LIMIT ?2`,
  ).bind(appId, limit).all<{ id: string }>()).results;
}
export async function replayDead(env: Env, appId: string, actor: { sub: string; ip: string }): Promise<{ replayed: number; skipped: number; more: boolean; stopped?: string }> {
  if (!(await env.DB.prepare("SELECT 1 FROM apps WHERE id = ?1").bind(appId).first())) throw new HttpError(404, "not_found", "No such app.");
  const rows = await deadEvents(env, appId, REPLAY_ALL_MAX + 1);
  let replayed = 0, skipped = 0;
  for (const r of rows.slice(0, REPLAY_ALL_MAX)) {
    try { await replayDelivery(env, appId, r.id, actor, { onlyIfLatest: true }); replayed++; }
    catch (e) {
      if (e instanceof HttpError && e.statusCode === 409 && (e.name === "replay_in_flight" || e.name === "delivery_in_flight")) { skipped++; continue; }
      // Earlier replays are committed and queued: say how far it got rather than lose that in an error.
      if (replayed) return { replayed, skipped, more: true, stopped: e instanceof Error ? e.message : String(e) };
      throw e;
    }
  }
  return { replayed, skipped, more: rows.length > REPLAY_ALL_MAX };
}

export interface DeliveryView { id: string; at: string; event_type: string; event_id: string; state: string; attempts: number; last_status: number | null; last_error: string | null; next_retry_at: string | null; endpoint: string; replay_of: string | null; subject_id: string; recipient_id: string | null; delivered_at: string | null; dead_at: string | null }

export const deliveryView = (d: DeliveryRow): DeliveryView => ({
  id: d.id, at: d.created_at, event_type: d.event_type, event_id: d.event_id, state: d.state, attempts: d.attempts, last_status: d.last_status, last_error: d.last_error,
  next_retry_at: d.state === "retrying" ? d.next_at : null, endpoint: d.endpoint_url, replay_of: d.replay_of || null, subject_id: d.subject_id, recipient_id: d.recipient_id, delivered_at: d.delivered_at, dead_at: d.dead_at,
});

/** App detail › Webhook: deliveries filtered by state, keyset by (created_at, id). */
export async function listDeliveries(env: Env, appId: string, o: { state?: string[]; cursor?: string | null; limit?: number }) {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
  const where = ["app_id = ?1"];
  const binds: unknown[] = [appId];
  if (o.state?.length) { where.push(`state IN (${o.state.map((_, i) => `?${binds.length + i + 1}`).join(", ")})`); binds.push(...o.state); }
  if (o.cursor) {
    const [at, id] = decodeCursor(o.cursor);
    where.push(`(created_at < ?${binds.length + 1} OR (created_at = ?${binds.length + 1} AND id < ?${binds.length + 2}))`); binds.push(at, id);
  }
  const r = await env.DB.prepare(`SELECT * FROM deliveries WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`).bind(...binds).all<DeliveryRow>();
  const rows = r.results.slice(0, limit);
  const last = rows[rows.length - 1];
  return { deliveries: rows.map(deliveryView), next_cursor: r.results.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
}

export const encodeCursor = (at: string, id: string) => btoa(`${at}|${id}`).replace(/=+$/, "");
export function decodeCursor(c: string): [string, string] {
  try {
    const s = atob(c);
    const i = s.indexOf("|");
    if (i < 0) throw new Error();
    return [s.slice(0, i), s.slice(i + 1)];
  } catch { throw new HttpError(400, "invalid_parameter", "cursor is not valid."); }
}
