// GET /api/inbound/:id (04 §5 Inbound detail)
import { ago, ahead, MIN, H, D, APPS, DOMAINS } from "./_shared.js";

export async function handle(method, path, params) {
  const received = ago(23 * MIN);
  return {
    inbound: {
      id: params.id, received_at: received, domain: { id: DOMAINS[0].id, name: DOMAINS[0].name }, state: "webhook_delivered",
      from: "Lee Park <lee@example.org>", to: "support@mail.example.com", subject: "Re: invoice 2026-118", size_bytes: 18240,
      rfc_message_id: "<CAF+2k1=lee@example.org>", stage: "processed",
      action: { kind: "webhook", app: { id: APPS[0].id, name: "Billing" } }, rule: { id: "rule_01JEXK5A1SUPPORT", name: "support to Billing", domain_id: DOMAINS[0].id },
      auth: { spf: "pass", dkim: "pass", dmarc: "pass", source: "As evaluated by Cloudflare (first mx.cloudflare.net Authentication-Results)." },
      outcome_detail: "Stored, then posted to Billing’s webhook; acknowledged with 200 in 180 ms.",
      headers: "Received: from mail.example.org by mx.cloudflare.net\nAuthentication-Results: mx.cloudflare.net; spf=pass; dkim=pass header.d=example.org; dmarc=pass\nFrom: Lee Park <lee@example.org>\nTo: support@mail.example.com\nSubject: Re: invoice 2026-118",
      body: { state: "retained", text: "Hi,\n\nThe invoice total looks right. Paying today.\n\nLee", html: null, stored_until: ahead(30 * D) },
      download_href: `/app/api/inbound/${params.id}/raw`,
    },
    deliveries: [
      { id: "dl_01JEXK6B2INBOUND001", at: ago(22 * MIN), event_type: "inbound.received", event_id: "evt_01JEXK6B2C3D4E5F6G7H8J", state: "delivered", attempts: 1, last_status: "200", next_retry_at: null, endpoint: "https://billing.example.com/hooks/courier" },
    ],
  };
}
