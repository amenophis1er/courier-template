// GET /api/apps/:id/deliveries, POST /api/apps/:id/deliveries/:deliveryId/replay (04 §7.4 Webhook tab)
import { ago, ahead, MIN, H, notFound } from "./_shared.js";

const rows = [
  { id: "dl_01JEXK6B2DELIV000001", at: ago(4 * MIN), event_type: "email.bounced", event_id: "evt_01JEXK6B2C3D4E5F6G7H8A", state: "delivered", attempts: 1, last_status: "200", last_error: null, next_retry_at: null, endpoint: "https://billing.example.com/hooks/courier" },
  { id: "dl_01JEXK6B2DELIV000002", at: ago(12 * MIN), event_type: "email.delivered", event_id: "evt_01JEXK6B2C3D4E5F6G7H8B", state: "retrying", attempts: 3, last_status: "503", last_error: "503 Service Unavailable after 10 s", next_retry_at: ahead(12 * MIN), endpoint: "https://billing.example.com/hooks/courier" },
  { id: "dl_01JEXK6B2DELIV000003", at: ago(2 * H), event_type: "email.complained", event_id: "evt_01JEXK6B2C3D4E5F6G7H8C", state: "dead", attempts: 8, last_status: "connection refused", last_error: "ECONNREFUSED 203.0.113.9:443", next_retry_at: null, endpoint: "https://old.billing.example.com/hooks" },
  { id: "dl_01JEXK6B2DELIV000004", at: ago(3 * H), event_type: "inbound.received", event_id: "evt_01JEXK6B2C3D4E5F6G7H8D", state: "delivered", attempts: 1, last_status: "200", last_error: null, next_retry_at: null, endpoint: "https://billing.example.com/hooks/courier" },
  { id: "dl_01JEXK6B2DELIV000005", at: ago(5 * H), event_type: "email.delivered", event_id: "evt_01JEXK6B2C3D4E5F6G7H8E", state: "queued", attempts: 0, last_status: null, last_error: null, next_retry_at: ahead(30e3), endpoint: "https://billing.example.com/hooks/courier" },
];

export async function handle(method, path, params, body, query) {
  if (method === "POST") {
    const r = rows.find((x) => x.id === params.deliveryId);
    if (!r) throw notFound("Delivery");
    const copy = { ...r, id: `dl_01JEXKREPLAY${Date.now().toString(36).toUpperCase()}`, at: new Date().toISOString(), state: "queued", attempts: 0, last_status: null, last_error: null, next_retry_at: ahead(10e3), replay_of: r.id };
    rows.unshift(copy);
    return { delivery: copy };
  }
  let out = rows;
  if (query.state) { const s = query.state.split(","); out = out.filter((r) => s.includes(r.state)); }
  return { deliveries: out, next_cursor: null };
}
