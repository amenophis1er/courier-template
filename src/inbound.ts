import PostalMime, { decodeWords } from "postal-mime";
import type { Env } from "./env";
import { inboundId, nowIso, plusMs } from "./ids";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import { openAlert } from "./alerts";
import { deliveryInsert, enqueueDeliveries, deliveryView, API_VERSION, type DeliveryRow } from "./webhooks";

/**
 * Inbound (spec §3.6, amendment A20): the Email Routing `email()` handler, rule matching, the four actions, dedup and the
 * detail view. Order of work per message: loop and size checks (no `raw` read), domain lookup, dedup claim, `inbound` row at
 * `stage = received`, rule match, action. Forward never reads `raw`; Store and Webhook buffer it once into R2.
 */
export const HEADERS_CAP = 32 * 1024;
export const DEDUP_TTL_MS = 7 * 24 * 3600_000;
export const DAY_MS = 24 * 3600_000;
export const PAYLOAD_TEXT_CAP = 48 * 1024;
export const VIEW_BODY_CAP = 512 * 1024;
export const MAX_RULES = 50;
export const MAX_SENDER_FILTER = 20;
export const MAX_SIZE_MB = 25;

export type InboundOutcome = "forwarded" | "stored" | "webhook_queued" | "webhook_delivered" | "webhook_dead" | "dropped" | "rejected" | "forward_failed" | "loop_dropped" | "unknown";
export interface AuthDetails { spf: { result: string; domain: string | null }; dkim: { result: string; domain: string | null; selector: string | null }[]; dmarc: { result: string; header_from: string | null; policy: string | null } }
/** The three result strings plus, since , `details` with the identities Cloudflare evaluated. Rows stored before have no details. */
export interface Auth { spf: string; dkim: string; dmarc: string; details?: AuthDetails }
export interface RuleRow {
  id: string; domain_id: string; position: number; name: string; match_type: "exact" | "wildcard" | "catch_all"; match_value: string | null; sender_filter_json: string | null;
  max_size_bytes: number | null; action: "forward" | "webhook" | "store" | "drop"; action_target: string | null; action_app_id: string | null; enabled: number; disabled_reason: string | null;
  hits: number; last_hit_at: string | null; created_at: string; updated_at: string;
}
export interface InboundRow {
  id: string; domain_id: string | null; rule_id: string | null; stage: "received" | "stored" | "queued" | "done"; rfc_message_id: string | null; envelope_from: string; envelope_to: string;
  from_header: string | null; subject: string | null; size_bytes: number; headers_json: string | null; auth_json: string | null; action: string | null; outcome: InboundOutcome | null; reason: string | null;
  raw_r2_key: string | null; parsed_r2_key: string | null; attachments_json: string | null; expires_at: string | null; created_at: string; updated_at: string;
  app_id?: string | null; app_seq?: number | null;
}
export interface AttachmentMeta { n: number; filename: string | null; content_type: string; size: number; r2_key: string; content_id: string | null; related: boolean }
export interface Mailbox { name: string | null; address: string }
export interface Parsed {
  text: string | null; html: string | null; from: string | null; to: string[]; cc: string[]; date: string | null; message_id: string | null; headers: { name: string; value: string }[];
  /** Structured forms; absent on objects stored before it. `address` is lowercased. */
  from_addr?: Mailbox | null; reply_to?: Mailbox[]; to_addrs?: Mailbox[]; cc_addrs?: Mailbox[];
  /** True when the parser kept fewer headers than the message had, or shortened a value. */
  headers_truncated?: boolean;
}
export const MAX_HEADERS = 200; export const MAX_HEADER_VALUE = 8192; export const MAX_ADDRS = 100;
/** Headers an inbound.received payload always carries when present (threading, auto-reply and list signals), before the size budget applies. */
export const PROTECTED_HEADERS = ["message-id", "in-reply-to", "references", "reply-to", "auto-submitted", "x-autoreply", "x-autorespond", "x-auto-response-suppress", "precedence", "list-id", "list-unsubscribe", "return-path", "thread-topic", "thread-index"];
export const HEADERS_BUDGET = 8 * 1024;
interface DomainLite { id: string; name: string; receiving_default: "forward_owner" | "drop" | "store"; receiving_state: string; stage_lock_until: string | null }
interface SettingsLite { owner_email: string | null; retention_inbound_days: number; inbound_size_cap_bytes: number }

export const describe = (e: unknown) => (e instanceof Error ? `${e.name === "Error" ? "" : `${e.name}: `}${e.message}` : String(e)).slice(0, 1024);
const parse = <T>(s: string | null | undefined, fallback: T): T => { if (!s) return fallback; try { return JSON.parse(s) as T; } catch { return fallback; } };
const lower = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
const splitAddr = (addr: string) => { const at = addr.lastIndexOf("@"); return at < 0 ? { local: addr, domain: "" } : { local: addr.slice(0, at), domain: addr.slice(at + 1) }; };

// ---- authentication results -------------------------------------------------------------------------------------------

/**
 * SPF/DKIM/DMARC as evaluated by Cloudflare: the first `Authentication-Results` whose authserv-id is `mx.cloudflare.net`.
 * `unknown` when the header is absent (spec §3.6, §8). Several headers may arrive joined with ", " (Headers API) or as a list.
 */
export function parseAuthResults(values: string[] | string | null | undefined): Auth {
  const unknown: Auth = { spf: "unknown", dkim: "unknown", dmarc: "unknown" };
  const list = Array.isArray(values) ? values : values ? [values] : [];
  for (const raw of list) {
    const v = raw.slice(0, 16384); // a sender's header is untrusted input: bound the work below
    const m = /(^|[\s,])mx\.cloudflare\.net\s*;/i.exec(v);
    if (!m) continue;
    let scope = v.slice(m.index + m[0].length);
    for (let prev = ""; prev !== scope;) { prev = scope; scope = scope.replace(/\([^()]*\)/g, " "); } // comments, nested too (before the cut: a comment may echo a sender-chosen MAIL FROM with commas)
    // Cloudflare's segment ends where the Headers API joined the next header (", "): another authserv-id, a bare ";" or a
    // method clause. A sender's own Authentication-Results, even malformed, lands after Cloudflare's and is cut off here.
    const end = scope.search(/,\s*(?:[a-z0-9.-]+\s*;|;|(?:spf|dkim|dmarc|arc|iprev|auth|none)\b)/i);
    if (end >= 0) scope = scope.slice(0, end);
    // One clause per method result ("spf=pass smtp.mailfrom=…"), split on ";" (comments are gone by now).
    const clauses = scope.split(";").map((c) => c.trim()).filter(Boolean);
    const all = (k: string) => clauses.map((c) => new RegExp(`^${k}=([a-z]+)(.*)$`, "i").exec(c)).filter((r): r is RegExpExecArray => !!r).map((r) => ({ result: r[1].toLowerCase(), props: r[2] }));
    const pick = (k: string) => all(k)[0]?.result ?? "none";
    // Cloudflare evaluates SPF twice: the HELO identity (often "none") and MAIL FROM. The sender's SPF is the MAIL FROM one.
    const spfs = all("spf");
    const spfPick = spfs.find((x) => /smtp\.mailfrom=/i.test(x.props)) ?? spfs.find((x) => x.result !== "none") ?? spfs[0];
    const spf = spfPick?.result ?? "none";
    const prop = (props: string, k: string) => { const m = new RegExp(`(?:^|\\s)${k.replace(/\./g, "\\.")}=("[^"]*"|[^\\s;]+)`, "i").exec(props); const v = m ? m[1].replace(/^"|"$/g, "").replace(/^<|>$/g, "").toLowerCase() : ""; return v || null; };
    const dm = all("dmarc")[0];
    const details: AuthDetails = {
      spf: { result: spf, domain: spfPick ? (prop(spfPick.props, "smtp.mailfrom")?.split("@").pop() ?? prop(spfPick.props, "smtp.helo")) : null },
      dkim: all("dkim").slice(0, 10).map((d) => ({ result: d.result, domain: prop(d.props, "header.d"), selector: prop(d.props, "header.s") })),
      dmarc: { result: pick("dmarc"), header_from: dm ? prop(dm.props, "header.from") : null, policy: dm ? prop(dm.props, "policy.dmarc") : null },
    };
    return { spf, dkim: pick("dkim"), dmarc: pick("dmarc"), details };
  }
  return unknown;
}

// ---- rule matching -------------------------------------------------------------------------------------------------------

/** First enabled rule (by position) that matches the recipient's local part, the envelope sender and the size (spec §3.6). */
export function matchRule(rules: RuleRow[], localPart: string, envelopeFrom: string, size: number): RuleRow | null {
  const local = localPart.toLowerCase();
  const from = envelopeFrom.toLowerCase();
  const fromDomain = splitAddr(from).domain;
  for (const r of rules) {
    if (!r.enabled) continue;
    if (r.max_size_bytes !== null && size > r.max_size_bytes) continue;
    const v = (r.match_value ?? "").toLowerCase();
    let hit = false;
    if (r.match_type === "catch_all") hit = true;
    else if (r.match_type === "exact") hit = local === v;
    else if (r.match_type === "wildcard" && v.length >= 2) {
      if (v.startsWith("*")) hit = local.endsWith(v.slice(1)) && local.length >= v.length - 1;
      else if (v.endsWith("*")) hit = local.startsWith(v.slice(0, -1)) && local.length >= v.length - 1;
    }
    if (!hit) continue;
    const filter = parse<string[]>(r.sender_filter_json, []);
    if (filter.length && !filter.some((f) => (f.startsWith("@") ? fromDomain === f.slice(1).toLowerCase() : from === f.toLowerCase()))) continue;
    return r;
  }
  return null;
}

// ---- the handler ---------------------------------------------------------------------------------------------------------

export interface InboundResult { id: string | null; outcome: string; duplicate?: boolean; resumed?: boolean }
export const MAX_STORED_ATTACHMENTS = 100;
/** The MIME parser behind a seam so tests can make it fail; everything else about parsing is postal-mime's. */
export const parser = { parse: (raw: Uint8Array) => PostalMime.parse(raw, { attachmentEncoding: "arraybuffer", maxNestingDepth: 64, maxPartCount: 1000 }) };
/** A row still `received` may be resumed only when its last write is older than this (a live run is left alone). */
export const RESUME_AFTER_MS = 60_000;
/** The states a run may still finish from (the ones `finishRow` rewrites); `unknown` is reconcile's verdict on a stalled row, a resume overrides it. */
const OPEN_SQL = "stage IN ('received', 'stored', 'queued') AND (outcome IS NULL OR outcome IN ('stored', 'webhook_queued', 'unknown'))";

export async function handleInbound(env: Env, message: ForwardableEmailMessage): Promise<InboundResult> {
  const now = nowIso();
  const to = lower(message.to);
  const from = lower(message.from);
  const { local, domain: domainName } = splitAddr(to);
  const settings = (await env.DB.prepare("SELECT owner_email, retention_inbound_days, inbound_size_cap_bytes FROM settings WHERE id = 1").first<SettingsLite>()) ?? { owner_email: null, retention_inbound_days: 30, inbound_size_cap_bytes: 25 * 1024 * 1024 };
  let expires = plusMs(now, settings.retention_inbound_days * DAY_MS);
  const headers = headersRecord(message.headers);
  const auth = parseAuthResults(message.headers.get("authentication-results"));
  const subject = decodeHeader(message.headers.get("subject"));
  const base = {
    envelope_from: message.from, envelope_to: message.to, from_header: decodeHeader(message.headers.get("from")), subject, rfc_message_id: message.headers.get("message-id")?.trim().slice(0, 998) ?? null,
    size_bytes: message.rawSize, headers_json: JSON.stringify(headers), auth_json: JSON.stringify(auth), expires_at: expires,
  };

  // (1) Loop: our own bounce addresses never come back in (rule 9; any row in domains, removed or not). No `raw` read.
  const fromDomain = splitAddr(from).domain;
  if (fromDomain.startsWith("cf-bounce.")) {
    const own = await env.DB.prepare("SELECT id FROM domains WHERE name = ?1").bind(fromDomain.slice("cf-bounce.".length)).first<{ id: string }>();
    if (own) {
      const id = inboundId();
      await insertRow(env, id, { ...base, domain_id: own.id, stage: "done", outcome: "loop_dropped", reason: `envelope sender ${from} is one of Ownsend's bounce addresses`, now });
      return { id, outcome: "loop_dropped" };
    }
  }
  // Size (rule 10): refused permanently; the sender's server reports it.
  if (message.rawSize > settings.inbound_size_cap_bytes) {
    const id = inboundId();
    const dom = await env.DB.prepare("SELECT id FROM domains WHERE name = ?1 AND removed_at IS NULL").bind(domainName).first<{ id: string }>();
    await insertRow(env, id, { ...base, domain_id: dom?.id ?? null, stage: "done", outcome: "rejected", reason: `message too large: ${message.rawSize} bytes, cap ${settings.inbound_size_cap_bytes}`, now });
    message.setReject("message too large");
    return { id, outcome: "rejected" };
  }
  // The domain: Email Routing hands Ownsend everything the zone's catch-all catches, so mail to a name Ownsend does not hold is refused.
  const domain = await env.DB.prepare("SELECT id, name, receiving_default, receiving_state, stage_lock_until FROM domains WHERE name = ?1 AND removed_at IS NULL").bind(domainName).first<DomainLite>();
  if (!domain) {
    const id = inboundId();
    await insertRow(env, id, { ...base, domain_id: null, stage: "done", outcome: "rejected", reason: `no such domain here: ${domainName || "(none)"}`, now });
    message.setReject("no mailbox here");
    return { id, outcome: "rejected" };
  }
  // Receiving switched off: mail can still reach the Worker (a catch-all another Ownsend domain of the zone holds, Email
  // Routing records that were there before Ownsend). The owner said this domain receives nothing, so its rules do not run.
  // Not while a run holds the domain: turning receiving on points the catch-all here a moment before the state says so.
  if (domain.receiving_state === "off" && !(domain.stage_lock_until && domain.stage_lock_until > now)) {
    const id = inboundId();
    await insertRow(env, id, { ...base, domain_id: domain.id, stage: "done", outcome: "rejected", reason: `receiving is off for ${domain.name}`, now });
    message.setReject("no mailbox here");
    return { id, outcome: "rejected" };
  }

  // (2) Dedup claim (A20): key = sender + Message-ID + recipient, 7 days; an expired key is free again. A hit on a row the
  // earlier run never finished (crash, transient forward error → Cloudflare retry, reconcile's `unknown`) resumes that row once
  // the earlier run is quiet for RESUME_AFTER_MS; a hit on a finished row, or on a run still going, is a duplicate: recorded
  // as its own `dropped` row so a suppressed message is visible, nothing else happens.
  const id = inboundId();
  const key = await dedupKey(message, from, to);
  const claim = await env.DB.prepare(
    `INSERT INTO inbound_seen (dedup_key, inbound_id, hits, expires_at) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT (dedup_key) DO UPDATE SET
       inbound_id = CASE WHEN inbound_seen.expires_at <= ?4 THEN excluded.inbound_id ELSE inbound_seen.inbound_id END,
       hits = CASE WHEN inbound_seen.expires_at <= ?4 THEN 1 ELSE inbound_seen.hits + 1 END,
       expires_at = CASE WHEN inbound_seen.expires_at <= ?4 THEN excluded.expires_at ELSE inbound_seen.expires_at END
     RETURNING inbound_id, hits`,
  ).bind(key, id, plusMs(now, DEDUP_TTL_MS), now).first<{ inbound_id: string; hits: number }>();
  let rowId = id;
  let resumed = false;
  if (!claim || claim.inbound_id !== id) {
    const prevId = claim?.inbound_id ?? id;
    const prev = await env.DB.prepare("SELECT stage, outcome, expires_at, updated_at FROM inbound WHERE id = ?1").bind(prevId).first<{ stage: string; outcome: string | null; expires_at: string | null; updated_at: string }>();
    if (!prev) {
      // The earlier run died between its claim and its row: the claim is ours now.
      await insertRow(env, prevId, { ...base, domain_id: domain.id, stage: "received", outcome: null, reason: null, now });
      rowId = prevId; resumed = true;
    } else if (prev.stage === "received" && (prev.outcome === null || prev.outcome === "unknown")) {
      // Take the row over, but only from a run that has gone quiet (compare-and-set on updated_at).
      const take = await env.DB.prepare("UPDATE inbound SET updated_at = ?2, outcome = NULL WHERE id = ?1 AND stage = 'received' AND (outcome = 'unknown' OR (outcome IS NULL AND updated_at <= ?3))").bind(prevId, now, plusMs(now, -RESUME_AFTER_MS)).run();
      // Another run has it: refuse temporarily (Cloudflare retries later), never accept a copy nobody is acting on.
      if (take.meta.changes !== 1) throw new Error(`inbound ${prevId} is being processed by another run; retry later`);
      rowId = prevId; resumed = true;
      if (prev.expires_at) expires = prev.expires_at;
    } else {
      const dup = inboundId();
      await insertRow(env, dup, { ...base, domain_id: domain.id, stage: "done", outcome: "dropped", reason: `duplicate delivery of ${prevId} (${prev.outcome ?? "in progress"}); nothing done`, now });
      return { id: prevId, outcome: prev.outcome ?? "duplicate", duplicate: true };
    }
  } else {
    // (3) The row, before anything irreversible happens.
    await insertRow(env, id, { ...base, domain_id: domain.id, stage: "received", outcome: null, reason: null, now });
  }

  // (4) The rule, or the domain default.
  const rules = (await env.DB.prepare("SELECT * FROM rules WHERE domain_id = ?1 AND enabled = 1 ORDER BY position, created_at").bind(domain.id).all<RuleRow>()).results;
  const rule = matchRule(rules, local, from, message.rawSize);
  // Side statements are guarded on the row still being open, like the row's own update (same batch, pre-state).
  const hit = rule ? [env.DB.prepare(`UPDATE rules SET hits = hits + 1, last_hit_at = ?2 WHERE id = ?1 AND EXISTS (SELECT 1 FROM inbound WHERE id = ?3 AND ${OPEN_SQL})`).bind(rule.id, now, rowId)] : [];
  let action: "forward" | "webhook" | "store" | "drop";
  let target: string | null = null;
  let appId: string | null = null;
  if (rule) { action = rule.action; target = rule.action_target; appId = rule.action_app_id; }
  else if (domain.receiving_default === "forward_owner") { action = "forward"; target = settings.owner_email; }
  else action = domain.receiving_default === "store" ? "store" : "drop";
  const common = { action, rule_id: rule?.id ?? null };

  // (5) Act.
  if (action === "drop") {
    await finishRow(env, rowId, { ...common, stage: "done", outcome: "dropped", reason: rule ? null : "domain default: drop" }, hit);
    return { id: rowId, outcome: "dropped", resumed };
  }
  if (action === "forward") {
    if (!target) {
      // No owner address to forward to: nothing is lost, the raw message goes to Store.
      await storeRaw(env, message, rowId, expires, { ...common, stage: "stored", outcome: "forward_failed", reason: "domain default is forward to owner, but no owner address is set; the raw message was kept in Store" }, hit);
      await openAlert(env, "forward_failed", domain.id, { domain: domain.name, inbound_id: rowId, target: null, error: "no owner address" });
      return { id: rowId, outcome: "forward_failed", resumed };
    }
    try {
      await message.forward(target);
    } catch (e) {
      const text = describe(e);
      if (/not verified/i.test(text)) {
        // Permanent: the destination is not (or no longer) a verified address. Keep the message, tell the owner, accept the mail.
        await storeRaw(env, message, rowId, expires, { ...common, stage: "stored", outcome: "forward_failed", reason: `Cloudflare refused the forward to ${target}: ${text}. The raw message was kept in Store.` }, hit);
        await openAlert(env, "forward_failed", domain.id, { domain: domain.name, inbound_id: rowId, target, error: text });
        return { id: rowId, outcome: "forward_failed", resumed };
      }
      // Transient: the row stays `received` with the reason; Cloudflare retries (4xx) and the retry resumes this row through the dedup claim.
      await env.DB.prepare("UPDATE inbound SET action = ?2, rule_id = ?3, reason = ?4, updated_at = ?5 WHERE id = ?1 AND stage = 'received'").bind(rowId, action, rule?.id ?? null, `forward to ${target} failed, Cloudflare will retry: ${text}`.slice(0, 1024), nowIso()).run();
      throw e;
    }
    await finishRow(env, rowId, { ...common, stage: "done", outcome: "forwarded", reason: rule ? null : `domain default: forwarded to the owner (${target})` }, hit);
    return { id: rowId, outcome: "forwarded", resumed };
  }

  // Store / Webhook: buffer raw once, raw and parsed to R2, then the state change (and the delivery row) in one batch.
  const stored = await storeParsed(env, message, rowId, expires);
  const parseNote = stored.parseError ? `the message could not be parsed (${stored.parseError}); stored raw only` : stored.attachmentsDropped ? `${stored.attachmentsDropped} attachment(s) beyond the first ${MAX_STORED_ATTACHMENTS} were not stored` : null;
  const set: Record<string, unknown> = { ...common, raw_r2_key: stored.rawKey, parsed_r2_key: stored.parsedKey, attachments_json: JSON.stringify(stored.attachments), auth_json: JSON.stringify(stored.auth ?? auth) };
  // a rule to an app makes the message that app's (GET /api/inbound lists it), webhook or not.
  if (action === "webhook" && appId) set.app_id = appId;
  if (action === "store" || !appId) {
    await finishRow(env, rowId, { ...set, stage: "stored", outcome: "stored", reason: parseNote ?? (rule ? null : "domain default: store") }, hit);
    return { id: rowId, outcome: "stored", resumed };
  }
  const payload = inboundEventPayload({ id: rowId, received_at: now, domain: domain.name, envelope_from: message.from, envelope_to: message.to, subject, size_bytes: message.rawSize, auth: stored.auth ?? auth, rule: rule ? { id: rule.id, name: rule.name } : null, note: parseNote }, stored.parsed, stored.attachments);
  // The delivery exists only if the row is still open and not another app's (the same fence as the row's update).
  const fence = `(app_id IS NULL OR app_id = '${appId.replace(/[^A-Za-z0-9_]/g, "")}')`;
  const dl = deliveryInsert(env, { app_id: appId, subject_id: rowId, recipient_id: null, status: "inbound", event_type: "inbound.received", payload, now, guardSql: `EXISTS (SELECT 1 FROM inbound WHERE id = '${rowId.replace(/'/g, "")}' AND ${OPEN_SQL} AND ${fence})` });
  const res = await finishRow(env, rowId, { ...set, stage: "queued", outcome: "webhook_queued", reason: parseNote }, [dl.stmt, ...hit]);
  if (res[0].meta.changes !== 1) return { id: rowId, outcome: "lost_race", duplicate: true };
  if (res[1].meta.changes === 1) { await enqueueDeliveries(env, [dl.id]); return { id: rowId, outcome: "webhook_queued", resumed }; }
  // No new delivery row: either one exists from an earlier run (a resume) or the app has no live webhook any more.
  const existing = await env.DB.prepare("SELECT id, state FROM deliveries WHERE app_id = ?1 AND event_id = ?2 AND replay_of = ''").bind(appId, dl.event_id).first<{ id: string; state: string }>();
  if (existing) { if (existing.state === "pending") await enqueueDeliveries(env, [existing.id]); return { id: rowId, outcome: "webhook_queued", resumed }; }
  await finishRow(env, rowId, { action: "store", stage: "stored", outcome: "stored", reason: "the rule's app has no active webhook; the message was stored for it to collect over the API" }, []);
  return { id: rowId, outcome: "stored", resumed };
}

// ---- pieces ----------------------------------------------------------------------------------------------------------------

/** The mail's headers as a record whose JSON stays under HEADERS_CAP: headers are kept in order until the budget is spent. */
export function headersRecord(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let size = 2;
  let dropped = 0;
  h.forEach((v, k) => {
    const entry = JSON.stringify(k) + ":" + JSON.stringify(v.slice(0, 8192)) + ",";
    if (size + entry.length + 40 > HEADERS_CAP) { dropped++; return; }
    size += entry.length; out[k] = v.slice(0, 8192);
  });
  if (dropped) out["x-ownsend-headers-dropped"] = String(dropped);
  return out;
}
function decodeHeader(v: string | null): string | null {
  if (v === null) return null;
  try { return decodeWords(v).slice(0, 1024); } catch { return v.slice(0, 1024); }
}

/** sha256(sender | Message-ID | recipient), else sha256(sender | recipient | Date | Subject | size): the body is not read for dedup (A20). */
async function dedupKey(message: ForwardableEmailMessage, from: string, to: string) {
  const mid = message.headers.get("message-id")?.trim();
  if (mid) return sha256Hex(`${from}|${mid}|${to}`);
  return sha256Hex(`${from}|${to}|${message.headers.get("date") ?? ""}|${message.headers.get("subject") ?? ""}|${message.rawSize}`);
}

async function insertRow(env: Env, id: string, r: Record<string, unknown> & { now: string }) {
  const { now, ...cols } = r;
  const keys = ["id", ...Object.keys(cols), "created_at", "updated_at"];
  const vals = [id, ...Object.values(cols), now, now];
  await env.DB.prepare(`INSERT INTO inbound (${keys.join(", ")}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...vals).run();
}

/** The row's final state and its side statements in one batch; guarded so a finished row is never rewritten (the first result's `changes` says whether it was). */
async function finishRow(env: Env, id: string, set: Record<string, unknown>, extra: D1PreparedStatement[]) {
  const keys = Object.keys(set);
  // Becoming an app's: the next value of a counter that only grows, in the same transaction, so the order is D1's
  // commit order (pollers rely on it). Ownership never changes once set: a stale handler finishing for another app (the
  // rule changed while it stalled) matches nothing and reports a lost race.
  const owned = "app_id" in set;
  const seq = owned ? ", app_seq = coalesce(app_seq, (SELECT value FROM counters WHERE name = 'inbound_seq'))" : "";
  const fence = owned ? ` AND (app_id IS NULL OR app_id = ?${keys.indexOf("app_id") + 2})` : "";
  const sql = `UPDATE inbound SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")}${seq}, updated_at = ?${keys.length + 2} WHERE id = ?1 AND ${OPEN_SQL}${fence}`;
  const bump = owned ? [env.DB.prepare("UPDATE counters SET value = value + 1 WHERE name = 'inbound_seq' AND EXISTS (SELECT 1 FROM inbound WHERE id = ?1 AND app_seq IS NULL)").bind(id)] : [];
  // Side statements first: they are guarded on the row's pre-state, which the row update changes.
  const res = await env.DB.batch([...bump, ...extra, env.DB.prepare(sql).bind(id, ...keys.map((k) => set[k]), nowIso())]);
  return [res[res.length - 1], ...res.slice(bump.length, -1)];
}

/**
 * catch-up, from the 5-minute reconciliation: messages finished without an owner by a Worker older than 0008 (mail
 * in flight while an install upgrades) get the app their webhook delivery went to, with a fresh app_seq, so pollers see
 * them. The delivery is the only evidence used: a rule's app may have changed since (one stored because its app's
 * webhook was off stays the owner's alone). Only the last day is looked at.
 */
export async function adoptUnownedInbound(env: Env, now = nowIso()): Promise<number> {
  const rows = (await env.DB.prepare(
    `SELECT i.id, (SELECT d.app_id FROM deliveries d WHERE d.subject_id = i.id AND d.event_type = 'inbound.received' ORDER BY d.created_at, d.id LIMIT 1) AS app_id
     FROM inbound i WHERE i.created_at >= ?1 AND i.app_id IS NULL AND i.stage <> 'received'
       AND EXISTS (SELECT 1 FROM deliveries d WHERE d.subject_id = i.id AND d.event_type = 'inbound.received') LIMIT 100`,
  ).bind(plusMs(now, -24 * 3600_000)).all<{ id: string; app_id: string }>()).results;
  let n = 0;
  for (const r of rows) {
    const res = await env.DB.batch([
      env.DB.prepare("UPDATE counters SET value = value + 1 WHERE name = 'inbound_seq' AND EXISTS (SELECT 1 FROM inbound WHERE id = ?1 AND app_id IS NULL)").bind(r.id),
      env.DB.prepare("UPDATE inbound SET app_id = ?2, app_seq = (SELECT value FROM counters WHERE name = 'inbound_seq') WHERE id = ?1 AND app_id IS NULL").bind(r.id, r.app_id),
    ]);
    n += res[1].meta.changes;
  }
  return n;
}

async function bufferRaw(message: ForwardableEmailMessage): Promise<Uint8Array> {
  return new Uint8Array(await new Response(message.raw).arrayBuffer());
}

async function storeRaw(env: Env, message: ForwardableEmailMessage, id: string, expires: string, set: Record<string, unknown>, extra: D1PreparedStatement[]) {
  const raw = await bufferRaw(message);
  const rawKey = `inbound/${id}.eml`;
  await env.R2.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" }, customMetadata: { expires_at: expires, inbound_id: id } });
  await finishRow(env, id, { ...set, raw_r2_key: rawKey }, extra);
}

interface Stored { rawKey: string; parsedKey: string | null; parsed: Parsed | null; attachments: AttachmentMeta[]; attachmentsDropped: number; auth: Auth | null; parseError: string | null }

const MIME_TOKEN = /^[A-Za-z0-9!#$&^_.+-]{1,64}\/[A-Za-z0-9!#$&^_.+-]{1,128}$/;
/** A media type Ownsend will put in a response header: the token/token form or octet-stream (the parameters are dropped). */
export function safeContentType(t: string | null | undefined): string {
  const base = (t ?? "").split(";")[0].trim().toLowerCase();
  return MIME_TOKEN.test(base) ? base : "application/octet-stream";
}
/** Stored HTML carries no <meta> (a refresh would navigate the sandboxed viewer's frame; scripts and fetches it already blocks). */
export function neuterHtml(html: string): string {
  // Every <meta> goes (none is useful in a body fragment); quote-aware so a `>` inside an attribute value does not end the match.
  return html.replace(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, "<!-- meta removed -->");
}

/** Raw to R2, then parse, then each attachment and the parsed JSON to R2. A MIME that does not parse is kept raw-only; an R2 error throws (Cloudflare retries, the resume re-puts). */
async function storeParsed(env: Env, message: ForwardableEmailMessage, id: string, expires: string): Promise<Stored> {
  const raw = await bufferRaw(message);
  const rawKey = `inbound/${id}.eml`;
  await env.R2.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" }, customMetadata: { expires_at: expires, inbound_id: id } });
  const out: Stored = { rawKey, parsedKey: null, parsed: null, attachments: [], attachmentsDropped: 0, auth: null, parseError: null };
  let m: Awaited<ReturnType<typeof parser.parse>>;
  try { m = await parser.parse(raw); } catch (e) { out.parseError = describe(e); return out; }
  const flat = (a: unknown): { address: string; name?: string }[] => {
    const list = Array.isArray(a) ? a : a ? [a] : [];
    const res: { address: string; name?: string }[] = [];
    for (const x of list as { address?: string; name?: string; group?: { address?: string; name?: string }[] }[]) for (const g of x.group ?? [x]) if (g.address) res.push({ address: g.address, name: g.name });
    return res;
  };
  // The strings keep the message's case; the structured form is lowercased and capped.
  const addr = (a: unknown): string[] => flat(a).map((x) => (x.name ? `${x.name} <${x.address}>` : x.address));
  const boxes = (a: unknown): Mailbox[] => flat(a).slice(0, MAX_ADDRS).map((x) => ({ name: x.name ? x.name.slice(0, 255) : null, address: x.address.trim().toLowerCase().slice(0, 320) }));
  const atts = m.attachments.slice(0, MAX_STORED_ATTACHMENTS);
  out.attachmentsDropped = m.attachments.length - atts.length;
  for (const [n, a] of atts.entries()) {
    const bytes = a.content instanceof Uint8Array ? a.content : typeof a.content === "string" ? new TextEncoder().encode(a.content) : new Uint8Array(a.content);
    const r2Key = `inbound/${id}/att/${n}`;
    const contentType = safeContentType(a.mimeType);
    await env.R2.put(r2Key, bytes, { httpMetadata: { contentType }, customMetadata: { expires_at: expires, inbound_id: id } });
    out.attachments.push({ n, filename: a.filename ? [...a.filename].slice(0, 255).join("") : null, content_type: contentType, size: bytes.byteLength, r2_key: r2Key, content_id: a.contentId?.slice(0, 255) ?? null, related: !!a.related });
  }
  out.parsed = {
    text: m.text ?? null, html: m.html ? neuterHtml(m.html) : null, from: addr(m.from)[0] ?? null, to: addr(m.to), cc: addr(m.cc), date: m.date ?? null, message_id: m.messageId ?? null,
    from_addr: boxes(m.from)[0] ?? null, reply_to: boxes(m.replyTo), to_addrs: boxes(m.to), cc_addrs: boxes(m.cc),
    headers: m.headers.map((h) => ({ name: h.originalKey, value: h.value.slice(0, MAX_HEADER_VALUE) })).slice(0, MAX_HEADERS),
    headers_truncated: m.headers.length > MAX_HEADERS || m.headers.some((h) => h.value.length > MAX_HEADER_VALUE),
  };
  out.auth = parseAuthResults(m.headers.filter((h) => h.key === "authentication-results").map((h) => h.value));
  const parsedKey = `inbound/${id}.json`;
  await env.R2.put(parsedKey, JSON.stringify(out.parsed), { httpMetadata: { contentType: "application/json" }, customMetadata: { expires_at: expires, inbound_id: id } });
  out.parsedKey = parsedKey;
  return out;
}

/** The inbound.received payload (§3.7, A20), kept under the inline cap: headers ≤ 8 KB, then html dropped, then text cut. Attachment `url`s are minted per delivery attempt by the consumer; here they are null. */
export const PAYLOAD_BUDGET = 60 * 1024;
export function inboundEventPayload(i: { id: string; received_at: string; domain: string; envelope_from: string; envelope_to: string; subject: string | null; size_bytes: number; auth: Auth; rule: { id: string; name: string } | null; note?: string | null }, parsed: Parsed | null, attachments: AttachmentMeta[]) {
  // Protected headers first (threading, auto-reply, list signals), then the rest in message order until the budget; the
  // flag says whether anything was left out, so a receiver never mistakes a missing In-Reply-To for an absent one.
  const all = parsed?.headers ?? [];
  const protectedSet = new Set(PROTECTED_HEADERS);
  const isProtected = (h: { name: string }) => protectedSet.has(h.name.toLowerCase());
  // Protected headers are outside the budget and always kept; the rest are taken in message order while they fit (one
  // oversized header is skipped, not the ones after it). `headersTruncated` also carries what the parser itself dropped.
  let headers: { name: string; value: string }[] = all.filter(isProtected);
  let hsize = 0; let headersTruncated = parsed?.headers_truncated ?? all.length >= MAX_HEADERS;
  for (const h of all) { if (isProtected(h)) continue; const len = h.name.length + h.value.length + 24; if (hsize + len > HEADERS_BUDGET) { headersTruncated = true; continue; } hsize += len; headers.push(h); }
  const build = (text: string | null, html: string | null, truncated: boolean) => ({
    type: "inbound.received", id: `evt_${i.id}`, created_at: i.received_at, api_version: API_VERSION,
    data: {
      inbound: {
        id: i.id, domain: i.domain, received_at: i.received_at, envelope: { from: i.envelope_from, to: i.envelope_to },
        from: parsed?.from ?? null, to: parsed?.to ?? [], cc: parsed?.cc ?? [], subject: i.subject, message_id: parsed?.message_id ?? null, date: parsed?.date ?? null, size_bytes: i.size_bytes,
        from_addr: parsed?.from_addr ?? null, reply_to: (parsed?.reply_to ?? []).slice(0, addrCap), to_addrs: (parsed?.to_addrs ?? []).slice(0, addrCap), cc_addrs: (parsed?.cc_addrs ?? []).slice(0, addrCap),
        auth: i.auth, rule: i.rule, text, html, truncated, parsed: !!parsed, note: i.note ?? null,
        headers, headers_truncated: headersTruncated,
        attachments: attachments.map((a) => ({ n: a.n, filename: a.filename, content_type: a.content_type, size: a.size, content_id: a.content_id, related: a.related, url: null as string | null })),
      },
    },
  });
  let addrCap = MAX_ADDRS;
  let text = parsed?.text ?? null; let html = parsed?.html ?? null; let truncated = false;
  if (text && text.length > PAYLOAD_TEXT_CAP) { text = text.slice(0, PAYLOAD_TEXT_CAP); truncated = true; }
  let p = build(text, html, truncated);
  if (JSON.stringify(p).length > PAYLOAD_BUDGET && html) { html = null; truncated = true; p = build(text, html, truncated); }
  while (JSON.stringify(p).length > PAYLOAD_BUDGET && text && text.length > 0) { text = text.slice(0, Math.max(0, text.length - Math.ceil(text.length / 4))); truncated = true; p = build(text, html, truncated); }
  // Still over (metadata alone): unprotected headers go, then address lists shrink, then attachment names; the envelope and the attachment list always stay.
  // Protected headers stay even then (each is at most 8 KB; Queues allows 128 KB): a receiver must be able to thread on them.
  if (JSON.stringify(p).length > PAYLOAD_BUDGET && headers.some((h) => !isProtected(h))) { headers = headers.filter(isProtected); headersTruncated = true; truncated = true; p = build(text, html, truncated); }
  // Then the structured address lists shrink.
  if (JSON.stringify(p).length > PAYLOAD_BUDGET && addrCap > 10) { addrCap = 10; truncated = true; p = build(text, html, truncated); }
  if (JSON.stringify(p).length > PAYLOAD_BUDGET) {
    for (const a of p.data.inbound.attachments) { a.filename = a.filename ? [...a.filename].slice(0, 40).join("") : null; a.content_id = null; }
  }
  return p;
}

// ---- detail (dashboard) ---------------------------------------------------------------------------------------------------

export async function loadInbound(env: Env, id: string): Promise<InboundRow> {
  const r = await env.DB.prepare("SELECT * FROM inbound WHERE id = ?1").bind(id).first<InboundRow>();
  if (!r) throw new HttpError(404, "not_found", "No inbound message with that id.");
  return r;
}

const OUTCOME_TEXT: Record<string, (r: InboundRow, extra: { target?: string | null; app?: string | null }) => string> = {
  forwarded: (r, x) => `Forwarded to ${x.target ?? "its destination"}.`,
  stored: (r) => r.reason ? `Stored. ${r.reason}` : "Stored in R2 with its parsed content.",
  webhook_queued: (r, x) => `Stored, then queued for ${x.app ?? "the app"}’s webhook; not acknowledged yet.`,
  webhook_delivered: (r, x) => `Stored, then posted to ${x.app ?? "the app"}’s webhook and acknowledged.`,
  webhook_dead: (r, x) => `Stored; the webhook of ${x.app ?? "the app"} did not accept it within 24 hours (dead). Replay from here when the endpoint is back.`,
  dropped: (r) => r.reason ? `Dropped (${r.reason}).` : "Dropped by the rule.",
  rejected: (r) => `Refused at the door: ${r.reason ?? "rejected"}. The sender's server was told.`,
  forward_failed: (r) => r.reason ?? "The forward failed; the raw message was kept in Store.",
  loop_dropped: (r) => `Dropped as a loop: ${r.reason ?? "the sender is one of Ownsend's bounce addresses"}.`,
  unknown: (r) => `Processing did not finish (${r.reason ?? "no reason recorded"}); whether the message was forwarded is not known.`,
};

export async function inboundDetail(env: Env, id: string) {
  const r = await loadInbound(env, id);
  const [domain, rule, deliveryRows] = await Promise.all([
    r.domain_id ? env.DB.prepare("SELECT id, name FROM domains WHERE id = ?1").bind(r.domain_id).first<{ id: string; name: string }>() : Promise.resolve(null),
    r.rule_id ? env.DB.prepare("SELECT id, name, domain_id, action, action_target, action_app_id FROM rules WHERE id = ?1").bind(r.rule_id).first<{ id: string; name: string; domain_id: string; action: string; action_target: string | null; action_app_id: string | null }>() : Promise.resolve(null),
    env.DB.prepare("SELECT * FROM deliveries WHERE subject_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 200").bind(r.id).all<DeliveryRow>(),
  ]);
  // The app that owns the delivery is the one the message went to; the rule's current app is only a fallback.
  const appId = r.app_id ?? deliveryRows.results[0]?.app_id ?? rule?.action_app_id ?? null;
  const app = appId ? await env.DB.prepare("SELECT id, name FROM apps WHERE id = ?1").bind(appId).first<{ id: string; name: string }>() : null;
  const headers = parse<Record<string, string>>(r.headers_json, {});
  const auth = parse<Auth>(r.auth_json, { spf: "unknown", dkim: "unknown", dmarc: "unknown" });
  const attachments = parse<AttachmentMeta[]>(r.attachments_json, []);
  const now = nowIso();
  const expired = !!r.expires_at && r.expires_at <= now;
  let body: { state: string; text?: string | null; html?: string | null; stored_until?: string | null; reason?: string };
  if (r.parsed_r2_key && !expired) {
    try {
      const o = await env.R2.get(r.parsed_r2_key);
      if (!o) body = { state: "missing", reason: "The stored content is gone from R2." };
      else { const p = (await o.json()) as Parsed; body = { state: "retained", text: cap(p.text), html: cap(p.html), stored_until: r.expires_at }; }
    } catch { body = { state: "unavailable", reason: "R2 did not answer." }; }
  } else if (r.raw_r2_key && !expired) body = { state: "raw_only", stored_until: r.expires_at, reason: r.reason ?? "Stored raw only; the message could not be parsed." };
  else if (expired && (r.raw_r2_key || r.parsed_r2_key)) body = { state: "expired", reason: `Stored content expired on ${r.expires_at}.` };
  else body = { state: "not_stored", reason: r.outcome === "forwarded" ? "This message was forwarded, so Ownsend kept only its metadata." : r.outcome === "dropped" || r.outcome === "loop_dropped" ? "Dropped messages are not stored." : r.outcome === "rejected" ? "Refused messages are not stored." : "Not stored." };
  let kind = r.action ?? (r.outcome === "rejected" || r.outcome === "loop_dropped" ? "none" : rule?.action ?? "drop");
  if (kind === "webhook" && !app) kind = "store"; // the app is gone and nothing was delivered: what remains is the stored message
  const target = r.action === "forward" ? (rule?.action_target ?? (r.reason?.match(/\(([^)]+@[^)]+)\)/)?.[1] ?? null)) : null;
  const state = r.outcome ?? "processing";
  return {
    inbound: {
      id: r.id, received_at: r.created_at, domain: domain ?? { id: r.domain_id, name: r.envelope_to.split("@")[1] ?? "" }, state, from: r.from_header ?? r.envelope_from, to: r.envelope_to, envelope_from: r.envelope_from, subject: r.subject ?? "(no subject)",
      size_bytes: r.size_bytes, rfc_message_id: r.rfc_message_id, stage: r.stage,
      action: { kind, ...(kind === "webhook" ? { app } : {}), ...(target ? { target } : {}) },
      rule: r.rule_id ? (rule ? { id: rule.id, name: rule.name, domain_id: rule.domain_id } : { id: r.rule_id, name: "rule since deleted", domain_id: r.domain_id }) : null,
      auth: { ...auth, source: auth.spf === "unknown" && auth.dkim === "unknown" && auth.dmarc === "unknown" ? "No Authentication-Results from mx.cloudflare.net on this message." : "As evaluated by Cloudflare (first mx.cloudflare.net Authentication-Results)." },
      outcome_detail: state === "processing" ? "Being processed; the outcome is recorded when the handler finishes." : (OUTCOME_TEXT[state] ?? (() => state))(r, { target, app: app?.name ?? null }),
      reason: r.reason, headers: Object.entries(headers).map(([k, v]) => `${k.replace(/(^|-)([a-z])/g, (m) => m.toUpperCase())}: ${v}`).join("\n"),
      body, expires_at: r.expires_at,
      attachments: attachments.map((a) => ({ n: a.n, filename: a.filename, content_type: a.content_type, size: a.size, href: `/app/api/inbound/${r.id}/attachments/${a.n}` })),
      download_href: r.raw_r2_key && !expired ? `/app/api/inbound/${r.id}/raw` : null,
    },
    deliveries: deliveryRows.results.map(deliveryView),
  };
}
const cap = (s: string | null | undefined) => (s === null || s === undefined ? null : s.length > VIEW_BODY_CAP ? `${s.slice(0, VIEW_BODY_CAP)}\n…[truncated]` : s);

/**
 * App-facing read: only a message routed to this app, until its stored content expires. 404 for
 * anything else (another app's message, never stored, expired), never 403: the id alone must not reveal existence.
 */
export async function assertAppInbound(env: Env, id: string, appId: string): Promise<InboundRow> {
  const r = await env.DB.prepare("SELECT * FROM inbound WHERE id = ?1 AND app_id = ?2").bind(id, appId).first<InboundRow>();
  if (!r) throw new HttpError(404, "not_found", "No inbound message with that id.");
  if (r.expires_at && r.expires_at <= nowIso()) throw new HttpError(404, "not_found", "The stored content of this message has expired.");
  return r;
}

export async function publicInbound(env: Env, id: string, appId: string, host: string) {
  const r = await assertAppInbound(env, id, appId);
  const auth = parse<Auth>(r.auth_json, { spf: "unknown", dkim: "unknown", dmarc: "unknown" });
  const attachments = parse<AttachmentMeta[]>(r.attachments_json, []);
  let parsed: Parsed | null = null; let note = r.reason ?? null;
  if (r.parsed_r2_key) {
    const o = await env.R2.get(r.parsed_r2_key);
    if (o) parsed = (await o.json()) as Parsed;
    else note = "The stored content is gone from R2; only the metadata remains.";
  }
  const base = `https://${host}`;
  const rule = r.rule_id ? await env.DB.prepare("SELECT id, name FROM rules WHERE id = ?1").bind(r.rule_id).first<{ id: string; name: string }>() : null;
  return {
    object: "inbound", id: r.id, domain: r.envelope_to.split("@")[1] ?? "", received_at: r.created_at, state: r.outcome ?? "processing",
    envelope: { from: r.envelope_from, to: r.envelope_to },
    from: parsed?.from ?? r.from_header ?? null, to: parsed?.to ?? [], cc: parsed?.cc ?? [], subject: r.subject, message_id: parsed?.message_id ?? r.rfc_message_id, date: parsed?.date ?? null, size_bytes: r.size_bytes,
    from_addr: parsed?.from_addr ?? null, reply_to: parsed?.reply_to ?? [], to_addrs: parsed?.to_addrs ?? [], cc_addrs: parsed?.cc_addrs ?? [],
    auth, rule: rule ? { id: rule.id, name: rule.name } : r.rule_id ? { id: r.rule_id, name: null } : null,
    parsed: !!parsed, note,
    text: parsed?.text ?? null, html: parsed?.html ?? null,
    headers: parsed?.headers ?? [], headers_truncated: parsed?.headers_truncated ?? (parsed?.headers?.length ?? 0) >= MAX_HEADERS,
    attachments: attachments.map((a) => ({ n: a.n, filename: a.filename, content_type: a.content_type, size: a.size, content_id: a.content_id, related: a.related, url: `${base}/api/inbound/${r.id}/attachments/${a.n}` })),
    raw_url: r.raw_r2_key ? `${base}/api/inbound/${r.id}/raw` : null,
    expires_at: r.expires_at,
  };
}

/**
 * this app's inbound messages, so an app without a webhook can collect its mail. Listed while their stored
 * content lasts (as GET /api/inbound/{id}). Ordered by app_seq, the order in which they became the app's:
 * - no cursor, or `before`: newest first, `next_before` for the next page;
 * - `after`: oldest first from just after the cursor, `next_after` for the next page. A poller keeps the last
 *   `next_after` (with nothing new, the cursor it sent) and sees each message once; `after=ic_0` starts from the oldest.
 * A cursor is a value from `next_before` / `next_after` / `cursor`, or an inbound id of this app.
 */
export async function listAppInbound(env: Env, appId: string, q: { limit?: unknown; before?: unknown; after?: unknown }) {
  const limit = q.limit === undefined || q.limit === null || q.limit === "" ? 20 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, "invalid_parameter", "limit must be an integer from 1 to 100.");
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (given(q.before) && given(q.after)) throw new HttpError(400, "invalid_parameter", "Give before or after, not both.");
  const which = given(q.after) ? "after" : given(q.before) ? "before" : null;
  let seq: number | null = null;
  if (which) seq = await cursorSeq(env, appId, q[which], which);
  const now = nowIso();
  const live = "app_id = ?1 AND (expires_at IS NULL OR expires_at > ?2)";
  const rows = (which === "after"
    ? env.DB.prepare(`SELECT * FROM inbound WHERE ${live} AND app_seq > ?3 ORDER BY app_seq ASC LIMIT ?4`).bind(appId, now, seq, limit + 1)
    : env.DB.prepare(`SELECT * FROM inbound WHERE ${live} AND (?3 IS NULL OR app_seq < ?3) ORDER BY app_seq DESC LIMIT ?4`).bind(appId, now, seq, limit + 1));
  const res = (await rows.all<InboundRow>()).results;
  const page = res.slice(0, limit);
  const hasMore = res.length > limit;
  const last = page[page.length - 1];
  const data = page.map((r) => ({
    object: "inbound", id: r.id, cursor: inboundCursor(r.app_seq!), received_at: r.created_at, state: r.outcome ?? "processing",
    domain: r.envelope_to.split("@")[1] ?? "", envelope: { from: r.envelope_from, to: r.envelope_to }, from: r.from_header ?? r.envelope_from, subject: r.subject,
    size_bytes: r.size_bytes, attachments: parse<AttachmentMeta[]>(r.attachments_json, []).length, expires_at: r.expires_at,
  }));
  if (which === "after") {
    // Nothing new: hand the cursor back, so a poller can always store next_after as is.
    return { object: "list", data, has_more: hasMore, next_after: last ? inboundCursor(last.app_seq!) : inboundCursor(seq!) };
  }
  return { object: "list", data, has_more: hasMore, next_before: hasMore && last ? inboundCursor(last.app_seq!) : null };
}
const inboundCursor = (seq: number) => `ic_${seq}`;
async function cursorSeq(env: Env, appId: string, v: unknown, name: string): Promise<number> {
  const bad = () => new HttpError(400, "invalid_parameter", `${name} must be a cursor this API returned (ic_…) or an inbound id of this app.`);
  if (typeof v !== "string") throw bad();
  const m = /^ic_(\d{1,15})$/.exec(v);
  if (m) return Number(m[1]);
  if (!/^in_[0-9A-Z]{26}$/.test(v)) throw bad();
  const r = await env.DB.prepare("SELECT app_seq FROM inbound WHERE id = ?1 AND app_id = ?2").bind(v, appId).first<{ app_seq: number | null }>();
  if (!r || r.app_seq === null) throw new HttpError(400, "invalid_parameter", `${name}: no inbound message of this app has that id (it may have expired and been removed; use the ic_… cursor instead).`);
  return r.app_seq;
}

/** The raw message for download (owner) or an attachment by index; 404 when not stored or expired. */
export async function inboundObject(env: Env, id: string, what: { raw: true } | { attachment: number }): Promise<{ body: ReadableStream; contentType: string; filename: string; size: number }> {
  const r = await loadInbound(env, id);
  if (r.expires_at && r.expires_at <= nowIso()) throw new HttpError(404, "not_found", "The stored content of this message has expired.");
  let key: string | null; let contentType: string; let filename: string;
  if ("raw" in what) { key = r.raw_r2_key; contentType = "message/rfc822"; filename = `${r.id}.eml`; }
  else {
    const a = parse<AttachmentMeta[]>(r.attachments_json, []).find((x) => x.n === what.attachment);
    if (!a) throw new HttpError(404, "not_found", "No such attachment.");
    key = a.r2_key; contentType = safeContentType(a.content_type); filename = a.filename ?? `attachment-${a.n}`;
  }
  if (!key) throw new HttpError(404, "not_found", "This message was not stored.");
  const o = await env.R2.get(key);
  if (!o) throw new HttpError(404, "not_found", "The stored object is gone.");
  return { body: o.body, contentType, filename, size: o.size };
}
