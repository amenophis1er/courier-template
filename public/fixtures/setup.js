// GET /api/setup, POST /api/setup/* (04 §0 first-run wizard). Preflight itself is live (/api/preflight).
import { ago, ahead, MIN, H, conflict } from "./_shared.js";

const setup = {
  step: 1, // 1 token, 2 domain, 3 test send, 4 first app
  owner: { email: "owner@example.com", team: "example.cloudflareaccess.com" },
  token: { fingerprint: null, permissions: null },
  domain: null,
  test: { sent_at: null, idempotency_key: null, outcome: null, received_confirmed: false },
  app: null,
  completed_at: null,
};

export async function handle(method, path, params, body) {
  if (method === "GET") return { setup };
  if (path.endsWith("/token")) {
    const t = String(body.token ?? "");
    if (t.length < 20) throw conflict("token_invalid", "Cloudflare: 10000 Authentication error. Check that the token was pasted completely.");
    setup.token = { fingerprint: "sha256:" + Array.from(t).reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 1e9, 7).toString(16).padStart(8, "0") + "…", permissions: [
      { name: "Email Sending: Read", ok: true }, { name: "Email Sending: Edit", ok: true }, { name: "Email Routing: Edit", ok: true }, { name: "DNS: Edit", ok: true }, { name: "Account Analytics: Read", ok: true },
    ] };
    setup.step = 2;
    return { setup };
  }
  if (path.endsWith("/domain")) { setup.domain = { id: body.domain_id, name: body.name }; setup.step = 3; return { setup }; }
  if (path.endsWith("/test")) {
    if (setup.test.sent_at && Date.now() - new Date(setup.test.sent_at) < 60e3) throw conflict("too_soon", "Send again unlocks at 60 s.");
    setup.test = { sent_at: new Date().toISOString(), idempotency_key: setup.test.idempotency_key ?? `setup-test-${Date.now().toString(36)}`, to: body.to, outcome: { address: body.to, status: "sent", reason: null, last_event_at: new Date().toISOString(), terminal: false, next_check_at: ahead(5 * MIN), evidence: [{ source: "Response", event_at: new Date().toISOString(), status: "sent", type: "queued" }] }, received_confirmed: false };
    // The fixture "delivers" after a few seconds so the auto checkbox ticks on refresh.
    setTimeout(() => { if (setup.test.outcome) { setup.test.outcome = { ...setup.test.outcome, status: "delivered", reason: "250 2.0.0 OK", terminal: true, last_event_at: new Date().toISOString(), evidence: [...setup.test.outcome.evidence, { source: "Event", event_at: new Date().toISOString(), received_at: new Date().toISOString(), status: "delivered", type: "delivered", reason: "250 2.0.0 OK", terminal: true }] }; } }, 6000);
    return { setup };
  }
  if (path.endsWith("/received")) { setup.test.received_confirmed = !!body.confirmed; if (setup.test.received_confirmed && setup.test.outcome?.status === "delivered") setup.step = 4; return { setup }; }
  if (path.endsWith("/complete")) { setup.completed_at = new Date().toISOString(); setup.app = body.app ?? null; return { setup }; }
  return { setup };
}
