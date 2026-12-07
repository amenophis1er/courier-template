// GET /api/log (keyset, filters per 04 §3) and GET /api/rejections/:id
import { ago, MIN, H, D, APPS, DOMAINS, page, notFound } from "./_shared.js";

const subjects = ["Your receipt for order 1042", "Confirm your address", "Password reset", "Disk 91 % on node-3", "Weekly digest", "Invoice 2026-118", "Welcome to the team", "Shipment on its way", "Re: invoice", "Out of office"];
const people = ["ana@example.com", "lee@example.org", "ops@example.net", "sam@example.com", "kim@example.co", "jo@example.io", "pat@example.org"];
const outStates = ["delivered", "delivered", "delivered", "delivered", "sent", "deferred", "bounced_hard", "bounced_soft", "delivered", "complained", "unknown", "suppressed"];
const inStates = ["forwarded", "stored", "webhook_delivered", "webhook_queued", "dropped", "forward_failed", "loop_dropped"];

function build() {
  const rows = [];
  for (let i = 0; i < 160; i++) {
    const at = ago(i * 11 * MIN + (i % 7) * 37e3);
    const r = i % 9;
    if (r === 8) {
      rows.push({ id: `rj_01JEXK${String(1000 + i).padStart(6, "0")}REJ`, kind: "rejection", at, direction: "rejected", app: null, app_id: null, recipient: null, subject: null,
        state: ["attempt", "rejected"], summary: i % 2 ? "401 invalid_api_key" : "403 recipient_not_allowed", reason: i % 2 ? "invalid_api_key" : "recipient_not_allowed", key_prefix: i % 2 ? "cr_live_9f3a2c1d" : "cr_live_7b2e0c44", ip: "203.0.113.42" });
    } else if (r === 6) {
      const st = inStates[i % inStates.length];
      rows.push({ id: `in_01JEXK${String(1000 + i).padStart(6, "0")}INB`, kind: "inbound", at, direction: "in", app: DOMAINS[i % 2 === 0 ? 0 : 2].name, domain_id: DOMAINS[i % 2 === 0 ? 0 : 2].id, recipient: `support@${DOMAINS[i % 2 === 0 ? 0 : 2].name}`, sender: people[i % people.length], subject: subjects[(i + 3) % subjects.length],
        state: ["inbound", st], summary: st === "forward_failed" ? "destination refused 550" : st === "webhook_delivered" ? "Billing · 200 in 180 ms" : st === "forwarded" ? "to owner@example.com" : st === "dropped" ? "rule “noise”" : "" });
    } else {
      const app = APPS[i % 3];
      const st = outStates[i % outStates.length];
      const n = 1 + (i % 4);
      rows.push({ id: `em_01JEXK${String(1000 + i).padStart(6, "0")}VQ7`, kind: "email", at, direction: "out", app: app.name, app_id: app.id, recipient: people[i % people.length], recipients: n, subject: subjects[i % subjects.length],
        state: ["recipient", st], attempt_state: st === "unknown" ? "unknown" : "sent",
        summary: n === 1 ? (st === "bounced_hard" ? "550 5.1.1 user unknown" : st === "deferred" ? "451 4.7.1 try later" : st === "unknown" ? "no response from Cloudflare" : "") : `${n - 1} delivered · 1 ${st.replace("_", " ")}` });
    }
  }
  return rows;
}
const ROWS = build();

export async function handle(method, path, params, body, query) {
  if (path.startsWith("/api/rejections/")) {
    const r = ROWS.find((x) => x.id === params.id) ?? ROWS.find((x) => x.kind === "rejection");
    if (!r) throw notFound("Rejection");
    return { rejection: { ...r, detail: r.reason === "invalid_api_key" ? "No active key matches this prefix." : "ops@example.net is not in the app’s recipient allow list.", request_id: "req_01JEXK7Q2R9M" } };
  }
  let rows = ROWS;
  const from = query.from ? new Date(query.from).getTime() : null, to = query.to ? new Date(query.to).getTime() : null;
  if (from) rows = rows.filter((r) => new Date(r.at).getTime() >= from);
  if (to) rows = rows.filter((r) => new Date(r.at).getTime() <= to);
  if (query.direction && query.direction !== "all") rows = rows.filter((r) => r.direction === query.direction);
  if (query.app) { const ids = query.app.split(","); rows = rows.filter((r) => ids.includes(r.app_id)); }
  if (query.domain) { const ids = query.domain.split(","); rows = rows.filter((r) => ids.includes(r.domain_id)); }
  if (query.attempt) { const s = query.attempt.split(","); rows = rows.filter((r) => r.kind === "email" && s.includes(r.attempt_state)); }
  if (query.recipient_outcome) { const s = query.recipient_outcome.split(","); rows = rows.filter((r) => r.kind === "email" && s.includes(r.state[1])); }
  if (query.inbound_outcome) { const s = query.inbound_outcome.split(","); rows = rows.filter((r) => r.kind === "inbound" && s.includes(r.state[1])); }
  if (query.q_type && query.q) {
    const v = query.q.toLowerCase();
    rows = rows.filter((r) => {
      if (query.q_type === "recipient") return (r.recipient ?? "").toLowerCase() === v;
      if (query.q_type === "sender") return (r.sender ?? "").toLowerCase() === v;
      if (query.q_type === "courier_id") return r.id.toLowerCase() === v;
      if (query.q_type === "subject") return (r.subject ?? "").toLowerCase().startsWith(v);
      if (query.q_type === "message_id") return false;
      return true;
    });
  }
  const p = page(rows, query, Number(query.limit) || 50);
  return { rows: p.rows, next_cursor: p.next_cursor, as_of: new Date().toISOString() };
}
