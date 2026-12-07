// GET|PATCH /api/settings, POST /api/settings/token/test, GET /api/alerts, POST /api/alerts/:id/ack, GET /api/jobs, GET /api/dead-letters (04 §10)
import { ago, ahead, MIN, H, D, APPS, DOMAINS, notFound } from "./_shared.js";

const settings = {
  owner: { email: "owner@example.com", sub: "9c2d1e0f-3a4b-4c5d-8e9f-0a1b2c3d4e5f", team: "example.cloudflareaccess.com", set_at: ago(40 * D) },
  token: { fingerprint: "sha256:7f2c9a3e4b1d4f0a9c3e1d2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d", last_tested_at: ago(2 * H), permissions: [
    { name: "Email Sending: Read", ok: true }, { name: "Email Sending: Edit", ok: true }, { name: "Email Routing: Edit", ok: true }, { name: "DNS: Edit", ok: true },
    { name: "Account Analytics: Read", ok: false, effect: "reconciliation falls back to events only" },
  ] },
  kill_switch: { on: false, reason: null, set_at: null },
  retention: { metadata_days: 90, bodies_days: 7, inbound_days: 30, inbound_size_cap_mb: 25, db_size_bytes: 1.2 * 1024 ** 3 },
  alerts: { bounce_rate_pct: 5, min_recipients_per_hour: 50, cooldown_hours: 6, quota_pct: 80, send_to: "owner@example.com" },
  about: { version: "1.0.0", releases_url: "https://github.com/amenophis1er/courier/releases", contract_url: "/app/contract" },
};
const alerts = [
  { id: "al_01JEXKALQUOTA0000001", kind: "quota_daily", scope: "account", text: "Daily quota 82 % used", opened_at: ago(50 * MIN), state: "open", acknowledged_at: null, resolved_at: null, link: "/app/settings#alerts", link_label: "Settings › Alerts" },
  { id: "al_01JEXKALBOUNCE000002", kind: "bounce_rate", scope: "Alerts", text: "Bounce rate over 5 % for Alerts", opened_at: ago(3 * H), state: "open", acknowledged_at: ago(2 * H + 40 * MIN), resolved_at: null, link: `/app/apps/${APPS[2].id}`, link_label: "App detail" },
  { id: "al_01JEXKALDOMAIN000003", kind: "domain_failed", scope: DOMAINS[2].name, text: "inbound.example.net stopped at Set catch-all", opened_at: ago(5 * H), state: "open", acknowledged_at: null, resolved_at: null, link: `/app/domains/${DOMAINS[2].id}/add`, link_label: "Resume" },
  { id: "al_01JEXKALSILENT000004", kind: "events_silent", scope: DOMAINS[1].name, text: "No events from notify.example.org for 24 h", opened_at: ago(8 * H), state: "open", acknowledged_at: null, resolved_at: null, link: `/app/domains/${DOMAINS[1].id}`, link_label: "Domain detail" },
  { id: "al_01JEXKALRESOLVED00005", kind: "bounce_rate", scope: "Billing", text: "Bounce rate over 5 % for Billing", opened_at: ago(3 * D), state: "resolved", acknowledged_at: ago(3 * D + 10 * MIN), resolved_at: ago(2 * D + 20 * H), link: `/app/apps/${APPS[0].id}`, link_label: "App detail" },
];

export async function handle(method, path, params, body) {
  if (path === "/api/alerts") return { alerts, generated_at: new Date().toISOString() };
  if (path.startsWith("/api/alerts/") && path.endsWith("/ack")) {
    const a = alerts.find((x) => x.id === params.id);
    if (!a) throw notFound("Alert");
    a.acknowledged_at = new Date().toISOString();
    return { alert: a };
  }
  if (path === "/api/jobs") return { jobs: [
    { name: "reconcile", last_run_at: ago(4 * MIN), last_ok_at: ago(4 * MIN), last_error: null, lease: null },
    { name: "retention", last_run_at: ago(2 * H), last_ok_at: ago(2 * H), last_error: null, lease: null },
    { name: "alerts", last_run_at: ago(1 * MIN), last_ok_at: ago(1 * MIN), last_error: null, lease: null },
    { name: "account_snapshot", last_run_at: ago(6 * MIN), last_ok_at: ago(6 * MIN), last_error: null, lease: null },
    { name: "webhook_retry", last_run_at: ago(30e3), last_ok_at: ago(12 * MIN), last_error: "Alerts endpoint: 503 after 10 s", lease: ahead(50e3) },
  ], queue: { dead_letters: 2, orphan_events: 3, outbox_backlog: 1 } };
  if (path === "/api/dead-letters") return { dead_letters: [
    { id: "dlq_01JEXKDLQ0000001", queue: "events", at: ago(6 * H), error: "unknown message id 9d8c…", body_excerpt: "{\"type\":\"email.delivered\",\"message_id\":\"9d8c7b6a…\"}" },
    { id: "dlq_01JEXKDLQ0000002", queue: "inbound", at: ago(1 * D), error: "R2 put failed: 503", body_excerpt: "{\"inbound_id\":\"in_01JEXK001006INB\"}" },
  ] };
  if (path.endsWith("/token/test")) { settings.token.last_tested_at = new Date().toISOString(); return { token: settings.token }; }
  if (method === "PATCH") {
    for (const [k, v] of Object.entries(body)) if (settings[k] && typeof v === "object") Object.assign(settings[k], v);
    if (body.kill_switch) settings.kill_switch.set_at = new Date().toISOString();
    return { settings };
  }
  return { settings };
}
