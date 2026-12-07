// GET /api/overview, GET /api/account, POST /api/account/refresh (04 §1 Overview)
import { ago, ahead, MIN, H, D, APPS, DOMAINS } from "./_shared.js";

let accountAt = ago(6 * MIN);

export async function handle(method, path) {
  if (path === "/api/account" && method === "GET") return account();
  if (path === "/api/account/refresh") { accountAt = new Date().toISOString(); return account(); }
  return {
    totals: {
      "24h": { attempts: 1240, recipients_charged: 1312, delivered: 1249, bounced: 18, complained: 1, failed_or_unknown: 7, inbound: 212 },
      "30d": { attempts: 36180, recipients_charged: 38402, delivered: 36990, bounced: 402, complained: 9, failed_or_unknown: 61, inbound: 6114 },
      failed_windows: [],
    },
    needs_attention: [
      { kind: "app_paused", chip: ["app", "paused"], text: "Alerts is paused: bounce rate over 5 % in the last hour.", href: `/app/apps/${APPS[2].id}`, destination: "App detail" },
      { kind: "webhook_failing", chip: ["webhook", "failing"], text: "Webhook for Alerts has failed 4 times; next retry in 12 min.", href: `/app/apps/${APPS[2].id}/webhook`, destination: "App detail › Webhook" },
      { kind: "domain_pending", chip: ["sending", "pending"], text: "notify.example.org is pending: DKIM record not found yet.", href: `/app/domains/${DOMAINS[1].id}`, destination: "Domain detail" },
      { kind: "domain_failed", chip: ["onboarding", "failed"], text: "inbound.example.net stopped at Set catch-all. Resume to retry.", href: `/app/domains/${DOMAINS[2].id}/add`, destination: "Resume" },
      { kind: "quota", chip: ["alert", "open"], text: "Daily quota 82 % used; 1,800 of 10,000 recipients left until 00:00 UTC.", href: "/app/settings#alerts", destination: "Settings › Alerts" },
    ],
    recent_failures: [
      { id: "em_01JEXK9W2PBOUNCE0000001", kind: "email", at: ago(4 * MIN), direction: "out", app: "Billing", app_id: APPS[0].id, recipient: "ana@example.com", subject: "Your receipt for order 1042", state: ["recipient", "bounced_hard"], summary: "550 5.1.1 user unknown" },
      { id: "em_01JEXK9W2PCOMPLAIN00002", kind: "email", at: ago(38 * MIN), direction: "out", app: "Signups", app_id: APPS[1].id, recipient: "lee@example.org", subject: "Confirm your address", state: ["recipient", "complained"], summary: "marked as spam" },
      { id: "em_01JEXK9W2PFAILED0000003", kind: "email", at: ago(2 * H), direction: "out", app: "Alerts", app_id: APPS[2].id, recipient: "ops@example.net", subject: "Disk 91 % on node-3", state: ["attempt", "failed"], summary: "Cloudflare 10021 daily quota exceeded" },
      { id: "in_01JEXK9W2PFORWARDFAIL04", kind: "inbound", at: ago(5 * H), direction: "in", app: "inbound.example.net", recipient: "support@inbound.example.net", subject: "Re: invoice", state: ["inbound", "forward_failed"], summary: "destination refused 550" },
      { id: "rj_01JEXK9W2PREJECTED00005", kind: "rejection", at: ago(7 * H), direction: "rejected", app: "Unknown app", recipient: "—", subject: "—", state: ["attempt", "rejected"], summary: "401 invalid_api_key" },
    ],
    last_event_at: ago(2 * MIN),
    generated_at: new Date().toISOString(),
  };
}

function account() {
  return {
    as_of: accountAt,
    quota: { used: 8200, limit: 10000, resets_at: ahead(6 * H) },
    allowance: { used: 182400, limit: 500000, resets_at: ahead(12 * D) },
    reputation: { status: "healthy", thresholds: { bounce_rate: 0.05, complaint_rate: 0.001 }, current: { bounce_rate: 0.014, complaint_rate: 0.0003 } },
    suppressions: 5,
  };
}
