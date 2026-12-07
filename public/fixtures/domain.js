// Domains: GET /api/domains/:id, GET /api/domains/:id/records, POST /api/domains (add, resumable stages),
// POST /api/domains/:id/stage (run next stage), GET|PUT /api/domains/:id/rules, DELETE /api/domains/:id
import { ago, ahead, MIN, H, D, APPS, DOMAINS, notFound, conflict } from "./_shared.js";

export const STAGES = [
  { key: "created", name: "Create domain" }, { key: "records_added", name: "Add DNS records" }, { key: "dns_ready", name: "Verify DNS" },
  { key: "drop_set", name: "Set catch-all" }, { key: "drop_confirmed", name: "Confirm drop" }, { key: "subscribed", name: "Subscribe to events" }, { key: "done", name: "Done" },
];

const state = {
  domains: DOMAINS.map((d) => ({ ...d, created_at: ago(12 * D), events_last_seen: d.sending === "verified" ? ago(3 * MIN) : null, apps_granted: d.sending === "verified" ? 2 : 0, removed_at: null, stage: d.onboarding, failed_error: d.failed_error ?? null })),
  rules: {
    [DOMAINS[0].id]: [
      { id: "rule_01JEXK5A1SUPPORT", name: "support to Billing", match: "exact", local_part: "support", sender_filter: "", max_size_mb: 10, action: "webhook", target: "Billing", target_id: APPS[0].id, enabled: true, hits: 1240, last_hit_at: ago(23 * MIN) },
      { id: "rule_01JEXK5A1RECEIPTS", name: "receipts-* to store", match: "wildcard", local_part: "receipts-*", sender_filter: "@example.org", max_size_mb: 25, action: "store", target: null, enabled: true, hits: 88, last_hit_at: ago(2 * H) },
      { id: "rule_01JEXK5A1NOISE", name: "noise", match: "exact", local_part: "noreply", sender_filter: "", max_size_mb: 25, action: "drop", target: null, enabled: false, hits: 12, last_hit_at: ago(4 * D) },
    ],
  },
  catchall: { [DOMAINS[0].id]: "drop" },
};
let addDraft = null;

function records(name, zone, stage) {
  const added = ["dns_ready", "drop_set", "drop_confirmed", "subscribed", "done"].includes(stage) || stage === "records_added";
  const act = added ? "added" : "add";
  const v = (status, reason) => (stage === "created" ? undefined : { status, reason });
  return [
    { type: "MX", name: `cf-bounce.${name}`, priority: 69, value: "route1.mx.cloudflare.net", existing: null, action: act, verification: v("ready") },
    { type: "MX", name: `cf-bounce.${name}`, priority: 71, value: "route2.mx.cloudflare.net", existing: null, action: act, verification: v("ready") },
    { type: "MX", name: `cf-bounce.${name}`, priority: 83, value: "route3.mx.cloudflare.net", existing: null, action: act, verification: v("ready") },
    { type: "TXT", name: `cf-bounce.${name}`, value: "v=spf1 include:_spf.mx.cloudflare.net ~all", existing: null, action: act, verification: v("ready") },
    { type: "TXT", name: `cf-bounce._domainkey.${name}`, value: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAx7Qf2m1Vq4o2yWmJ3Lk0R8hN2Z9bF0uQz3P6n1T4V5wX8K7cL9dM2eN3fO4gP5hQ6iR7jS8kT9lU0mV1nW2oX3pY4qZ5rA6sB7tC8uD9vE0wF1xG2yH3zI4AJ5BK6CL7DM8EN9FO0GP1HQ2IR3JS4KT5LU6MV7NW8OX9PY0QZ1RA2SB3TC4UD5VE6WF7XG8YH9ZI0aj1bk2cl3dm4en5fo6gp7hq8ir9js0kt1lu2mv3nw4ox5py6qz7ra8sb9tc0ud1ve2wf3xg4yh5zi6AJ7BK8CL9DM0EN1FO2GP3HQ4IR5JS6KT7LU8MV9NW0OX1PY2QZ3RA4SB5TC6UD7VE8WF9XG0YH1ZI2wIDAQAB", existing: null, action: act, verification: v(stage === "dns_ready" && name.startsWith("notify") ? "pending" : "ready", stage === "dns_ready" && name.startsWith("notify") ? "DKIM record not found yet" : undefined) },
    { type: "TXT", name: `_dmarc.${name}`, value: "v=DMARC1; p=reject; rua=mailto:dmarc@" + zone, existing: name === "mail.example.com" ? "v=DMARC1; p=none" : null, action: name === "mail.example.com" ? "differs" : act, verification: v(name === "mail.example.com" ? "ready" : "ready") },
  ];
}

export async function handle(method, path, params, body, query) {
  if (path === "/api/domains" && method === "POST") {
    const name = String(body.name ?? "").trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(name)) throw conflict("invalid_domain", "Enter a host name such as mail.example.com.");
    if (state.domains.find((d) => d.name === name && !d.removed_at)) throw conflict("domain_exists", `${name} is already added.`);
    const zone = name.split(".").slice(-2).join(".");
    if (body.preview) return { name, zone, zone_found: true, records: records(name, zone, "created") };
    const d = { id: `dom_01JEXKNEW${Date.now().toString(36).toUpperCase()}`, name, zone, sending: "pending", receiving: "off", onboarding: "created", stage: "created", created_at: new Date().toISOString(), events_last_seen: null, apps_granted: 0, removed_at: null, failed_error: null, dmarc: body.dmarc ?? "reject" };
    state.domains.push(d);
    addDraft = d;
    return { domain: d, records: records(name, zone, "created") };
  }
  const d = state.domains.find((x) => x.id === params.id);
  if (!d) throw notFound("Domain");
  if (path.endsWith("/stage") && method === "POST") {
    const i = STAGES.findIndex((s) => s.key === d.stage);
    if (d.stage === "failed") { d.stage = "drop_set"; d.failed_error = null; d.onboarding = "drop_set"; }
    else if (i >= 0 && i < STAGES.length - 1) { d.stage = STAGES[i + 1].key; d.onboarding = d.stage; }
    if (d.stage === "done") { d.sending = "verified"; d.receiving = "enabled"; }
    return { domain: d, records: records(d.name, d.zone, d.stage), stages: STAGES };
  }
  if (path.endsWith("/records")) return { records: records(d.name, d.zone, d.stage), stages: STAGES, checked_at: new Date().toISOString() };
  if (path.endsWith("/rules")) {
    if (method === "PUT") {
      state.rules[d.id] = body.rules.map((r, i) => ({ ...r, id: r.id ?? `rule_01JEXKNEW${i}${Date.now().toString(36)}`, hits: r.hits ?? 0, last_hit_at: r.last_hit_at ?? null }));
      if (body.catchall) state.catchall[d.id] = body.catchall;
      return { rules: state.rules[d.id], catchall: state.catchall[d.id] ?? "drop" };
    }
    return { rules: state.rules[d.id] ?? [], catchall: state.catchall[d.id] ?? "drop", destinations: ["owner@example.com", "ops@example.com"], apps: APPS.filter((a) => !a.is_system).map((a) => ({ id: a.id, name: a.name })) };
  }
  if (method === "DELETE") {
    if (d.apps_granted > 0) throw conflict("domain_granted", `${d.name} is granted to ${d.apps_granted} apps. Remove the grants first.`);
    d.removed_at = new Date().toISOString();
    return { domain: d };
  }
  return {
    domain: d, stages: STAGES, records: records(d.name, d.zone, d.stage),
    grants: d.apps_granted ? APPS.slice(0, d.apps_granted).map((a) => ({ id: a.id, name: a.name, default_from_uses_domain: a.name === "Billing" })) : [],
    sending: { verified_at: d.sending === "verified" ? ago(11 * D) : null, last_send_at: d.sending === "verified" ? ago(4 * MIN) : null, sent_24h: 612, delivered_24h: 598, bounced_24h: 9 },
    receiving: { catchall: state.catchall[d.id] ?? "drop", subscription: d.receiving === "enabled" ? "active" : d.receiving === "degraded" ? "missing" : "none", inbound_24h: d.receiving === "enabled" ? 212 : 0 },
    events: { last_seen_at: d.events_last_seen, silent: d.sending === "verified" && !d.events_last_seen },
    failed: d.stage === "failed" ? { key: "drop_set", error: d.failed_error } : null,
  };
}
