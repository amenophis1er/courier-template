/**
 * One transition function for recipient status (spec §3.5), used by the send response (CR-5), the event consumer and
 * reconciliation (CR-6). Evidence = {status, terminal, at, reason, source}.
 */
export type RecipientStatus = "accepted" | "sent" | "delivered" | "deferred" | "bounced_soft" | "bounced_hard" | "failed" | "rejected" | "suppressed" | "complained" | "unknown";

export const RANK: Record<RecipientStatus, number> = {
  accepted: 0, sent: 1, deferred: 2, unknown: 2, bounced_soft: 3, delivered: 5, rejected: 6, suppressed: 6, failed: 6, bounced_hard: 6, complained: 7,
};

export interface RecipientState { status: RecipientStatus; terminal: boolean; rank: number; last_event_at: string | null; stale: boolean; reason: string | null; next_check_at: string | null }
export interface Evidence { status: RecipientStatus; terminal: boolean; at: string; reason?: string | null; source: "response" | "event" | "reconciliation" | "manual" }

export const RECHECK_MS = 2 * 60 * 60_000;

/** Returns the new state, or null when the evidence is ignored. */
export function apply(r: RecipientState, e: Evidence): RecipientState | null {
  const rank = RANK[e.status];
  const applies = !r.terminal || (e.terminal && rank > r.rank) || e.status === "complained";
  if (!applies) return null;
  // Older, non-terminal evidence never overwrites newer evidence.
  if (!e.terminal && r.last_event_at && e.at < r.last_event_at) return null;
  return {
    status: e.status,
    terminal: e.terminal,
    rank,
    last_event_at: e.at,
    stale: false,
    reason: e.reason ?? null,
    next_check_at: e.terminal ? null : new Date(new Date(e.at).getTime() + RECHECK_MS).toISOString(),
  };
}

/** Send-response mapping (spec §3.5): queued → sent, delivered → delivered, permanent_bounces → bounced_hard, suppressed_recipients → suppressed. */
export const RESPONSE_STATUS: Record<"queued" | "delivered" | "permanent_bounces" | "suppressed_recipients", { status: RecipientStatus; terminal: boolean }> = {
  queued: { status: "sent", terminal: false },
  delivered: { status: "delivered", terminal: true },
  permanent_bounces: { status: "bounced_hard", terminal: true },
  suppressed_recipients: { status: "suppressed", terminal: true },
};

/** Webhook event types for notified statuses (spec §3.7); null when a status is not notified. */
export function eventTypeFor(status: RecipientStatus): string | null {
  switch (status) {
    case "sent": return "email.sent";
    case "delivered": return "email.delivered";
    case "deferred": return "email.delivery_delayed";
    case "bounced_soft": case "bounced_hard": return "email.bounced";
    case "complained": return "email.complained";
    case "failed": return "email.failed";
    case "suppressed": return "email.suppressed";
    case "unknown": return "email.unknown";
    default: return null;
  }
}

/** Cloudflare event → evidence (§3.5): the payload decides soft vs hard bounces; `terminal` is Cloudflare's flag when present. */
export function evidenceFromEvent(type: string, terminal: number | null, at: string, payloadJson: string | null): (Evidence & { source: "event"; provider: string | null; delivery_ms: number | null }) | null {
  const t = type.replace(/^cf\.email\.sending\./, "").replace(/^message\./, "");
  let payload: Record<string, Record<string, unknown> | undefined> = {};
  try { payload = payloadJson ? (JSON.parse(payloadJson) as typeof payload) : {}; } catch { payload = {}; }
  let status: RecipientStatus | null = null;
  switch (t) {
    case "delivered": status = "delivered"; break;
    case "deferred": status = "deferred"; break;
    case "failed": status = "failed"; break;
    case "rejected": status = "rejected"; break;
    case "complained": status = "complained"; break;
    case "bounced": status = payload.bounce?.type === "soft" ? "bounced_soft" : "bounced_hard"; break;
    default: return null;
  }
  const d = payload.bounce ?? payload.failure ?? payload.rejection ?? payload.delivery ?? payload.complaint;
  const r = d && (d.reason ?? d.detail ?? d.smtpResponse ?? d.status);
  const isTerminal = terminal === null ? (status === "delivered" || status === "failed" || status === "rejected" || status === "complained" || status === "bounced_hard") : !!terminal;
  const del = payload.delivery;
  return { status, terminal: isTerminal, at, reason: typeof r === "string" ? r.slice(0, 512) : null, source: "event", provider: typeof del?.provider === "string" ? del.provider : null, delivery_ms: typeof del?.deliveryTimeMs === "number" ? del.deliveryTimeMs : null };
}

