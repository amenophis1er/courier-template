// Copy rules from 05 §1: relative time in lists with absolute UTC on hover; ids monospace, truncated in the
// middle; identifiers made readable ("bounced_hard" → "Bounced (hard)"); tabular numbers with thousands
// separators; "—" for no data or a zero denominator.

const pad = (n) => String(n).padStart(2, "0");

/** 2026-12-06 05:41:12 UTC */
export function absUtc(iso, { seconds = true } = {}) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return `${base}${seconds ? ":" + pad(d.getUTCSeconds()) : ""} UTC`;
}

/** 05:41 UTC (time of day only; used where the date is obvious) */
export function timeUtc(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "4 min ago", "18 s ago", "2 h ago", "2 d ago"; future: "in 18 h 10 min". */
export function relTime(iso, now = Date.now()) {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return String(iso);
  const diff = now - t;
  const ago = diff >= 0;
  const s = Math.round(Math.abs(diff) / 1000);
  let out;
  if (s < 45) out = `${s} s`;
  else if (s < 3600) out = `${Math.round(s / 60)} min`;
  else if (s < 86400) {
    const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
    out = m && h < 6 ? `${h} h ${m} min` : `${h} h`;
  } else out = `${Math.round(s / 86400)} d`;
  return ago ? `${out} ago` : `in ${out}`;
}

/** Duration between two times as "38 min", "1 h 55 min", "2 d". */
export function duration(fromIso, toIso = new Date().toISOString()) {
  const s = Math.max(0, Math.round((new Date(toIso) - new Date(fromIso)) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return m ? `${h} h ${m} min` : `${h} h`; }
  return `${Math.round(s / 86400)} d`;
}

export const isStale = (iso, ms = 3_600_000) => !iso || Date.now() - new Date(iso).getTime() > ms;

/** Tabular integer with thousands separators; "—" for null/undefined. */
export function num(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return Number(n).toLocaleString("en-US");
}

/** Rate as "95.2 %" or "—" when the denominator is zero. */
export function rate(part, whole) {
  if (!whole) return "—";
  return `${((part / whole) * 100).toFixed(1).replace(/\.0$/, "")} %`;
}

/** 62 KB, 3.4 MB, 1.2 GB (SI-ish, one decimal above KB). */
export function bytes(n) {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1).replace(/\.0$/, "")} MB`;
  return `${(n / 1024 ** 3).toFixed(1).replace(/\.0$/, "")} GB`;
}

/** Middle truncation: "em_01JEXK3VQ7ZD" → "em_01J…3VQ7ZD" (keep = chars kept on each side). */
export function middle(s, keep = 6) {
  s = String(s ?? "");
  if (s.length <= keep * 2 + 1) return s;
  return `${s.slice(0, keep)}…${s.slice(-keep)}`;
}

/** Address truncation for dense tables: "receipts@mail.example.com" → "receipts…ample.com". */
export function addrShort(s, max = 18) {
  s = String(s ?? "");
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2), tail = Math.floor((max - 1) / 2);
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

/** Spec identifier → readable word. Parentheses for the qualifier after the first underscore when it is a known modifier. */
const READABLE = {
  bounced_hard: "Bounced (hard)", bounced_soft: "Bounced (soft)", webhook_delivered: "Webhook delivered", webhook_queued: "Webhook queued",
  webhook_dead: "Webhook dead", forward_failed: "Forward failed", loop_dropped: "Loop dropped", records_added: "Records added",
  dns_ready: "DNS ready", drop_set: "Drop set", drop_confirmed: "Drop confirmed", forward_owner: "Forward to owner",
  at_risk: "At risk", bounce_rate: "Bounce rate", domain_failed: "Domain failed", quota_daily: "Daily quota", allowance_monthly: "Monthly allowance",
  token_failed: "Token failed", events_silent: "Events silent", db_size: "Database size", courier_probe: "courier_probe",
};
export function readable(id) {
  if (id === null || id === undefined || id === "") return "—";
  const s = String(id);
  if (READABLE[s]) return READABLE[s];
  const words = s.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Display name + address → "Billing <receipts@mail.example.com>" is already how the API stores it; split for tables. */
export function addressOnly(from) {
  const m = /<([^>]+)>/.exec(from ?? "");
  return m ? m[1] : (from ?? "");
}

/** "3 delivered · 1 bounced · 1 awaiting" from recipient rows (problem-first order is the caller's). */
export function summarize(counts) {
  return Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(" · ") || "—";
}

export const plural = (n, word, pl = word + "s") => `${num(n)} ${n === 1 ? word : pl}`;

/** Encode a query object into ?a=b&c=d, dropping empty values; arrays join with commas. */
export function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) continue;
    sp.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/**
 * Only hrefs the dashboard may follow: same-origin paths under /app and https: URLs. Anything else (javascript:,
 * data:, protocol-relative, other paths) becomes "#". Use it wherever a server-provided value lands in `href`.
 */
export function safeHref(u) {
  const s = String(u ?? "").trim();
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return "#";
  if (/^\/app(?:[/?#]|$)/.test(s) && !s.startsWith("/app//") && !s.includes("\\")) return s;
  try { const url = new URL(s); if (url.protocol === "https:") return url.href; } catch { /* not a URL */ }
  return "#";
}
