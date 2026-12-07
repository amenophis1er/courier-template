// Shared sample vocabulary for fixtures. Times are relative to "now" so relative stamps read naturally.
import { ApiError } from "../api.js";

export const now = Date.now();
export const ago = (ms) => new Date(now - ms).toISOString();
export const ahead = (ms) => new Date(now + ms).toISOString();
export const MIN = 60e3;
export const H = 3600e3;
export const D = 86400e3;

export const APPS = [
  { id: "app_01JEXK2M4Q7BILLING0001", name: "Billing", state: "active", webhook_state: "active" },
  { id: "app_01JEXK2M4Q7SIGNUPS0002", name: "Signups", state: "active", webhook_state: "off" },
  { id: "app_01JEXK2M4Q7ALERTS00003", name: "Alerts", state: "paused", webhook_state: "failing" },
  { id: "app_01JEXK2M4Q7COURIER0000", name: "courier", state: "active", webhook_state: "off", is_system: true },
];
export const DOMAINS = [
  { id: "dom_01JEXK1A2B3MAILEX00001", name: "mail.example.com", zone: "example.com", sending: "verified", receiving: "enabled", onboarding: "done" },
  { id: "dom_01JEXK1A2B3NOTIFY00002", name: "notify.example.org", zone: "example.org", sending: "pending", receiving: "off", onboarding: "dns_ready", pending_reason: "DKIM record not found yet" },
  { id: "dom_01JEXK1A2B3INBOUND0003", name: "inbound.example.net", zone: "example.net", sending: "verified", receiving: "degraded", onboarding: "failed", failed_error: "Cloudflare: 1003 Could not set catch-all rule" },
];

export const notFound = (what) => new ApiError(404, "not_found", `${what} was not found.`, "req_fixture_404");
export const conflict = (name, msg) => new ApiError(409, name, msg, "req_fixture_409");

/** Keyset paging helper: rows sorted newest first, cursor = index into the sorted list. */
export function page(rows, query, limit = 50) {
  const start = query.cursor ? Number(query.cursor) : 0;
  const slice = rows.slice(start, start + limit);
  const next = start + limit < rows.length ? String(start + limit) : null;
  return { rows: slice, next_cursor: next };
}
