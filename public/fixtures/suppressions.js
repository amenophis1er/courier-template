// GET /api/suppressions, POST /api/suppressions, DELETE /api/suppressions/:id, POST /api/suppressions/refresh (04 §9)
import { ago, ahead, MIN, H, D, notFound, conflict } from "./_shared.js";

let asOf = ago(14 * MIN);
const rows = [
  { id: "sup_01JEXK8A1BOUNCE000001", address: "ana@example.com", scope: "account", reason: "bounce_hard", source: "cloudflare", expires_at: ahead(27 * D), last_hit: { id: "em_01JEXK9W2PBOUNCE0000001", at: ago(4 * MIN) }, synced_at: ago(14 * MIN), read_only: true },
  { id: "sup_01JEXK8A1COMPLAIN00002", address: "lee@example.org", scope: "account", reason: "complaint", source: "cloudflare", expires_at: null, last_hit: { id: "em_01JEXK9W2PCOMPLAIN00002", at: ago(38 * MIN) }, synced_at: ago(14 * MIN), read_only: true },
  { id: "sup_01JEXK8A1MANUAL000003", address: "former-customer@example.net", scope: "account", reason: "manual", source: "owner", expires_at: null, last_hit: null, synced_at: ago(14 * MIN), read_only: false },
  { id: "sup_01JEXK8A1PROBE0000004", address: "probe+courier@mail.example.com", scope: "account", reason: "courier_probe", source: "courier", expires_at: null, last_hit: null, synced_at: ago(14 * MIN), read_only: false, probe: true },
  { id: "sup_01JEXK8A1SOFT00000005", address: "kim@example.co", scope: "account", reason: "bounce_soft", source: "cloudflare", expires_at: ahead(2 * D), last_hit: { id: "em_01JEXK001012VQ7", at: ago(3 * H) }, synced_at: ago(14 * MIN), read_only: true },
];

export async function handle(method, path, params, body, query) {
  if (path.endsWith("/refresh")) { asOf = new Date().toISOString(); for (const r of rows) r.synced_at = asOf; return { as_of: asOf, count: rows.length }; }
  if (method === "POST") {
    const address = String(body.address ?? "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw conflict("invalid_address", "Enter one full address, such as name@example.com.");
    if (rows.find((r) => r.address === address)) throw conflict("suppression_exists", `${address} is already suppressed.`);
    const r = { id: `sup_01JEXKNEW${Date.now().toString(36).toUpperCase()}`, address, scope: "account", reason: "manual", source: "owner", expires_at: null, last_hit: null, synced_at: new Date().toISOString(), read_only: false };
    rows.unshift(r);
    return { suppression: r };
  }
  if (method === "DELETE") {
    const i = rows.findIndex((r) => r.id === params.id);
    if (i < 0) throw notFound("Suppression");
    if (rows[i].read_only) throw conflict("read_only", "Cloudflare marks this entry read-only; it expires on its own.");
    rows.splice(i, 1);
    return { ok: true };
  }
  let out = rows;
  if (query.reason) { const s = query.reason.split(","); out = out.filter((r) => s.includes(r.reason)); }
  if (query.source) { const s = query.source.split(","); out = out.filter((r) => s.includes(r.source)); }
  if (query.scope) { const s = query.scope.split(","); out = out.filter((r) => s.includes(r.scope)); }
  if (query.address) out = out.filter((r) => r.address.includes(query.address.toLowerCase()));
  return { suppressions: out, total: rows.length, as_of: asOf };
}
