import type { Env } from "../env";
import { HttpError } from "../http";
import { attemptId, newId, nowIso, plusMs } from "../ids";
import type { Authed } from "../keys";
import { recordRejection } from "../rejections";
import { suppressedAmong } from "../suppress";
import { cfCall, CfError, CfTransportError, PLAN_RESTRICTED, PLAN_RESTRICTED_TEXT, type FetchLike, type SendResult } from "../cf";
import { expandTemplate } from "../templates";
import { canonical } from "./request";
import { sha256Hex } from "../crypto";
import { parseSendRequest, scheduledAt, MAX_MESSAGE_BYTES, type Addr, type SendRequest, type Attachment } from "./request";
import { resolveAttachments } from "./attachments";
import { enqueueDue } from "./queued";
import { apply, RESPONSE_STATUS, evidenceFromEvent, type RecipientState, type RecipientStatus } from "./apply";
import { enqueueDeliveries, notifyRecipient } from "../webhooks";
import { applyAttachedEvents } from "../events";

/**
 * `POST /api/emails` (spec §3.4 admission protocol, §3.5, §4, §5.1, amendments A12–A14). One function, three batches:
 *   A: claim idempotency, charge budget and burst, write the attempt (guarded by the admission gates re-checked in SQL) and its recipients;
 *   B: refund what A charged and mark rejected (admission lost or refused);
 *   C: store the Cloudflare response, apply it to recipients, finish the idempotency row, attach orphan events.
 */
export const IDEM_HEADER_TTL_MS = 24 * 60 * 60_000;
export const IDEM_FINGERPRINT_TTL_MS = 60_000;
export const STOP_SENDS_BYTES = 9 * 1024 ** 3;
export const STOP_BODIES_BYTES = 8 * 1024 ** 3;
export const STUCK_CLAIM_MS = 2 * 60_000;
/** Tunable in tests only (`timing.sendTimeoutMs`); production value is the spec's 15 s (§9). */
export const timing = { sendTimeoutMs: 15_000 };

export interface SendDeps { fetchImpl?: FetchLike; ownHost?: string }
export interface SendOutcome { status: number; body: Record<string, unknown>; headers?: Record<string, string> }

export interface Settings { kill_switch: number; db_size_bytes_last: number | null; retention_bodies_days: number }
interface DomainRow { id: string; name: string; sending_state: string; sendable: number }
type Field = "to" | "cc" | "bcc";
export interface Recipient { a: Addr; field: Field }

const SENDABLE = "d.removed_at IS NULL AND d.sending_state = 'verified' AND d.drop_suppressed = 1 AND d.drop_suppressed_confirmed_at IS NOT NULL";

export type Reject = (status: number, name: string, message: string, detail?: string, headers?: Record<string, string>) => Promise<HttpError>;
/** Records a pre-admission refusal (the Log's Rejected rows) and returns the error to throw. */
export function rejecter(env: Env, authed: Authed, ip: string): Reject {
  return async (status, name, message, detail, headers) => {
    await recordRejection(env, { app_id: authed.app.id, key_prefix: authed.key.prefix, reason: name, detail: detail ?? message, ip });
    return new HttpError(status, name, message, headers);
  };
}

/** The idempotency row an email claims: from the header (24 h), or from its fingerprint (60 s, an accidental double POST). */
export interface IdemPlan { key: string; ttl: number; header: string | null }

/** Everything admission needs, decided before anything is charged or written (so a batch can check every email first). */
export interface Prepared {
  parsed: SendRequest; idem: IdemPlan; settings: Settings | null; domain: DomainRow;
  unique: Recipient[]; suppressed: Set<string>; charged: Recipient[]; n: number; attachments: Attachment[]; sizeBytes: number;
}

/** A send refused by Cloudflare after admission: the attempt exists (state failed), so a batch can still return its id. */
export class AdmittedError extends HttpError { attemptId!: string }
const withAttempt = (e: HttpError, id: string) => Object.assign(new AdmittedError(e.statusCode, e.name, e.message, e.headers), { attemptId: id });

export async function sendEmail(env: Env, authed: Authed, req: Request, ip: string, deps: SendDeps = {}): Promise<SendOutcome> {
  const reject = rejecter(env, authed, ip);

  // Idempotency header first: a malformed one is a contract error whatever the body says.
  const idemHeader = req.headers.get("Idempotency-Key");
  if (idemHeader !== null && (idemHeader.length < 1 || idemHeader.length > 256)) throw await reject(400, "invalid_idempotency_key", "Idempotency-Key must be 1 to 256 characters.");

  let body: Record<string, unknown>;
  try {
    const v: unknown = await req.json();
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    body = v as Record<string, unknown>;
  } catch {
    throw await reject(400, "invalid_parameter", "The request body must be a JSON object.");
  }

  const p = await prepareSend(env, authed, body, (parsed) => idemHeader !== null
    ? { key: `k:${idemHeader}`, ttl: IDEM_HEADER_TTL_MS, header: idemHeader }
    : { key: `fp:${parsed.fingerprint}`, ttl: IDEM_FINGERPRINT_TTL_MS, header: null }, reject, deps);
  if ("replay" in p) return p.replay;
  if (p.ready.parsed.scheduled_at) return admitScheduled(env, authed, p.ready, ip, reject);
  return admitAndSend(env, authed, p.ready, ip, reject, deps);
}

/**
 * A scheduled send: admitted now (checked, charged against today's budget, written), sent from the queue when due.
 * Charging at admission means an app over its budget hears so now, with a 429, rather than finding a failed email later;
 * the gates (kill switch, pause, domain) are checked again when it leaves. Cancel refunds it.
 */
async function admitScheduled(env: Env, authed: Authed, p: Prepared, ip: string, reject: Reject): Promise<SendOutcome> {
  const a = await admit(env, authed, p, ip, reject, { queued: true });
  if ("replay" in a) return a.replay;
  await enqueueDue(env, [{ id: a.admission.id, due: p.parsed.scheduled_at }]);
  return { status: 200, body: { id: a.admission.id } };
}

/**
 * Parse and check one email: idempotency replay, admission gates, recipient restriction, suppressions, attachments, size.
 * Throws the refusal (recorded as a rejection); charges nothing and writes no attempt.
 */
/** Lookups a batch shares across its emails (the settings row, each sender domain), so 100 emails do not read them 100 times. */
export interface PrepareCache { settings?: Promise<Settings | null>; domains: Map<string, Promise<DomainRow | null>> }

export async function prepareSend(env: Env, authed: Authed, body: Record<string, unknown>, idemFor: (parsed: SendRequest) => IdemPlan, reject: Reject, deps: SendDeps = {}, opts: { noAttachments?: boolean; cache?: PrepareCache } = {}): Promise<{ replay: SendOutcome } | { ready: Prepared }> {
  const { app } = authed;
  // A templated send answers a retry before the template is read: deleting or republishing it since must not turn
  // a replay into a 422. The fingerprint is the request's own, as below.
  if (body.template !== undefined && body.template !== null) {
    const fingerprint = await sha256Hex(canonical(body));
    const plan0 = idemFor({ fingerprint } as SendRequest);
    const idem0 = isSandbox(authed) ? { ...plan0, key: `test:${plan0.key}` } : plan0;
    const first = await readIdem(env, app.id, idem0.key, nowIso());
    if (first) return { replay: await replayOrConflict(env, first, fingerprint) };
  }
  let parsed: SendRequest;
  try {
    // A template is rendered first; the fingerprint stays the request's own, so a retry after a republish still replays.
    if (body.template !== undefined && body.template !== null) {
      const x = await expandTemplate(env, body);
      parsed = await parseSendRequest(x.body, body);
      parsed.template = x.ref;
    } else parsed = await parseSendRequest(body);
  } catch (e) {
    if (e instanceof HttpError) throw await reject(e.statusCode, e.name, e.message);
    throw e;
  }
  if (opts.noAttachments && parsed.attachments.length) throw await reject(422, "validation_error", "attachments are not supported in a batch (as on Resend); send that email on its own.");

  // Idempotency pre-read comes first: a replay is a read and ignores later pauses, grant removals or the kill switch (rule 7).
  const now = nowIso();
  // Sandbox and live sends never answer for each other: the same body or Idempotency-Key from a test key and a
  // live key are two requests, so a live email is never "replayed" from a sandbox one that was not sent.
  const plan = idemFor(parsed);
  const idem = isSandbox(authed) ? { ...plan, key: `test:${plan.key}` } : plan;
  const existing = await readIdem(env, app.id, idem.key, now);
  if (existing) return { replay: await replayOrConflict(env, existing, parsed.fingerprint) };
  if (parsed.scheduled_at) {
    try { parsed.scheduled_at = scheduledAt(parsed.scheduled_at); } catch (e) {
      if (e instanceof HttpError) throw await reject(e.statusCode, e.name, e.message);
      throw e;
    }
  }

  // Admission gates (rules 1, 2, 4, 15; §5). Checked here for the error, re-checked in SQL by Batch A against a later change.
  const c = opts.cache;
  const readSettings = () => env.DB.prepare("SELECT kill_switch, db_size_bytes_last, retention_bodies_days FROM settings WHERE id = 1").first<Settings>();
  const settings = await (c ? (c.settings ??= readSettings()) : readSettings());
  const load = (name: string) => {
    if (!c) return loadDomain(env, app, name);
    let d = c.domains.get(name);
    if (!d) c.domains.set(name, (d = loadDomain(env, app, name)));
    return d;
  };
  const gate = await gateError(env, app, parsed.from.domain, settings, load);
  if (gate) throw await reject(gate.statusCode, gate.name, gate.message, gate.detail);
  const domain = gate === null ? await load(parsed.from.domain) : null;
  if (!domain) throw await reject(403, "forbidden_sender", `This app may not send from ${parsed.from.domain}.`, parsed.from.domain);

  // Recipient restriction (rule 4), then case-insensitive dedup across fields (first occurrence keeps its field).
  const allow: string[] | null = app.recipient_allow_json ? (JSON.parse(app.recipient_allow_json) as string[]) : null;
  const seen = new Map<string, Recipient>();
  for (const [field, list] of [["to", parsed.to], ["cc", parsed.cc], ["bcc", parsed.bcc]] as const) {
    for (const a of list) {
      if (allow && !allowed(allow, a.norm)) throw await reject(403, "recipient_not_allowed", `${a.address} is outside this app's allowed recipients.`, a.norm);
      if (!seen.has(a.norm)) seen.set(a.norm, { a, field });
    }
  }
  const unique = [...seen.values()];

  // Suppression pre-check (rule 5): suppressed addresses are kept as rows (status suppressed) and not charged.
  const suppressed = await suppressedAmong(env, unique.map((u) => u.a.norm), domain.name);
  const charged = unique.filter((u) => !suppressed.has(u.a.norm));
  if (!charged.length) throw await reject(422, "all_recipients_suppressed", "Every recipient is on the suppression list. Nothing was sent.");
  const n = charged.length;

  // Attachments by URL are fetched before admission, so a failed fetch costs nothing; the cap counts their base64 size.
  let attachments: Attachment[];
  try {
    const inlineBytes = parsed.attachments.reduce((s, a) => s + a.size, 0);
    attachments = await resolveAttachments(parsed.attachments, deps.ownHost, Math.floor((MAX_MESSAGE_BYTES - parsed.approx_bytes) * 3 / 4) + inlineBytes, deps.fetchImpl);
  } catch (e) {
    if (e instanceof HttpError) throw await reject(e.statusCode, e.name, e.message);
    throw e;
  }
  const sizeBytes = parsed.approx_bytes + attachments.reduce((s, a) => s + (a.path ? Math.ceil(a.size * 4 / 3) + 256 : 0), 0);
  if (sizeBytes > MAX_MESSAGE_BYTES) throw await reject(422, "validation_error", `message exceeds ${MAX_MESSAGE_BYTES} bytes including attachments.`);
  return { ready: { parsed, idem, settings, domain, unique, suppressed, charged, n, attachments, sizeBytes } };
}

/** Admit a prepared email (Batch A), call Cloudflare, and record the outcome (Batch B or C). */
export async function admitAndSend(env: Env, authed: Authed, p: Prepared, ip: string, reject: Reject, deps: SendDeps = {}): Promise<SendOutcome> {
  const a = await admit(env, authed, p, ip, reject);
  if ("replay" in a) return a.replay;
  const { parsed, unique, suppressed, charged, n, attachments } = p;
  return deliver(env, authed.app, p.settings, { id: a.admission.id, admitted: a.admission.admitted, parsed, attachments, unique, suppressed, charged, n, recipientIds: a.admission.recipientIds, idemKey: p.idem.key, sandbox: isSandbox(authed) }, deps);
}

/** What Batch A decided: the attempt id, when, and the recipient rows it wrote. */
export interface Admission { id: string; admitted: string; minute: string; recipientIds: Map<string, string> }

/**
 * The job a queued attempt waits with (send_jobs.payload_json): everything `deliver` needs that the attempt row does not hold.
 * Attachments (scheduled sends only) wait in R2 under `jobAttachmentsKey`, not in the row: `parsed.attachments` is emptied.
 */
interface Job { parsed: SendRequest; unique: Recipient[]; suppressed: string[]; n: number; idemKey: string; recipientIds: [string, string][]; attachments?: boolean }
export const jobAttachmentsKey = (attemptId: string) => `send-jobs/${attemptId}/attachments.json`;

/**
 * Batch A. `queued`: the attempt is marked for the queue, its job row is written with it, and the idempotency row is finished
 * at once with `{ id }` (a retry while it waits replays the id instead of a 409 "in flight").
 */
export const HELD = "held";
/** A held attempt its own request is undoing (so a concurrent release cannot take it). Both sort after any ISO time. */
export const HELD_UNDO = "held-undo";
export const JOB_MAX_BYTES = 1_900_000; // under D1's 2 MB value limit
/** An upper bound of the stored job's size: every recipient is counted again for `suppressed` and `recipientIds`. */
export const jobBytes = (parsed: SendRequest, unique: Recipient[]) => new TextEncoder().encode(JSON.stringify({ parsed, unique, again: unique.map((u) => [u.a.norm, u.a.norm, "rc_00000000000000000000000000"]) })).length;

/** A sandbox send: made with a test key. Checked and recorded like any other; never sent, never charged to the budget. */
export const isSandbox = (authed: Authed) => !authed.app.is_system && authed.key?.mode === "test";
/** The message id a sandbox send is given: never a real one, so nothing can match it. */
export const sandboxMessageId = (id: string) => `<${id.toLowerCase()}@sandbox.ownsend.invalid>`;

export async function admit(env: Env, authed: Authed, p: Prepared, ip: string, reject: Reject, opts: { queued?: boolean; held?: boolean } = {}): Promise<{ replay: SendOutcome } | { admission: Admission }> {
  const { app, key } = authed;
  const sandbox = isSandbox(authed);
  const { parsed, domain, unique, suppressed, n, attachments, sizeBytes } = p;
  const idemKey = p.idem.key, idemTtl = p.idem.ttl, idemHeader = p.idem.header;
  const queued = !!opts.queued;

  // Batch A decides the idempotency race the pre-read could not see, charges, and writes the attempt behind the SQL gates.
  const admitted = nowIso();
  const id = attemptId();
  const day = admitted.slice(0, 10);
  const minute = admitted.slice(0, 16);
  const stmts: D1PreparedStatement[] = [];
  const idx: Record<string, number> = {};
  const push = (name: string, s: D1PreparedStatement) => { idx[name] = stmts.length; stmts.push(s); };

  push("idem", env.DB.prepare(
    `INSERT INTO idem (app_id, key, fingerprint, attempt_id, state, response_status, response_json, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?7, ?8, ?9, ?5, ?6)
       ON CONFLICT (app_id, key) DO UPDATE SET fingerprint = excluded.fingerprint, attempt_id = excluded.attempt_id, state = excluded.state,
         response_status = excluded.response_status, response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at
       WHERE idem.expires_at <= excluded.created_at
       RETURNING key`,
  ).bind(app.id, idemKey, parsed.fingerprint, id, plusMs(admitted, idemTtl), admitted, queued ? "done" : "claimed", queued ? 200 : null, queued ? JSON.stringify({ id }) : null));
  // What this send takes from the daily budget: nothing for a sandbox send (the burst limit still applies).
  const charge = sandbox ? 0 : n;
  if (app.daily_budget_recipients !== null && !sandbox) {
    push("budget_row", env.DB.prepare("INSERT OR IGNORE INTO budgets (app_id, day, limit_recipients, used) VALUES (?1, ?2, ?3, 0)").bind(app.id, day, app.daily_budget_recipients));
    push("budget", env.DB.prepare("UPDATE budgets SET used = used + ?3 WHERE app_id = ?1 AND day = ?2 AND used + ?3 <= limit_recipients RETURNING used").bind(app.id, day, n));
  }
  if (app.burst_per_minute !== null) {
    push("burst_row", env.DB.prepare("INSERT OR IGNORE INTO bursts (app_id, minute, used) VALUES (?1, ?2, 0)").bind(app.id, minute));
    push("burst", env.DB.prepare("UPDATE bursts SET used = used + 1 WHERE app_id = ?1 AND minute = ?2 AND used < ?3 RETURNING used").bind(app.id, minute, app.burst_per_minute));
  }
  const attachmentsMeta = attachments.map((a) => ({ filename: a.filename, size: a.size, content_type: a.content_type, content_id: a.content_id, source: a.path ? "url" : "inline" }));
  // The attempt is written only if the gates still hold (app active and live, key live unless system app, which has none, kill switch off unless system, domain granted and sendable).
  push("attempt", env.DB.prepare(
    `INSERT INTO attempts (id, app_id, key_id, domain_id, idem_key, fingerprint, from_addr, from_name, reply_to, subject, recipient_count, charged, budget_day,
       size_bytes, tags_json, headers_json, attachments_json, state, request_ip, created_at, updated_at, queued_at, scheduled_at, sandbox, template_id, template_version_id)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 'accepted', ?18, ?19, ?19, ?21, ?22, ?23, ?24, ?25
     WHERE EXISTS (SELECT 1 FROM apps a WHERE a.id = ?2 AND a.state = 'active' AND a.archived_at IS NULL)
       AND (?20 = 1 OR EXISTS (SELECT 1 FROM keys k WHERE k.id = ?3 AND k.app_id = ?2 AND (k.state = 'active' OR (k.state = 'grace' AND k.grace_until > ?19))))
       AND (?20 = 1 OR (SELECT kill_switch FROM settings WHERE id = 1) = 0)
       AND EXISTS (SELECT 1 FROM domains d WHERE d.id = ?4 AND ${SENDABLE} AND (?20 = 1 OR EXISTS (SELECT 1 FROM grants g WHERE g.app_id = ?2 AND g.domain_id = d.id)))`,
  ).bind(id, app.id, app.is_system ? null : key.id, domain.id, idemHeader, parsed.fingerprint, parsed.from.address, parsed.from.name, parsed.reply_to ? fmt(parsed.reply_to) : null, parsed.subject,
    unique.length, charge, app.daily_budget_recipients !== null && !sandbox ? day : null, sizeBytes, parsed.tags.length ? JSON.stringify(parsed.tags) : null,
    Object.keys(parsed.headers).length ? JSON.stringify(parsed.headers) : null, attachmentsMeta.length ? JSON.stringify(attachmentsMeta) : null, ip, admitted, app.is_system ? 1 : 0,
    // A queued attempt's queued_at is when it is due: now, or its scheduled time (held: its batch is not all in yet).
    queued ? (opts.held ? HELD : parsed.scheduled_at ?? admitted) : null, parsed.scheduled_at, sandbox ? 1 : 0, parsed.template?.template_id ?? null, parsed.template?.version_id ?? null));
  const recipientIds = new Map<string, string>();
  const recheck = plusMs(admitted, 2 * 60 * 60_000);
  // Multi-row VALUES (9 bound parameters per row, 10 rows = 90 ≤ 100; VALUES has no compound-select limit), written only with the attempt.
  for (let i = 0; i < unique.length; i += 10) {
    const chunk = unique.slice(i, i + 10);
    const rows: string[] = [];
    const binds: unknown[] = [];
    for (const u of chunk) {
      const rid = newId("rc");
      recipientIds.set(u.a.norm, rid);
      const sup = suppressed.has(u.a.norm);
      const b = binds.length;
      rows.push(`(?${b + 1}, ?${b + 2}, ?${b + 3}, ?${b + 4}, ?${b + 5}, ?${b + 6}, ?${b + 7}, ?${b + 8}, ?${b + 9}, ${sup ? "NULL" : `'${recheck}'`}, '${admitted}', '${admitted}')`);
      binds.push(rid, id, u.a.address, u.a.norm, u.field, sup ? "suppressed" : "accepted", sup ? 1 : 0, sup ? 6 : 0, sup ? "on the suppression list before sending" : null);
    }
    push(`rc${i}`, env.DB.prepare(
      `INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, rank, reason, next_check_at, created_at, updated_at)
       SELECT * FROM (VALUES ${rows.join(", ")}) WHERE EXISTS (SELECT 1 FROM attempts WHERE id = '${id}')`,
    ).bind(...binds));
  }

  if (suppressed.size) {
    // The suppression list's "last hit" (spec §3.8, coalesced): stamped only when the attempt row was written.
    const hits = [...suppressed];
    const marks = hits.map((_, i) => `?${i + 4}`).join(", ");
    push("hits", env.DB.prepare(`UPDATE suppressions SET last_hit_attempt_id = ?1 WHERE scope IN ('account', ?2) AND (expires_at IS NULL OR expires_at > ?3) AND misses < 2 AND address_norm IN (${marks}) AND EXISTS (SELECT 1 FROM attempts WHERE id = ?1)`).bind(id, domain.name, admitted, ...hits));
  }

  let stashed = false;
  if (queued) {
    const job = JSON.stringify({ parsed: { ...parsed, attachments: [] }, unique, suppressed: [...suppressed], n, idemKey, recipientIds: [...recipientIds], ...(attachments.length ? { attachments: true } : {}) } satisfies Job);
    if (new TextEncoder().encode(job).length > JOB_MAX_BYTES) throw await reject(422, "validation_error", "This email is too large to queue; send it on its own.");
    push("job", env.DB.prepare("INSERT INTO send_jobs (attempt_id, payload_json, created_at) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM attempts WHERE id = ?1)").bind(id, job, admitted));
    // The attachments (resolved: URLs already fetched) wait in R2, written before the attempt so a due job always finds them;
    // removed again below when the attempt is not admitted.
    if (attachments.length) { await env.R2.put(jobAttachmentsKey(id), JSON.stringify(attachments)); stashed = true; }
  }
  try {
    const out = await commitAdmission();
    if ("replay" in out && stashed) await env.R2.delete(jobAttachmentsKey(id)).catch(() => {});
    return out;
  } catch (e) {
    if (stashed) await env.R2.delete(jobAttachmentsKey(id)).catch(() => {});
    throw e;
  }

  async function commitAdmission(): Promise<{ replay: SendOutcome } | { admission: Admission }> {
  const results = await env.DB.batch(stmts);
  const won = results[idx.idem].results.length === 1;
  const budgetOk = idx.budget === undefined || results[idx.budget].results.length === 1;
  const burstOk = idx.burst === undefined || results[idx.burst].results.length === 1;
  const written = results[idx.attempt].meta.changes === 1;

  if (!won) {
    // The budget and burst were charged by this batch (when they were) and must be undone; bursts are refunded here only (A14).
    await batchB(env, app.id, id, budgetOk ? charge : 0, "idempotency_lost", { burstMinute: burstOk ? minute : null, ...(written ? {} : { day }) });
    const row = await readIdem(env, app.id, idemKey, nowIso());
    if (!row) throw new HttpError(409, "concurrent_idempotent_requests", "Another request with this Idempotency-Key ran at the same time and has finished. Retry to get its result.");
    return { replay: await replayOrConflict(env, row, parsed.fingerprint) };
  }
  if (!written) {
    // A gate closed between the pre-check and Batch A (pause, revoke, kill switch, grant removal, domain drift). Undo and answer with the gate's error.
    await batchB(env, app.id, id, budgetOk ? charge : 0, "admission_refused", { idemKey, burstMinute: burstOk ? minute : null, day });
    const fresh = await env.DB.prepare("SELECT state, paused_reason FROM apps WHERE id = ?1").bind(app.id).first<{ state: "active" | "paused"; paused_reason: string | null }>();
    const g = await gateError(env, { ...app, state: fresh?.state ?? "paused", paused_reason: fresh?.paused_reason ?? app.paused_reason }, parsed.from.domain, await env.DB.prepare("SELECT kill_switch, db_size_bytes_last, retention_bodies_days FROM settings WHERE id = 1").first<Settings>());
    if (g) throw await reject(g.statusCode, g.name, g.message, g.detail);
    throw await reject(401, "invalid_api_key", "API key is invalid.");
  }
  if (!budgetOk || !burstOk) {
    // A refused budget UPDATE charged nothing: refund only what was charged (budget ok but burst refused).
    await batchB(env, app.id, id, budgetOk ? charge : 0, !budgetOk ? "daily_quota_exceeded" : "rate_limit_exceeded", { idemKey });
    if (!budgetOk) throw new HttpError(429, "daily_quota_exceeded", `This app's daily budget of ${app.daily_budget_recipients} recipients is used up for ${day} (UTC). Nothing was sent.`);
    throw new HttpError(429, "rate_limit_exceeded", `This app may send ${app.burst_per_minute} messages per minute. Nothing was sent.`, { "Retry-After": String(Math.max(1, 60 - new Date(admitted).getUTCSeconds())) });
  }

  return { admission: { id, admitted, minute, recipientIds } };
  }
}

/** An admitted email on its way to Cloudflare. */
export interface DeliverCtx {
  id: string; admitted: string; parsed: SendRequest; attachments: Attachment[]; unique: Recipient[]; suppressed: Set<string>; charged: Recipient[];
  n: number; recipientIds: Map<string, string>; idemKey: string;
  /** a test key's send. Everything but the call to Cloudflare: every recipient is recorded as delivered. */
  sandbox?: boolean;
}

/** Call Cloudflare for an admitted email and record the outcome (Batch C, the refusal, or unknown). */
export async function deliver(env: Env, app: Authed["app"], settings: Settings | null, ctx: DeliverCtx, deps: SendDeps = {}): Promise<SendOutcome> {
  const { id, admitted, parsed, attachments, unique, suppressed, charged, n, recipientIds, idemKey } = ctx;
  // Call Cloudflare. Anything that is not a Cloudflare answer or a transport failure (no token, undecryptable token, KV error) undoes admission.
  const payload = buildPayload(parsed, attachments, id, app.name, charged);
  let outcome: { kind: "ok"; result: SendResult; status: number } | { kind: "refused"; e: CfError } | { kind: "unknown"; why: string; raw?: string };
  if (ctx.sandbox) {
    // Never sent: the request is built (so it is checked like a real one) and recorded as if Cloudflare had delivered it.
    outcome = { kind: "ok", status: 200, result: { message_id: sandboxMessageId(id), delivered: charged.map((u) => u.a.address), queued: [], permanent_bounces: [], suppressed_recipients: [] } };
  } else try {
    const r = await cfCall<SendResult | null>(env, "POST", "/accounts/{account_id}/email/sending/send", payload, { timeoutMs: timing.sendTimeoutMs, fetchImpl: deps.fetchImpl });
    const res = r.result;
    if (!res || typeof res !== "object" || typeof res.message_id !== "string" || !res.message_id) outcome = { kind: "unknown", why: "Cloudflare answered 2xx without a message id", raw: JSON.stringify(r.raw).slice(0, 4096) };
    else outcome = { kind: "ok", result: { message_id: res.message_id, delivered: strList(res.delivered), queued: strList(res.queued), permanent_bounces: strList(res.permanent_bounces), suppressed_recipients: strList(res.suppressed_recipients) }, status: r.status };
  } catch (e) {
    if (e instanceof CfError) outcome = e.status >= 500 ? { kind: "unknown", why: `Cloudflare API ${e.status}`, raw: e.bodyText.slice(0, 4096) } : { kind: "refused", e };
    else if (e instanceof CfTransportError) outcome = { kind: "unknown", why: e.message };
    else {
      await batchB(env, app.id, id, n, e instanceof HttpError ? e.name : "internal_error", { idemKey });
      throw e;
    }
  }

  const finished = nowIso();
  if (outcome.kind === "ok") {
    const res = outcome.result;
    const states = new Map<string, { status: RecipientStatus; terminal: boolean; reason: string | null }>();
    for (const k of ["queued", "delivered", "permanent_bounces", "suppressed_recipients"] as const) {
      for (const addr of res[k]) states.set(addr.toLowerCase(), { ...RESPONSE_STATUS[k], reason: k === "permanent_bounces" ? "permanent bounce reported at send time" : k === "suppressed_recipients" ? "suppressed by Cloudflare at send time" : null });
    }
    const updates: D1PreparedStatement[] = [];
    let mixed = suppressed.size > 0;
    for (const u of charged) {
      // A charged recipient Cloudflare's answer does not mention is `unknown` (rank 2, rechecked): never left looking pre-response.
      const ev = states.get(u.a.norm) ?? { status: "unknown" as RecipientStatus, terminal: false, reason: "not named in Cloudflare's response" };
      if (ev.status !== "sent" && ev.status !== "delivered") mixed = true;
      const next = apply(initialState(), { ...ev, at: finished, source: "response" });
      // Guarded on the pre-response state: an event attached in the message-id window above must not be overwritten.
      if (next) updates.push(recipientUpdate(env, recipientIds.get(u.a.norm)!, next, finished, { status: "accepted", rank: 0, last_event_at: null }));
    }
    const state = mixed ? "partial" : "sent";
    // Suppressed at send time (an entry Ownsend had not read yet): not sent, so not charged, like the ones known at admission.
    const lateSuppressed = n > 0 ? Math.min(n, charged.filter((u) => states.get(u.a.norm)?.status === "suppressed").length) : 0;
    // The message id is the one thing that must survive a failure of the batch below: without it, later events are orphans for good.
    await env.DB.prepare("UPDATE attempts SET cf_message_id = ?2, rfc_message_id = ?2, updated_at = ?3 WHERE id = ?1 AND cf_message_id IS NULL").bind(id, res.message_id, finished).run();
    const bodyKey = await storeBody(env, app, settings, id, parsed, finished, ctx.sandbox);
    // Webhook deliveries (§3.7 outbox): one pending row per notified recipient state, inserted with the state change, enqueued after.
    const deliveries: { id: string; stmt: D1PreparedStatement }[] = [];
    if (app.webhook_url && app.webhook_state !== "off") {
      const toList = unique.filter((u) => u.field === "to").map((u) => u.a.address);
      const lite = { id, app_id: app.id, from_addr: parsed.from.address, from_name: parsed.from.name, subject: parsed.subject, created_at: admitted, rfc_message_id: res.message_id };
      for (const u of charged) {
        const rid = recipientIds.get(u.a.norm)!;
        const ev = states.get(u.a.norm) ?? { status: "unknown" as RecipientStatus, terminal: false, reason: "not named in Cloudflare's response" };
        deliveries.push(notifyRecipient(env, lite, toList, { id: rid, address: u.a.address }, { status: ev.status, terminal: ev.terminal, reason: ev.reason, last_event_at: finished }, finished));
      }
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE attempts SET state = ?2, cf_message_id = ?3, rfc_message_id = ?3, finished_at = ?4, response_status = ?5, response_json = ?6, body_r2_key = ?7, body_expires_at = ?8, updated_at = ?4 WHERE id = ?1")
        .bind(id, state, res.message_id, finished, outcome.status, JSON.stringify(res).slice(0, 16384), bodyKey?.key ?? null, bodyKey?.expires ?? null),
      ...updates,
      ...(lateSuppressed ? [
        env.DB.prepare("UPDATE budgets SET used = max(0, used - ?3) WHERE app_id = ?1 AND day = (SELECT budget_day FROM attempts WHERE id = ?2 AND refunded_at IS NULL)").bind(app.id, id, lateSuppressed),
        env.DB.prepare("UPDATE attempts SET charged = max(0, charged - ?2) WHERE id = ?1 AND refunded_at IS NULL").bind(id, lateSuppressed),
      ] : []),
      env.DB.prepare("UPDATE idem SET state = 'done', response_status = 200, response_json = ?3 WHERE app_id = ?1 AND key = ?2 AND attempt_id = ?4").bind(app.id, idemKey, JSON.stringify({ id, message_id: res.message_id }), id),
      env.DB.prepare("UPDATE events SET attempt_id = ?1, recipient_id = (SELECT r.id FROM recipients r WHERE r.attempt_id = ?1 AND r.address_norm = events.recipient_norm) WHERE cf_message_id = ?2 AND attempt_id IS NULL").bind(id, res.message_id),
      ...deliveries.map((d) => d.stmt),
    ]);
    // Best effort after the commit: enqueue the deliveries; apply attached orphans (reconciliation picks up what fails here).
    await enqueueDeliveries(env, deliveries.map((d) => d.id));
    await applyAttachedEvents(env, id).catch((e) => console.warn("orphan apply failed", id, e instanceof Error ? e.message : String(e)));
    return { status: 200, body: { id, message_id: res.message_id } };
  }

  if (outcome.kind === "refused") {
    const e = outcome.e;
    const mapped = mapRefusal(e);
    // Cloudflare refuses the request as a whole, so every recipient fails for the same reason; said so on the row, so a
    // 10205 (one recipient suppressed) does not read as "this address is suppressed" on the others.
    const why = (e.code === 10205 ? "request refused: a recipient of this message is on the suppression list (not necessarily this one): " : "request refused by Cloudflare: ") + e.message;
    const failedDeliveries = outcomeDeliveries(env, app, { id, from: parsed.from, subject: parsed.subject, admitted }, unique, charged, recipientIds, "failed", true, why.slice(0, 512), finished);
    await env.DB.batch([
      env.DB.prepare("UPDATE attempts SET state = 'failed', reason = ?2, cf_error_code = ?3, cf_error_text = ?4, finished_at = ?5, response_status = ?6, response_json = ?7, updated_at = ?5 WHERE id = ?1")
        .bind(id, mapped.name, e.code === null ? null : String(e.code), e.message.slice(0, 1024), finished, e.status, e.bodyText.slice(0, 4096)),
      env.DB.prepare("UPDATE recipients SET status = 'failed', terminal = 1, rank = 6, reason = ?2, last_event_at = ?3, next_check_at = NULL, updated_at = ?3 WHERE attempt_id = ?1 AND status = 'accepted'").bind(id, why.slice(0, 512), finished),
      env.DB.prepare("UPDATE budgets SET used = used - ?3 WHERE app_id = ?1 AND day = (SELECT budget_day FROM attempts WHERE id = ?2 AND refunded_at IS NULL)").bind(app.id, id, n),
      env.DB.prepare("UPDATE attempts SET refunded_at = ?2 WHERE id = ?1 AND refunded_at IS NULL").bind(id, finished),
      env.DB.prepare("UPDATE idem SET state = 'done', response_status = ?3, response_json = ?4 WHERE app_id = ?1 AND key = ?2 AND attempt_id = ?5").bind(app.id, idemKey, mapped.status, JSON.stringify({ ...mapped.body, headers: mapped.headers }), id),
      ...failedDeliveries.map((d) => d.stmt),
    ]);
    await enqueueDeliveries(env, failedDeliveries.map((d) => d.id));
    throw withAttempt(new HttpError(mapped.status, mapped.name, mapped.body.message, mapped.headers), id);
  }

  // Unknown (rule 8): honest 202, no retry, reconciliation owns it from here.
  const unknownDeliveries = outcomeDeliveries(env, app, { id, from: parsed.from, subject: parsed.subject, admitted }, unique, charged, recipientIds, "unknown", false, "no response from Cloudflare", finished);
  await env.DB.batch([
    env.DB.prepare("UPDATE attempts SET state = 'unknown', reason = ?2, finished_at = ?3, response_json = ?4, updated_at = ?3 WHERE id = ?1").bind(id, outcome.why.slice(0, 512), finished, outcome.raw ?? null),
    env.DB.prepare("UPDATE recipients SET status = 'unknown', rank = 2, reason = ?2, last_event_at = ?3, next_check_at = ?4, updated_at = ?3 WHERE attempt_id = ?1 AND status = 'accepted'").bind(id, "no response from Cloudflare", finished, plusMs(finished, 2 * 60 * 60_000)),
    env.DB.prepare("UPDATE idem SET state = 'done', response_status = 202, response_json = ?3 WHERE app_id = ?1 AND key = ?2 AND attempt_id = ?4").bind(app.id, idemKey, JSON.stringify({ id, status: "unknown" }), id),
    ...unknownDeliveries.map((d) => d.stmt),
  ]);
  await enqueueDeliveries(env, unknownDeliveries.map((d) => d.id));
  return { status: 202, body: { id, status: "unknown" } };
}

/** `email.failed` / `email.unknown` for every charged recipient when the send itself did not go through (§3.7 notified states). */
function outcomeDeliveries(env: Env, app: Authed["app"], a: { id: string; from: Addr; subject: string; admitted: string }, unique: { a: { address: string; norm: string }; field: string }[], charged: { a: { address: string; norm: string } }[], recipientIds: Map<string, string>, status: RecipientStatus, terminal: boolean, reason: string, at: string) {
  if (!app.webhook_url || app.webhook_state === "off") return [];
  const toList = unique.filter((u) => u.field === "to").map((u) => u.a.address);
  const lite = { id: a.id, app_id: app.id, from_addr: a.from.address, from_name: a.from.name, subject: a.subject, created_at: a.admitted };
  return charged.map((u) => notifyRecipient(env, lite, toList, { id: recipientIds.get(u.a.norm)!, address: u.a.address }, { status, terminal, reason, last_event_at: at }, at));
}

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** `@domain` entries match the address's domain exactly; address entries match exactly (A10: entries are normalized at save time). */
export function allowed(allow: string[], norm: string): boolean {
  const at = norm.lastIndexOf("@");
  const dom = norm.slice(at);
  return allow.some((e) => (e.startsWith("@") ? dom === e : norm === e));
}

interface GateError { statusCode: number; name: string; message: string; detail?: string }

async function gateError(env: Env, app: Authed["app"], fromDomain: string, settings: Settings | null, load: (name: string) => Promise<DomainRow | null> = (n) => loadDomain(env, app, n)): Promise<GateError | null> {
  if (settings?.kill_switch && !app.is_system) return { statusCode: 503, name: "sending_disabled", message: "Sending is switched off by the owner. Nothing was sent." };
  if ((settings?.db_size_bytes_last ?? 0) >= STOP_SENDS_BYTES) return { statusCode: 503, name: "storage_full", message: "Ownsend's database is full. Nothing was sent until retention frees space." };
  if (app.state !== "active") return { statusCode: 403, name: "app_paused", message: `This app is paused${app.paused_reason ? ` (${app.paused_reason})` : ""}. Nothing was sent.` };
  const d = await load(fromDomain);
  if (!d) return { statusCode: 403, name: "forbidden_sender", message: `This app may not send from ${fromDomain}. Ask the owner to grant the domain.`, detail: fromDomain };
  if (!d.sendable) return { statusCode: 403, name: "forbidden_sender", message: `${fromDomain} is not ready for sending yet (${d.sending_state === "verified" ? "suppression handling not confirmed" : d.sending_state}).`, detail: fromDomain };
  return null;
}

/** The from domain as granted to the app (the system app sees every live domain), with its sendability (§3.2). */
async function loadDomain(env: Env, app: Authed["app"], name: string) {
  return env.DB.prepare(
    `SELECT d.id, d.name, d.sending_state, (${SENDABLE}) AS sendable FROM domains d WHERE d.name = ?1 AND d.removed_at IS NULL
       AND (?3 = 1 OR EXISTS (SELECT 1 FROM grants g WHERE g.app_id = ?2 AND g.domain_id = d.id))`,
  ).bind(name, app.id, app.is_system ? 1 : 0).first<DomainRow>();
}

interface IdemRow { key: string; fingerprint: string; attempt_id: string | null; state: "claimed" | "done"; response_status: number | null; response_json: string | null; created_at: string }

async function readIdem(env: Env, appId: string, key: string, now: string) {
  return env.DB.prepare("SELECT key, fingerprint, attempt_id, state, response_status, response_json, created_at FROM idem WHERE app_id = ?1 AND key = ?2 AND expires_at > ?3").bind(appId, key, now).first<IdemRow>();
}

async function replayOrConflict(env: Env, row: IdemRow, fingerprint: string): Promise<SendOutcome> {
  if (row.fingerprint !== fingerprint) throw new HttpError(409, "invalid_idempotent_request", "This Idempotency-Key was already used with a different request body.");
  const headers: Record<string, string> = { "Idempotent-Replayed": "true" };
  const attempt = row.attempt_id ? await env.DB.prepare("SELECT state FROM attempts WHERE id = ?1").bind(row.attempt_id).first<{ state: string }>() : null;
  if (row.state === "claimed") {
    // In flight, or the owner died before Batch C: a claim older than the reconciliation window answers with the attempt's current state (A14).
    const young = row.created_at > plusMs(nowIso(), -STUCK_CLAIM_MS);
    if (!attempt || (attempt.state === "accepted" && young)) throw new HttpError(409, "concurrent_idempotent_requests", "Another request with this Idempotency-Key is in flight. Retry shortly.");
    return fromAttemptState(row.attempt_id!, attempt.state, headers);
  }
  const stored = (row.response_json ? JSON.parse(row.response_json) : {}) as Record<string, unknown> & { statusCode?: number; name?: string; message?: string; headers?: Record<string, string> };
  const status = row.response_status ?? 200;
  if (status >= 400) {
    const e = new HttpError(status, stored.name ?? "provider_error", stored.message ?? "Replayed error.", { ...(stored.headers ?? {}), ...headers });
    // The attempt exists and failed after admission: a batch replay still answers with its id.
    throw attempt?.state === "failed" && row.attempt_id ? withAttempt(e, row.attempt_id) : e;
  }
  // An unknown attempt replays its current state (rule 7, deviation listed on the contract page).
  if (status === 202 && attempt && row.attempt_id) return fromAttemptState(row.attempt_id, attempt.state, headers);
  const { headers: _h, ...body } = stored;
  return { status, body, headers };
}

function fromAttemptState(id: string, state: string, headers: Record<string, string>): SendOutcome {
  switch (state) {
    case "sent": case "partial": return { status: 200, body: { id }, headers };
    case "failed": throw withAttempt(new HttpError(502, "provider_error", "The earlier request with this Idempotency-Key failed at Cloudflare.", headers), id);
    case "rejected": throw new HttpError(409, "idempotent_request_rejected", "The earlier request with this Idempotency-Key was not admitted. Use a new key.", headers);
    default: return { status: 202, body: { id, status: "unknown" }, headers };
  }
}

/** Batch B: refund exactly once what Batch A charged, mark the attempt rejected; release the claim and the burst slot when asked. */
export async function batchB(env: Env, appId: string, attemptIdv: string, n: number, reason: string, o: { idemKey?: string; burstMinute?: string | null; day?: string } = {}) {
  const now = nowIso();
  const stmts = [
    // Exactly-once through the attempt's `refunded_at`; when the gate refused the attempt row itself (`o.day`), there is no row and this code path runs once.
    o.day
      ? env.DB.prepare("UPDATE budgets SET used = used - ?3 WHERE ?3 > 0 AND app_id = ?1 AND day = ?2").bind(appId, o.day, n)
      : env.DB.prepare("UPDATE budgets SET used = used - ?3 WHERE ?3 > 0 AND app_id = ?1 AND day = (SELECT budget_day FROM attempts WHERE id = ?2 AND refunded_at IS NULL AND budget_day IS NOT NULL)").bind(appId, attemptIdv, n),
    env.DB.prepare("UPDATE attempts SET state = 'rejected', reason = ?3, refunded_at = ?4, finished_at = ?4, updated_at = ?4 WHERE id = ?1 AND refunded_at IS NULL AND app_id = ?2").bind(attemptIdv, appId, reason, now),
    env.DB.prepare("UPDATE recipients SET status = 'rejected', terminal = 1, rank = 6, reason = ?2, last_event_at = ?3, next_check_at = NULL, updated_at = ?3 WHERE attempt_id = ?1 AND status = 'accepted'").bind(attemptIdv, reason, now),
  ];
  if (o.burstMinute) stmts.push(env.DB.prepare("UPDATE bursts SET used = used - 1 WHERE app_id = ?1 AND minute = ?2 AND used > 0").bind(appId, o.burstMinute));
  if (o.idemKey) stmts.push(env.DB.prepare("DELETE FROM idem WHERE app_id = ?1 AND key = ?2 AND attempt_id = ?3").bind(appId, o.idemKey, attemptIdv));
  stmts.push(env.DB.prepare("DELETE FROM send_jobs WHERE attempt_id = ?1").bind(attemptIdv));
  await env.DB.batch(stmts);
}

function initialState(): RecipientState { return { status: "accepted", terminal: false, rank: 0, last_event_at: null, stale: false, reason: null, next_check_at: null }; }

/** Writes a transition result, guarded so a concurrent later write (event consumer) is never overwritten by this stale computation. */
export function recipientUpdate(env: Env, rid: string, s: RecipientState, now: string, prev?: { status: RecipientStatus; rank: number; last_event_at: string | null }) {
  const sql = "UPDATE recipients SET status = ?2, terminal = ?3, rank = ?4, last_event_at = ?5, stale = 0, reason = ?6, next_check_at = ?7, updated_at = ?8 WHERE id = ?1"
    + (prev ? " AND rank = ?9 AND last_event_at IS ?10 AND status = ?11" : "");
  const st = env.DB.prepare(sql);
  return prev ? st.bind(rid, s.status, s.terminal ? 1 : 0, s.rank, s.last_event_at, s.reason, s.next_check_at, now, prev.rank, prev.last_event_at, prev.status)
    : st.bind(rid, s.status, s.terminal ? 1 : 0, s.rank, s.last_event_at, s.reason, s.next_check_at, now);
}

function fmt(a: Addr) { return a.name ? `${a.name} <${a.address}>` : a.address; }
const restAddr = (a: Addr) => (a.name ? { address: a.address, name: a.name } : { address: a.address });

/** REST payload; empty recipient fields are omitted (Cloudflare needs at least one of to/cc/bcc, not `to` specifically). */
export function buildPayload(p: SendRequest, attachments: Attachment[], id: string, appName: string, recipients: Recipient[]) {
  const by = (f: Field) => recipients.filter((u) => u.field === f).map((u) => restAddr(u.a));
  // An email scheduled before 0.1.36 may carry an app's own x-ownsend-* header (the reserved prefix was x-courier- then): Ownsend's win.
  const own = Object.fromEntries(Object.entries(p.headers ?? {}).filter(([k]) => !k.toLowerCase().startsWith("x-ownsend-")));
  const headers: Record<string, string> = { ...own, "X-Ownsend-Id": id, "X-Ownsend-App": appName.replace(/[^\x20-\x7e]/g, "?") };
  const body: Record<string, unknown> = { from: restAddr(p.from), subject: p.subject, headers };
  for (const f of ["to", "cc", "bcc"] as const) { const l = by(f); if (l.length) body[f] = l; }
  if (p.reply_to) body.reply_to = p.reply_to.address;
  if (p.html !== null) body.html = p.html;
  if (p.text !== null) body.text = p.text;
  if (attachments.length) body.attachments = attachments.map((a) => ({ filename: a.filename, content: a.content, ...(a.content_type ? { type: a.content_type } : {}), ...(a.content_id ? { content_id: a.content_id, disposition: "inline" } : { disposition: "attachment" }) }));
  return body;
}

/** Cloudflare refusals → contract errors (spec §5 scenario mapping). Only Cloudflare's code and machine message are relayed, never free prose. */
export function mapRefusal(e: CfError): { status: number; name: string; body: { statusCode: number; name: string; message: string }; headers: Record<string, string> } {
  const code = e.code;
  const machine = /^[a-z0-9_.]+$/i.test(e.message) ? e.message : "see the Log for Cloudflare's text";
  const text = `Cloudflare refused the send: ${code ?? "?"} ${machine}`;
  const mk = (status: number, name: string, message: string, headers: Record<string, string> = {}) => ({ status, name, body: { statusCode: status, name, message }, headers });
  if (e.status === 429 || code === 10004) return mk(429, "provider_quota_exceeded", "Cloudflare is rate limiting this account. Retry later.", { "Retry-After": "60" });
  if (code === 10205) return mk(422, "all_recipients_suppressed", "Cloudflare refused every recipient as suppressed.");
  if (code === 10200) return mk(422, "validation_error", "message exceeds Cloudflare's size limit.");
  if (code === 10001 || code === 10202) return mk(422, "validation_error", text);
  if (code === PLAN_RESTRICTED) return mk(403, "plan_restricted", PLAN_RESTRICTED_TEXT);
  if (code === 10204 || code === 10206) return mk(403, "forbidden_sender", `The sending domain is not ready on Cloudflare (${code} ${machine}).`);
  return mk(502, "provider_error", text);
}

async function storeBody(env: Env, app: Authed["app"], settings: Settings | null, id: string, p: SendRequest, now: string, sandbox = false): Promise<{ key: string; expires: string } | null> {
  // A sandbox email's body is its point, so it is kept even when the app
  // keeps no bodies; the account's body retention (0 days: never) still applies.
  if (!app.body_retention && !sandbox) return null;
  if ((settings?.db_size_bytes_last ?? 0) >= STOP_BODIES_BYTES) return null;
  const days = Math.min(7, Math.max(0, settings?.retention_bodies_days ?? 7));
  if (days === 0) return null;
  const key = `bodies/${id}.json`;
  const expires = plusMs(now, days * 24 * 60 * 60_000);
  try {
    await env.R2.put(key, JSON.stringify({ html: p.html, text: p.text }), { httpMetadata: { contentType: "application/json" }, customMetadata: { expires_at: expires } });
    return { key, expires };
  } catch (e) {
    console.warn("body store failed", id, e instanceof Error ? e.message : String(e));
    return null;
  }
}
