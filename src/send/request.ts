import { HttpError } from "../http";
import { parseAddress } from "../validate";
import { sha256Hex, fromBase64 } from "../crypto";
import { parseWhen } from "./when";

/**
 * `POST /api/emails` wire format (spec §5.1, rule 6): Resend's fields, validated here into a normalized request.
 * Every failure is 422 `validation_error` naming the field; malformed JSON is 400 `invalid_parameter` (handled by the caller).
 */
export const MAX_RECIPIENTS = 50;
export const MAX_ATTACHMENTS = 32;
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
export const MAX_SUBJECT_BYTES = 998;
export const MAX_HEADER_VALUE_BYTES = 2048;
export const MAX_HEADER_NAME_BYTES = 100;
export const MAX_HEADERS_BYTES = 16 * 1024;
export const MAX_NON_X_HEADERS = 20;
export const MAX_TAGS = 10;
export const MAX_TAG_BYTES = 256;
/** Scheduled sends: up to 30 days ahead, as on Resend; a time up to a minute past is read as "now" (clock skew). */
export const MAX_SCHEDULE_MS = 30 * 86_400_000;
export const SCHEDULE_PAST_GRACE_MS = 60_000;

/** Cloudflare's allowlist (Email headers reference, 30 Nov 2026) plus `X-*`; `X-Courier-*` is reserved (rule 6). */
export const HEADER_ALLOWLIST = new Set([
  "in-reply-to", "references", "thread-index", "thread-topic",
  "list-unsubscribe", "list-unsubscribe-post", "list-id", "list-archive", "list-help", "list-owner", "list-post", "list-subscribe", "precedence",
  "auto-submitted", "content-language", "keywords", "comments", "importance", "priority", "sensitivity", "organization",
  "require-recipient-valid-since", "expires", "reply-by", "archived-at", "otp-token",
]);
const API_FIELD_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "reply-to"]);
const KNOWN_FIELDS = new Set(["from", "to", "cc", "bcc", "reply_to", "subject", "html", "text", "headers", "attachments", "tags", "scheduled_at"]);

export interface Addr { name: string | null; address: string; norm: string; domain: string }
export interface Attachment { filename: string; content: string | null; path: string | null; content_type: string | null; content_id: string | null; size: number }
export interface SendRequest {
  from: Addr; to: Addr[]; cc: Addr[]; bcc: Addr[]; reply_to: Addr | null; subject: string; html: string | null; text: string | null;
  headers: Record<string, string>; attachments: Attachment[]; tags: { name: string; value: string }[]; fingerprint: string; approx_bytes: number;
  /** As written by the caller until prepareSend reads it; from then on when the email is due (ISO, UTC). Null: sent at once. */
  scheduled_at: string | null;
  /** The template and version this email was rendered from, or null. */
  template?: { template_id: string; version_id: string } | null;
}

const bad = (field: string, why: string) => new HttpError(422, "validation_error", `${field} ${why}.`);
const te = new TextEncoder();
const bytes = (s: string) => te.encode(s).length;

/** `fingerprintOf`: the body as the caller sent it, when `body` is a template rendered from it (a republish must not change it). */
export async function parseSendRequest(body: Record<string, unknown>, fingerprintOf: Record<string, unknown> = body): Promise<SendRequest> {
  for (const k of Object.keys(body)) if (!KNOWN_FIELDS.has(k)) throw bad(k, "is not a field of this API (see the compatibility contract)");
  // Kept as written here, and read (into an ISO time, checked against the window) only after the idempotency lookup, in
  // prepareSend: what "tomorrow" or an absolute time means changes with the clock, and a retry must replay its first answer.
  if (body.scheduled_at !== undefined && body.scheduled_at !== null && (typeof body.scheduled_at !== "string" || !body.scheduled_at.trim())) throw bad("scheduled_at", "must be an ISO 8601 date or a time in words, such as \"in 1 min\" or \"tomorrow at 9am UTC\"");
  const scheduled_at = (body.scheduled_at as string | null | undefined) ?? null;

  const from = addr(body.from, "from");
  if (!from) throw bad("from", "is required");
  const to = addrList(body.to, "to");
  if (!to.length) throw bad("to", "must name at least one recipient");
  const cc = addrList(body.cc, "cc");
  const bcc = addrList(body.bcc, "bcc");
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw bad("to, cc and bcc", `together must name at most ${MAX_RECIPIENTS} recipients`);

  let reply_to: Addr | null = null;
  if (body.reply_to !== undefined && body.reply_to !== null) {
    const list = Array.isArray(body.reply_to) ? body.reply_to : [body.reply_to];
    if (list.length > 1) throw bad("reply_to", "accepts one address only on Ownsend (see the compatibility contract)");
    if (list.length === 1) reply_to = addr(list[0], "reply_to");
  }

  if (typeof body.subject !== "string" || !body.subject.trim()) throw bad("subject", "is required");
  if (bytes(body.subject) > MAX_SUBJECT_BYTES) throw bad("subject", `must be at most ${MAX_SUBJECT_BYTES} bytes`);
  if (/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(body.subject)) throw bad("subject", "must not contain line breaks or control characters");
  const subject = body.subject;

  const html = optString(body.html, "html");
  const text = optString(body.text, "text");
  if (html === null && text === null) throw bad("html or text", "is required: at least one body part");

  const headers = parseHeaders(body.headers);
  const attachments = parseAttachments(body.attachments);
  const tags = parseTags(body.tags);

  const approx_bytes = bytes(subject) + bytes(html ?? "") + bytes(text ?? "") + Object.entries(headers).reduce((n, [k, v]) => n + bytes(k) + bytes(v) + 4, 0)
    + attachments.reduce((n, a) => n + Math.ceil(a.size * 4 / 3) + 256, 0) + 2048;
  if (approx_bytes > MAX_MESSAGE_BYTES) throw bad("message", `exceeds ${MAX_MESSAGE_BYTES} bytes including attachments`);

  const fingerprint = await sha256Hex(canonical(fingerprintOf));
  return { from, to, cc, bcc, reply_to, subject, html, text, headers, attachments, tags, fingerprint, approx_bytes, scheduled_at };
}

function addr(v: unknown, field: string): Addr | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(field, "must be a string");
  const p = parseAddress(v);
  if (!p) throw bad(field, `is not a valid address: ${v.slice(0, 80)}`);
  return { name: p.name, address: p.address, norm: p.address.toLowerCase(), domain: p.domain };
}

function addrList(v: unknown, field: string): Addr[] {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => { const a = addr(x, field); if (!a) throw bad(field, "has an empty entry"); return a; });
}

function optString(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(field, "must be a string");
  return v;
}

function parseHeaders(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw bad("headers", "must be an object of header name to value");
  const out: Record<string, string> = {};
  let nonX = 0, total = 0;
  for (const [name, value] of Object.entries(v as Record<string, unknown>)) {
    const lower = name.toLowerCase();
    if (typeof value !== "string") throw bad(`headers.${name}`, "must be a string");
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || bytes(name) > MAX_HEADER_NAME_BYTES || /^x-$/i.test(name)) throw bad(`headers.${name}`, "is not a valid header name");
    if (/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw bad(`headers.${name}`, "must not contain line breaks or control characters");
    if (!value.trim()) throw bad(`headers.${name}`, "must not be empty");
    if (bytes(value) > MAX_HEADER_VALUE_BYTES) throw bad(`headers.${name}`, `must be at most ${MAX_HEADER_VALUE_BYTES} bytes`);
    if (lower.startsWith("x-courier-")) throw bad(`headers.${name}`, "is reserved: Ownsend sets X-Courier-* headers");
    if (API_FIELD_HEADERS.has(lower)) throw bad(`headers.${name}`, "must be set with its own field, not a header");
    if (!lower.startsWith("x-")) {
      if (!HEADER_ALLOWLIST.has(lower)) throw bad(`headers.${name}`, "is not on Cloudflare's header allowlist");
      nonX++;
    }
    if (Object.keys(out).some((k) => k.toLowerCase() === lower)) throw bad(`headers.${name}`, "is given twice");
    total += bytes(name) + bytes(value) + 4;
    out[name] = value;
  }
  if (nonX > MAX_NON_X_HEADERS) throw bad("headers", `must have at most ${MAX_NON_X_HEADERS} non-X headers`);
  if (total > MAX_HEADERS_BYTES) throw bad("headers", `together must be at most ${MAX_HEADERS_BYTES} bytes`);
  return out;
}

function parseAttachments(v: unknown): Attachment[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad("attachments", "must be a list");
  if (v.length > MAX_ATTACHMENTS) throw bad("attachments", `must have at most ${MAX_ATTACHMENTS} entries`);
  return v.map((raw, i) => {
    const f = `attachments[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad(f, "must be an object");
    const a = raw as Record<string, unknown>;
    for (const k of Object.keys(a)) if (!["filename", "content", "path", "content_type", "content_id"].includes(k)) throw bad(`${f}.${k}`, "is not a field of an attachment");
    if (typeof a.filename !== "string" || !a.filename.trim() || a.filename.length > 255 || /[\r\n\u0000-\u001f"\\/]/.test(a.filename)) throw bad(`${f}.filename`, "is required and must be a plain file name");
    const hasContent = a.content !== undefined && a.content !== null;
    const hasPath = a.path !== undefined && a.path !== null;
    if (hasContent === hasPath) throw bad(f, "needs exactly one of content (base64) or path (https URL)");
    let size = 0;
    let content: string | null = null;
    if (hasContent) {
      if (typeof a.content !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(a.content.replace(/\s+/g, ""))) throw bad(`${f}.content`, "must be base64");
      content = a.content.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
      try { size = fromBase64(content).length; } catch { throw bad(`${f}.content`, "must be base64"); }
    }
    if (hasPath && typeof a.path !== "string") throw bad(`${f}.path`, "must be a URL string");
    const content_type = a.content_type === undefined || a.content_type === null ? null : String(a.content_type);
    if (content_type !== null && !/^[\w.+-]+\/[\w.+-]+$/.test(content_type)) throw bad(`${f}.content_type`, "must be a MIME type");
    const content_id = a.content_id === undefined || a.content_id === null ? null : String(a.content_id);
    if (content_id !== null && !/^[^\s<>@]+(@[^\s<>@]+)?$/.test(content_id)) throw bad(`${f}.content_id`, "is not a valid Content-ID");
    return { filename: a.filename.trim(), content, path: hasPath ? (a.path as string) : null, content_type, content_id, size };
  });
}

function parseTags(v: unknown): { name: string; value: string }[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad("tags", "must be a list");
  if (v.length > MAX_TAGS) throw bad("tags", `must have at most ${MAX_TAGS} entries`);
  return v.map((t, i) => {
    if (!t || typeof t !== "object" || Array.isArray(t)) throw bad(`tags[${i}]`, "must be {name, value} strings");
    const o = t as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== "name" && k !== "value") throw bad(`tags[${i}].${k}`, "is not a field of a tag");
    if (typeof o.name !== "string" || typeof o.value !== "string" || !o.name) throw bad(`tags[${i}]`, "must be {name, value} strings");
    if (bytes(o.name) > MAX_TAG_BYTES || bytes(o.value) > MAX_TAG_BYTES) throw bad(`tags[${i}]`, `name and value must be at most ${MAX_TAG_BYTES} bytes each`);
    return { name: o.name, value: o.value };
  });
}

/**
 * `scheduled_at`: ISO 8601 or plain English (see when.ts), at most 30 days ahead. A time already past by more than a minute
 * is refused; one within the minute is sent at once.
 */
export function scheduledAt(v: unknown, now: Date = new Date()): string | null {
  const at = readScheduledAt(v, now);
  return at === null ? null : scheduleWindow(at, now);
}

/** `scheduled_at` read into an ISO instant (null when absent); 422 when it cannot be read. */
export function readScheduledAt(v: unknown, now: Date = new Date()): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !v.trim()) throw bad("scheduled_at", "must be an ISO 8601 date or a time in words, such as \"in 1 min\" or \"tomorrow at 9am UTC\"");
  const at = parseWhen(v, now);
  if (!at || !Number.isFinite(at.getTime())) throw bad("scheduled_at", `could not be read: "${v.slice(0, 100)}". Use ISO 8601 (2026-08-05T11:52:01Z) or words such as "in 10 min", "tomorrow at 9am" or "Friday at 3pm ET"; times without a zone are UTC, and a local time that a daylight-saving change skips or repeats needs an offset`);
  return at.toISOString();
}

/** The window: not more than a minute past (within it: now), at most 30 days ahead. */
export function scheduleWindow(iso: string, now: Date = new Date()): string {
  const ms = Date.parse(iso) - now.getTime();
  if (ms < -SCHEDULE_PAST_GRACE_MS) throw bad("scheduled_at", `is in the past (${iso})`);
  if (ms > MAX_SCHEDULE_MS) throw bad("scheduled_at", `is more than 30 days ahead (${iso})`);
  return ms < 0 ? now.toISOString() : iso;
}

/** Deterministic JSON for fingerprints: object keys sorted recursively. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
