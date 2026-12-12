import type { Env } from "./env";
import { HttpError } from "./http";
import { decodeCursor, encodeCursor, deliveryView, type DeliveryRow } from "./webhooks";
import { RANK, RESPONSE_STATUS, type RecipientStatus } from "./send/apply";

/**
 * Send log and message detail (spec §5.2 for apps, 04 §3/§7 for the dashboard). Read-only; keyset paging on (at, id).
 * Three row kinds share one list: outbound attempts, inbound messages, pre-admission rejections.
 */
export interface LogFilter {
  direction?: "out" | "in" | "rejected" | null; app?: string[]; domain?: string[]; attempt?: string[]; recipient_outcome?: string[]; inbound_outcome?: string[];
  from?: string | null; to?: string | null;
  /** Internal (the Overview): leave out the drop-suppressed probes, whose refusals while Cloudflare applies the setting are expected. */
  no_probes?: boolean;
  /** `only` sandbox emails (sent with a test key; nothing else), or `hide` them. */
  sandbox?: "only" | "hide" | null;
  q_type?: "recipient" | "sender" | "courier_id" | "message_id" | "subject" | null; q?: string | null; cursor?: string | null; limit?: number;
}
export interface LogRow {
  id: string; kind: "email" | "inbound" | "rejection"; at: string; direction: "out" | "in" | "rejected"; app: string | null; app_id: string | null; domain_id: string | null;
  recipient: string | null; recipients: number; sender: string | null; subject: string | null; state: [string, string]; attempt_state: string | null; summary: string; scheduled_at?: string;
  /** sent with a test key, so never sent. */
  sandbox?: boolean;
  /** Inbound rows: the receiving domain's name (they have no app). */
  domain?: string | null;
  /** Email rows: recipients delivered, and those that failed for good (hard bounce, failed, rejected, suppressed),
   *  so the dashboard can say "partly delivered" only when every recipient has a final outcome. */
  delivered?: number; failed_final?: number;
}

const ATTEMPT_STATES = new Set(["accepted", "sent", "partial", "failed", "unknown", "rejected", "canceled"]);
const RECIPIENT_STATES = new Set([...Object.keys(RANK), "awaiting", "stale"]);
export const MAX_LIST = 20;
export const APP_NONE = "none";
const INBOUND_OUTCOMES = new Set(["forwarded", "stored", "webhook_queued", "webhook_delivered", "webhook_dead", "dropped", "rejected", "forward_failed", "loop_dropped", "unknown"]);
const SUBJECT_WINDOW_MS = 31 * 86400_000;

function checkSet(vals: string[] | undefined, allowed: Set<string>, name: string) {
  if ((vals?.length ?? 0) > MAX_LIST) throw new HttpError(400, "invalid_parameter", `${name} takes at most ${MAX_LIST} values.`);
  for (const v of vals ?? []) if (!allowed.has(v)) throw new HttpError(400, "invalid_parameter", `${name} has no value "${v.slice(0, 40)}".`);
}
function isoOrNull(v: string | null | undefined, name: string) {
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, "invalid_parameter", `${name} is not a date.`);
  return new Date(t).toISOString();
}

export async function queryLog(env: Env, f: LogFilter): Promise<{ rows: LogRow[]; next_cursor: string | null; as_of: string }> {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  checkSet(f.attempt, ATTEMPT_STATES, "attempt"); checkSet(f.recipient_outcome, RECIPIENT_STATES, "recipient_outcome"); checkSet(f.inbound_outcome, INBOUND_OUTCOMES, "inbound_outcome");
  if ((f.app?.length ?? 0) > MAX_LIST) throw new HttpError(400, "invalid_parameter", `app takes at most ${MAX_LIST} values.`);
  if ((f.domain?.length ?? 0) > MAX_LIST) throw new HttpError(400, "invalid_parameter", `domain takes at most ${MAX_LIST} values.`);
  if (f.sandbox && f.sandbox !== "only" && f.sandbox !== "hide") throw new HttpError(400, "invalid_parameter", "sandbox is only or hide.");
  // A filter that only one row kind can satisfy excludes the other kinds (04 §3): the API answers the same whatever the UI disables.
  const wantsEmail = !!(f.attempt?.length || f.recipient_outcome?.length);
  const wantsInbound = !!f.inbound_outcome?.length;
  const appNone = f.app?.includes(APP_NONE) ?? false;
  const appIds = (f.app ?? []).filter((a) => a !== APP_NONE);
  const includeEmail = !wantsInbound && !(appNone && !appIds.length);
  const includeInbound = !wantsEmail && !f.app?.length && f.sandbox !== "only";
  const includeRejections = f.sandbox !== "only" && !wantsInbound && !f.domain?.length && !f.recipient_outcome?.length && (!f.attempt?.length || f.attempt.includes("rejected"));
  const from = isoOrNull(f.from, "from");
  let to = isoOrNull(f.to, "to");
  const q = f.q?.trim() || null;
  const qType = f.q_type ?? (q ? guessType(q) : null);
  if (q && qType === "subject") {
    // 31-day window for prefix search (spec §9): pin the window to `to` or now.
    const end = to ? Date.parse(to) : Date.now();
    const floor = new Date(end - SUBJECT_WINDOW_MS).toISOString();
    if (!from || from < floor) throw new HttpError(400, "invalid_parameter", "Subject search covers at most 31 days; set from and to.");
  }
  const cursor = f.cursor ? decodeCursor(f.cursor) : null;
  const dir = f.direction ?? null;
  const parts: string[] = [];
  const binds: unknown[] = [];
  const p = (v: unknown) => { binds.push(v); return `?${binds.length}`; };
  const timeWhere = (col: string) => { const al = col.split(".")[0]; return [from ? `${col} >= ${p(from)}` : null, to ? `${col} <= ${p(to)}` : null, cursor ? `(${col} < ${p(cursor[0])} OR (${col} = ${p(cursor[0])} AND ${al}.id < ${p(cursor[1])}))` : null].filter(Boolean).join(" AND "); };
  const inList = (col: string, vals: string[]) => `${col} IN (${vals.map((v) => p(v)).join(", ")})`;

  if ((!dir || dir === "out") && includeEmail) {
    const w = ["1"];
    const t = timeWhere("a.created_at"); if (t) w.push(t);
    if (appIds.length) w.push(inList("a.app_id", appIds));
    if (f.domain?.length) w.push(inList("a.domain_id", f.domain));
    if (f.attempt?.length) {
      // A canceled scheduled send is stored as failed with canceled_at; it is its own state here, never a failure.
      const states = f.attempt.filter((s) => s !== "canceled");
      const any: string[] = [];
      if (states.length) any.push(`(${inList("a.state", states)} AND a.canceled_at IS NULL)`);
      if (f.attempt.includes("canceled")) any.push("a.canceled_at IS NOT NULL");
      w.push(any.length === 1 ? any[0] : `(${any.join(" OR ")})`);
    }
    if (f.no_probes) w.push("coalesce(a.request_ip, '') <> 'probe'");
    if (f.sandbox) w.push(f.sandbox === "only" ? "a.sandbox = 1" : "a.sandbox = 0");
    if (f.recipient_outcome?.length) {
      const statuses = f.recipient_outcome.filter((v) => v !== "awaiting" && v !== "stale");
      const preds = [statuses.length ? inList("r.status", statuses) : null, f.recipient_outcome.includes("awaiting") ? "r.terminal = 0" : null, f.recipient_outcome.includes("stale") ? "r.stale = 1" : null].filter(Boolean);
      w.push(`EXISTS (SELECT 1 FROM recipients r WHERE r.attempt_id = a.id AND (${preds.join(" OR ")}))`);
    }
    if (q) {
      if (qType === "recipient") w.push(`EXISTS (SELECT 1 FROM recipients r WHERE r.attempt_id = a.id AND r.address_norm = ${p(q.toLowerCase())})`);
      else if (qType === "sender") w.push(`lower(a.from_addr) = ${p(q.toLowerCase())}`);
      else if (qType === "courier_id") w.push(`a.id = ${p(q)}`);
      else if (qType === "message_id") w.push(`(a.cf_message_id = ${p(q)} OR a.rfc_message_id = ${p(q)})`);
      else w.push(`a.subject >= ${p(q)} AND a.subject < ${p(q + "￿")}`);
    }
    parts.push(`SELECT a.id, 'email' AS kind, a.created_at AS at, 'out' AS direction, p.name AS app, a.app_id, a.domain_id,
      (SELECT r.address FROM recipients r WHERE r.attempt_id = a.id AND r.field = 'to' ORDER BY r.rowid LIMIT 1) AS recipient, a.recipient_count AS recipients,
      a.from_addr AS sender, a.subject, a.state AS attempt_state, a.reason, a.cf_error_code,
      (SELECT group_concat(r.status || ':' || r.n, ',') FROM (SELECT status, count(*) AS n FROM recipients WHERE attempt_id = a.id GROUP BY status ORDER BY n DESC) r) AS mix,
      NULL AS outcome, NULL AS key_prefix,
      CASE WHEN a.canceled_at IS NOT NULL THEN 'canceled' WHEN a.scheduled_at IS NOT NULL AND a.state = 'accepted' AND a.dispatched_at IS NULL THEN a.scheduled_at END AS sched,
      a.sandbox
      FROM attempts a JOIN apps p ON p.id = a.app_id WHERE ${w.join(" AND ")}`);
  }
  if ((!dir || dir === "in") && includeInbound) {
    const w = ["1"];
    const t = timeWhere("i.created_at"); if (t) w.push(t);
    if (f.domain?.length) w.push(inList("i.domain_id", f.domain));
    if (f.inbound_outcome?.length) w.push(inList("COALESCE(i.outcome, 'unknown')", f.inbound_outcome));
    if (q) {
      if (qType === "recipient") w.push(`lower(i.envelope_to) = ${p(q.toLowerCase())}`);
      else if (qType === "sender") w.push(`lower(i.envelope_from) = ${p(q.toLowerCase())}`);
      else if (qType === "courier_id") w.push(`i.id = ${p(q)}`);
      else if (qType === "message_id") w.push(`i.rfc_message_id = ${p(q)}`);
      else w.push(`i.subject >= ${p(q)} AND i.subject < ${p(q + "￿")}`);
    }
    parts.push(`SELECT i.id, 'inbound' AS kind, i.created_at AS at, 'in' AS direction, NULL AS app, NULL AS app_id, i.domain_id, i.envelope_to AS recipient, 1 AS recipients,
      i.envelope_from AS sender, i.subject, NULL AS attempt_state, i.reason, NULL AS cf_error_code, NULL AS mix, COALESCE(i.outcome, CASE WHEN i.stage = 'done' THEN 'unknown' ELSE 'received' END) AS outcome, NULL AS key_prefix, NULL AS sched, 0 AS sandbox
      FROM inbound i WHERE ${w.join(" AND ")}`);
  }
  if ((!dir || dir === "rejected") && includeRejections && (!q || qType === "courier_id")) {
    // Rejections have no recipients, sender or subject: only their own id finds them when searching.
    const w = ["1"];
    const t = timeWhere("j.created_at"); if (t) w.push(t);
    if (appIds.length && appNone) w.push(`(${inList("j.app_id", appIds)} OR j.app_id IS NULL)`);
    else if (appIds.length) w.push(inList("j.app_id", appIds));
    else if (appNone) w.push("j.app_id IS NULL");
    if (q) w.push(`j.id = ${p(q)}`);
    parts.push(`SELECT j.id, 'rejection' AS kind, j.created_at AS at, 'rejected' AS direction, p.name AS app, j.app_id, NULL AS domain_id, NULL AS recipient, 0 AS recipients,
      NULL AS sender, NULL AS subject, 'rejected' AS attempt_state, j.reason, NULL AS cf_error_code, NULL AS mix, NULL AS outcome, j.key_prefix, NULL AS sched, 0 AS sandbox
      FROM rejections j LEFT JOIN apps p ON p.id = j.app_id WHERE ${w.join(" AND ")}`);
  }
  if (binds.length > 100) throw new HttpError(400, "invalid_parameter", "Too many filter values for one query.");
  if (!parts.length) return { rows: [], next_cursor: null, as_of: new Date().toISOString() };
  // Each part is ordered and limited on its own so the compound stays within SQLite's limits and reads its index.
  const sql = parts.map((s) => `SELECT * FROM (SELECT * FROM (${s}) ORDER BY at DESC, id DESC LIMIT ${limit + 1})`).join(" UNION ALL ") + ` ORDER BY at DESC, id DESC LIMIT ${limit + 1}`;
  const r = await env.DB.prepare(sql).bind(...binds).all<RawRow>();
  const rows = r.results.slice(0, limit).map(toRow);
  if (rows.some((x) => x.kind === "inbound")) {
    const names = new Map((await env.DB.prepare("SELECT id, name FROM domains").all<{ id: string; name: string }>()).results.map((d) => [d.id, d.name]));
    for (const x of rows) if (x.kind === "inbound") x.domain = (x.domain_id && names.get(x.domain_id)) || null;
  }
  const last = rows[rows.length - 1];
  return { rows, next_cursor: r.results.length > limit && last ? encodeCursor(last.at, last.id) : null, as_of: new Date().toISOString() };
}

interface RawRow { id: string; kind: LogRow["kind"]; at: string; direction: LogRow["direction"]; app: string | null; app_id: string | null; domain_id: string | null; recipient: string | null; recipients: number; sender: string | null; subject: string | null; attempt_state: string | null; reason: string | null; cf_error_code: string | null; mix: string | null; outcome: string | null; key_prefix: string | null; sched?: string | null; sandbox?: number | null }

function guessType(q: string): NonNullable<LogFilter["q_type"]> {
  if (/^(em|in|rj)_[0-9A-Z]{26}$/.test(q)) return "courier_id";
  if (q.includes("@") && !/\s/.test(q)) return "recipient";
  if (/^<.+>$/.test(q) || /^[0-9a-f-]{20,}$/i.test(q)) return "message_id";
  return "subject";
}

function toRow(r: RawRow): LogRow {
  const base = { id: r.id, kind: r.kind, at: r.at, direction: r.direction, app: r.app, app_id: r.app_id, domain_id: r.domain_id, recipient: r.recipient, recipients: r.recipients, sender: r.sender, subject: r.subject, attempt_state: r.attempt_state, ...(r.sandbox ? { sandbox: true } : {}) };
  if (r.kind === "inbound") return { ...base, state: ["inbound", r.outcome ?? "unknown"], summary: r.reason ?? r.outcome ?? "" };
  if (r.kind === "rejection") return { ...base, state: ["attempt", "rejected"], summary: r.reason ?? "" };
  // Scheduled sends: waiting for their time, or canceled before it.
  if (r.sched === "canceled") return { ...base, state: ["attempt", "canceled"], summary: "canceled before it was sent" };
  if (r.sched) return { ...base, state: ["attempt", "scheduled"], summary: `scheduled for ${r.sched.slice(0, 16).replace("T", " ")} UTC`, scheduled_at: r.sched };
  const mix = (r.mix ?? "").split(",").filter(Boolean).map((s) => { const i = s.lastIndexOf(":"); return [s.slice(0, i), Number(s.slice(i + 1))] as [string, number]; });
  const top = mix.reduce<[string, number] | null>((best, m) => (!best || (RANK[m[0] as RecipientStatus] ?? 0) > (RANK[best[0] as RecipientStatus] ?? 0) ? m : best), null);
  const state: [string, string] = r.attempt_state === "failed" || r.attempt_state === "rejected" || r.attempt_state === "unknown" || !top ? ["attempt", r.attempt_state ?? "accepted"] : ["recipient", top[0]];
  const summary = r.attempt_state === "failed" || r.attempt_state === "rejected" ? (r.cf_error_code ? `${r.reason ?? "refused"} (${r.cf_error_code})` : r.reason ?? "refused") : mix.map(([s, n]) => `${n} ${s.replace("_", " ")}`).join(" · ");
  const count = (ss: string[]) => mix.filter(([s]) => ss.includes(s)).reduce((n, [, c]) => n + c, 0);
  return { ...base, state, summary, delivered: count(["delivered"]), failed_final: count(["bounced_hard", "failed", "rejected", "suppressed"]) };
}

/* ---------- detail ---------- */

export interface AttemptRow { sandbox?: number; template_id?: string | null; template_version_id?: string | null; id: string; app_id: string; key_id: string | null; domain_id: string | null; idem_key: string | null; from_addr: string; from_name: string | null; reply_to: string | null; subject: string; recipient_count: number; charged: number; size_bytes: number | null; tags_json: string | null; headers_json: string | null; attachments_json: string | null; body_r2_key: string | null; body_expires_at: string | null; state: string; reason: string | null; cf_message_id: string | null; rfc_message_id: string | null; cf_error_code: string | null; cf_error_text: string | null; response_status: number | null; response_json: string | null; request_ip: string | null; finished_at: string | null; created_at: string; scheduled_at?: string | null; canceled_at?: string | null; dispatched_at?: string | null }
export interface RecipientRow { id: string; address: string; address_norm: string; field: "to" | "cc" | "bcc"; status: RecipientStatus; terminal: number; stale: number; rank: number; last_event_at: string | null; reason: string | null; provider: string | null; delivery_ms: number | null; next_check_at: string | null }
interface EventRow { id: string; type: string; terminal: number | null; payload_json: string | null; payload_truncated: number; event_at: string; received_at: string; recipient_id: string | null; recipient_norm: string | null }

export async function loadAttempt(env: Env, id: string, appId?: string) {
  const a = await env.DB.prepare(`SELECT * FROM attempts WHERE id = ?1${appId ? " AND app_id = ?2" : ""}`).bind(...(appId ? [id, appId] : [id])).first<AttemptRow>();
  if (!a) throw new HttpError(404, "not_found", "No such email.");
  const [recipients, events] = await Promise.all([
    env.DB.prepare("SELECT id, address, address_norm, field, status, terminal, stale, rank, last_event_at, reason, provider, delivery_ms, next_check_at FROM recipients WHERE attempt_id = ?1 ORDER BY rowid").bind(id).all<RecipientRow>(),
    env.DB.prepare("SELECT id, type, terminal, payload_json, payload_truncated, event_at, received_at, recipient_id, recipient_norm FROM events WHERE attempt_id = ?1 ORDER BY event_at, received_at").bind(id).all<EventRow>(),
  ]);
  return { attempt: a, recipients: recipients.results, events: events.results };
}

const LAST_EVENT: Record<RecipientStatus, string | null> = { accepted: null, sent: "sent", deferred: "delivery_delayed", delivered: "delivered", bounced_soft: "bounced", bounced_hard: "bounced", complained: "complained", failed: "failed", rejected: "failed", suppressed: "failed", unknown: "unknown" };

/** A scheduled email reads `scheduled` until it leaves, and `canceled` once canceled, as on Resend. */
export function scheduledEvent(a: Pick<AttemptRow, "state" | "scheduled_at" | "canceled_at" | "dispatched_at">): string | null {
  if (a.canceled_at) return "canceled";
  if (a.scheduled_at && a.state === "accepted" && !a.dispatched_at) return "scheduled";
  return null;
}

/** §5.2: highest rank across recipients, ties by the most recent last_event_at. */
export function lastEvent<T extends Pick<RecipientRow, "status" | "rank" | "last_event_at">>(recipients: T[]): string | null {
  let best: T | null = null;
  for (const r of recipients) {
    if (!best || r.rank > best.rank || (r.rank === best.rank && (r.last_event_at ?? "") > (best.last_event_at ?? ""))) best = r;
  }
  return best ? LAST_EVENT[best.status] : null;
}

/** Body from R2 when retained and still present. */
export async function loadBody(env: Env, a: AttemptRow): Promise<{ state: string; html: string | null; text: string | null; headers?: Record<string, string> | null; expires_at?: string | null; size_bytes?: number }> {
  // Expiry first: retention deletes the object and clears the key but keeps body_expires_at as the record.
  if (a.body_expires_at && a.body_expires_at <= new Date().toISOString()) return { state: "expired", html: null, text: null, expires_at: a.body_expires_at };
  if (!a.body_r2_key) return { state: "not_retained", html: null, text: null };
  let o: R2ObjectBody | null;
  try { o = await env.R2.get(a.body_r2_key); } catch { return { state: "unavailable", html: null, text: null, expires_at: a.body_expires_at }; }
  if (!o) return { state: "missing", html: null, text: null, expires_at: a.body_expires_at };
  try {
    const j = (await o.json()) as { html?: string | null; text?: string | null; headers?: Record<string, string> | null };
    return { state: "retained", html: j.html ?? null, text: j.text ?? null, headers: j.headers ?? null, expires_at: a.body_expires_at, size_bytes: o.size };
  } catch { return { state: "missing", html: null, text: null, expires_at: a.body_expires_at }; }
}

/** The public shape (§5.2): Resend's fields plus `courier`. Bodies only when the app retains them. */
export async function publicEmail(env: Env, id: string, appId: string) {
  const { attempt: a, recipients } = await loadAttempt(env, id, appId);
  const body = a.body_r2_key ? await loadBody(env, a) : { html: null, text: null };
  const field = (f: string) => recipients.filter((r) => r.field === f).map((r) => r.address);
  return {
    object: "email", id: a.id, from: a.from_name ? `${a.from_name} <${a.from_addr}>` : a.from_addr, to: field("to"), cc: field("cc"), bcc: field("bcc"), reply_to: a.reply_to ? [a.reply_to] : null,
    subject: a.subject, html: body.html, text: body.text, created_at: a.created_at, last_event: scheduledEvent(a) ?? lastEvent(recipients), scheduled_at: a.scheduled_at ?? null, ...(a.sandbox ? { sandbox: true } : {}),
    courier: { status: a.state, cf_message_id: a.cf_message_id, rfc_message_id: a.rfc_message_id, reason: a.reason, recipients: recipients.map((r) => ({ address: r.address, field: r.field, status: r.status, terminal: !!r.terminal, stale: !!r.stale, reason: r.reason, last_event_at: r.last_event_at })) },
  };
}

/** Dashboard detail (04 §7 / 07 contract). The owner sees everything, including the evidence trail. */
const parse = <T,>(s: string | null, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };

export async function dashboardEmail(env: Env, id: string) {
  const { attempt: a, recipients, events } = await loadAttempt(env, id);
  const [app, key, deliveryRows, tpl] = await Promise.all([
    env.DB.prepare("SELECT id, name, body_retention FROM apps WHERE id = ?1").bind(a.app_id).first<{ id: string; name: string; body_retention: number }>(),
    a.key_id ? env.DB.prepare("SELECT prefix FROM keys WHERE id = ?1").bind(a.key_id).first<{ prefix: string }>() : Promise.resolve(null),
    env.DB.prepare("SELECT * FROM deliveries WHERE subject_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 200").bind(a.id).all<DeliveryRow>(),
    // the template and version it was rendered from (a deleted template is still named).
    a.template_id ? env.DB.prepare("SELECT t.id, t.name, t.deleted_at, v.number FROM templates t LEFT JOIN template_versions v ON v.id = ?2 WHERE t.id = ?1").bind(a.template_id, a.template_version_id).first<{ id: string; name: string; deleted_at: string | null; number: number | null }>() : Promise.resolve(null),
  ]);
  const deliveries = deliveryRows.results.map(deliveryView);
  // The response, as stored: which recipients Cloudflare named, and how (§3.5 RESPONSE_STATUS).
  const response = a.response_status && a.response_status < 300 ? parse<Record<string, unknown>>(a.response_json, {}) : null;
  const named = new Map<string, string>();
  if (response) for (const [k, st] of Object.entries(RESPONSE_STATUS)) for (const addr of Array.isArray(response[k]) ? (response[k] as unknown[]) : []) if (typeof addr === "string") named.set(addr.toLowerCase(), st.status);
  const tags = parse<{ name: string; value: string }[]>(a.tags_json, []);
  const evidence = new Map<string, unknown[]>();
  for (const e of events) {
    const k = e.recipient_id ?? e.recipient_norm ?? "";
    const pj = parse<Record<string, unknown>>(e.payload_json, {});
    if (e.type.startsWith("reconciliation.")) {
      (evidence.get(k) ?? evidence.set(k, []).get(k)!).push({ source: "Reconciliation", event_at: e.event_at, received_at: e.received_at, type: e.type, status: pj.status ?? null, terminal: e.terminal === null ? null : !!e.terminal, reason: pj.reason ?? null, detail: null, provider: null, truncated: false });
      continue;
    }
    const d = (pj.delivery as Record<string, unknown> | undefined) ?? {};
    const reason = (pj.bounce as { reason?: string } | undefined)?.reason ?? (pj.rejection as { detail?: string } | undefined)?.detail ?? (pj.failure as { reason?: string } | undefined)?.reason ?? (d.smtpResponse as string | undefined) ?? null;
    (evidence.get(k) ?? evidence.set(k, []).get(k)!).push({ source: "Event", event_at: e.event_at, received_at: e.received_at, type: e.type, status: d.status ?? null, terminal: e.terminal === null ? null : !!e.terminal, reason, detail: d.smtpResponse ?? null, provider: d.provider ?? null, truncated: !!e.payload_truncated });
  }
  const body = await loadBody(env, a);
  if (body.state === "not_retained" && app && !app.body_retention) body.state = "not_retained";
  return {
    email: { id: a.id, app: app ? { id: app.id, name: app.name, body_retention: !!app.body_retention } : { id: a.app_id, name: null, body_retention: false }, subject: a.subject, created_at: a.created_at, from: a.from_name ? `${a.from_name} <${a.from_addr}>` : a.from_addr, reply_to: a.reply_to,
      tags: Object.fromEntries(tags.map((t) => [t.name, t.value])), attachments: parse<{ filename: string; size?: number }[]>(a.attachments_json, []).map((x) => ({ name: x.filename, size: x.size ?? null })),
      size_bytes: a.size_bytes, request_ip: a.request_ip, key_prefix: key?.prefix ?? null, idempotency_key: a.idem_key, cf_message_id: a.cf_message_id, rfc_message_id: a.rfc_message_id, headers: parse<Record<string, string>>(a.headers_json, {}),
      template: tpl ? { id: tpl.id, name: tpl.name, version: tpl.number, deleted: !!tpl.deleted_at } : null },
    attempt: { state: a.state, sandbox: !!a.sandbox, scheduled: scheduledEvent(a), scheduled_at: a.scheduled_at ?? null, canceled_at: a.canceled_at ?? null, created_at: a.created_at, finished_at: a.finished_at, cf_status: a.response_status, cf_error_code: a.cf_error_code, cf_error_text: a.cf_error_text, reason: a.reason, charged: a.charged },
    recipients: recipients.map((r) => ({
      id: r.id, address: r.address, field: r.field, status: r.status, reason: r.reason, last_event_at: r.last_event_at, terminal: !!r.terminal, stale: !!r.stale, next_check_at: r.terminal ? null : r.next_check_at, provider: r.provider, delivery_ms: r.delivery_ms,
      // 04 §7: "submitted" means Cloudflare's response named the recipient as queued or delivered; everything else is not a submission.
      submitted: named.get(r.address_norm) === "sent" || named.get(r.address_norm) === "delivered",
      evidence: [
        ...(a.finished_at && (r.status !== "suppressed" || named.has(r.address_norm)) ? [response
          ? { source: "Response", event_at: a.finished_at, status: named.get(r.address_norm) ?? "not named", type: "send.response", detail: `HTTP ${a.response_status}`, terminal: named.get(r.address_norm) === "delivered" || named.get(r.address_norm) === "bounced_hard" || named.get(r.address_norm) === "suppressed" }
          : { source: "Response", event_at: a.finished_at, status: a.state === "failed" ? "refused" : "no answer", type: "send.response", detail: a.state === "failed" ? `HTTP ${a.response_status ?? "?"}${a.cf_error_code ? ` ${a.cf_error_code}` : ""}` : a.reason, reason: a.state === "failed" ? a.cf_error_text : a.reason, terminal: a.state === "failed" }] : []),
        ...(evidence.get(r.id) ?? evidence.get(r.address_norm) ?? []),
      ],
    })),
    body,
    deliveries,
  };
}

export async function rejectionDetail(env: Env, id: string) {
  const j = await env.DB.prepare("SELECT j.*, p.name AS app FROM rejections j LEFT JOIN apps p ON p.id = j.app_id WHERE j.id = ?1").bind(id).first<{ id: string; app_id: string | null; app: string | null; key_prefix: string | null; reason: string; detail: string | null; request_ip: string | null; created_at: string }>();
  if (!j) throw new HttpError(404, "not_found", "No such rejection.");
  return { rejection: { id: j.id, at: j.created_at, reason: j.reason, summary: j.reason, detail: j.detail, app: j.app ? { id: j.app_id, name: j.app } : null, key_prefix: j.key_prefix, ip: j.request_ip } };
}
