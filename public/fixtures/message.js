// GET /api/emails/:id (04 §4 Message detail)
import { ago, ahead, MIN, H, D, APPS } from "./_shared.js";

export async function handle(method, path, params) {
  const id = params.id;
  const accepted = ago(4 * MIN + 12e3);
  const submitted = ago(4 * MIN + 11e3);
  const variant = id.endsWith("REJ") ? "rejected" : id.includes("1003") ? "failed" : "normal";
  const base = {
    email: {
      id, app: { id: APPS[0].id, name: "Billing" }, subject: "Your receipt for order 1042", created_at: accepted,
      from: "Billing <receipts@mail.example.com>", reply_to: "support@example.com", tags: { order: "1042", env: "prod" },
      attachments: [{ name: "receipt-1042.pdf", size: 48213 }], size_bytes: 63490, request_ip: "203.0.113.42", key_prefix: "cr_live_9f3a2c1d",
      idempotency_key: "order-1042-receipt", cf_message_id: "7f2c9a3e-4b1d-4f0a-9c3e-1d2b3c4d5e6f", rfc_message_id: "<1042.receipt@mail.example.com>",
      headers: "X-Entity-Ref-ID: order-1042\nList-Unsubscribe: <mailto:unsub@mail.example.com>\nX-Courier-App: Billing",
    },
    attempt: { state: "sent", created_at: accepted, finished_at: submitted, cf_status: 200 },
    recipients: [
      { address: "ana@example.com", field: "to", status: "bounced_hard", reason: "550 5.1.1 The email account that you tried to reach does not exist", last_event_at: ago(3 * MIN), terminal: true,
        evidence: [
          { source: "Response", event_at: submitted, status: "sent", type: "queued", reason: null },
          { source: "Event", event_at: ago(3 * MIN + 20e3), received_at: ago(3 * MIN), status: "bounced_hard", type: "bounced", detail: "hard · permanent_failure", reason: "550 5.1.1 The email account that you tried to reach does not exist", terminal: true },
        ] },
      { address: "finance@example.com", field: "cc", status: "sent", reason: null, last_event_at: submitted, terminal: false, next_check_at: ahead(26 * MIN),
        evidence: [{ source: "Response", event_at: submitted, status: "sent", type: "queued" }] },
      { address: "sam@example.com", field: "to", status: "delivered", reason: "250 2.0.0 OK", last_event_at: ago(3 * MIN + 40e3), terminal: true,
        evidence: [{ source: "Response", event_at: submitted, status: "sent", type: "queued" }, { source: "Event", event_at: ago(3 * MIN + 50e3), received_at: ago(3 * MIN + 40e3), status: "delivered", type: "delivered", reason: "250 2.0.0 OK", terminal: true }] },
      { address: "kim@example.co", field: "bcc", status: "delivered", reason: "250 OK id=1tXy", last_event_at: ago(2 * MIN), terminal: true,
        evidence: [{ source: "Response", event_at: submitted, status: "sent", type: "queued" }, { source: "Reconciliation", event_at: ago(2 * MIN + 30e3), received_at: ago(2 * MIN), status: "delivered", type: "delivered", reason: "250 OK id=1tXy", terminal: true }] },
      { address: "jo@example.io", field: "to", status: "delivered", reason: "250 2.6.0 queued", last_event_at: ago(3 * MIN), terminal: true,
        evidence: [{ source: "Response", event_at: submitted, status: "sent", type: "queued" }, { source: "Event", event_at: ago(3 * MIN), received_at: ago(3 * MIN), status: "delivered", type: "delivered", reason: "250 2.6.0 queued", terminal: true }] },
    ],
    body: { state: "retained", expires_at: ahead(6 * D), html: "<p style=\"font-family: sans-serif\">Thanks for your order <strong>1042</strong>.</p><p>Total: $42.00</p><img src=\"https://example.com/pixel.gif\" alt=\"\">", text: "Thanks for your order 1042.\nTotal: $42.00", headers: "Received: from mx.cloudflare.net\nDKIM-Signature: v=1; a=rsa-sha256; d=mail.example.com; s=cf-bounce\nFrom: Billing <receipts@mail.example.com>\nSubject: Your receipt for order 1042" },
  };
  if (variant === "failed") {
    base.attempt = { state: "failed", created_at: accepted, finished_at: submitted, cf_status: 429, cf_error_code: "10021", cf_error_text: "daily quota exceeded" };
    base.recipients = base.recipients.map((r) => ({ ...r, status: "failed", reason: "10021 daily quota exceeded", terminal: true, submitted: false, evidence: [{ source: "Response", event_at: submitted, status: "failed", type: "failed", reason: "10021 daily quota exceeded", terminal: true }] }));
    base.body = { state: "not_retained", app: { name: "Alerts", href: `/app/apps/${APPS[2].id}/sending` } };
  }
  return base;
}
