import { describe, it, expect } from "vitest";
import * as server from "../src/reasons";
// @ts-expect-error: plain JS module of the dashboard
import * as client from "../public/ui/reasons.js";

const SAMPLES = [
  "dkim.missing", "spf.multiple", "dkim.missing, spf.foreign", "mx.missing, dmarc.missing, spf.missing", "sending_subdomain.conflict",
  "was ready, now failing: spf.missing", "DNS unconfigured", "DNS misconfigured", "mx.weird_new_thing", "suppression handling not confirmed yet",
  "records not added yet", "was ready, now failing: DNS misconfigured", "Removal incomplete", "DNS not ready.", "spf.foreign: found TXT v=spf1 include:spf.example.net ~all", "drop_suppressed_recipients was turned off in Cloudflare; resume onboarding to set and confirm it again", "spf.multiple: found TXT v=spf1 include:_spf.example.net ~all",
];

describe("DNS reasons as sentences", () => {
  it("server and dashboard copies say the same thing", () => {
    for (const s of SAMPLES) { expect(server.explainDnsReason(s)).toBe(client.explainDnsReason(s)); expect(server.explainDnsInline(s)).toBe(client.explainDnsInline(s)); }
  });
  it("reads as sentences, codes gone", () => {
    expect(server.explainDnsReason("dkim.missing, spf.foreign")).toBe("Cloudflare does not see the DKIM record yet; the SPF record does not include Cloudflare");
    expect(server.explainDnsReason("was ready, now failing: mx.missing")).toBe("Verified until recently, now the MX records are missing");
    expect(server.explainDnsReason("DNS unconfigured")).toBe("The records are not in place yet");
    expect(server.explainDnsReason("mx.weird_new_thing")).toBe("MX record: weird new thing");
    expect(server.explainDnsReason("suppression handling not confirmed yet")).toBe("Suppression handling not confirmed yet");
    expect(server.explainDnsReason("mail.example.com is fine")).toBe("mail.example.com is fine");
    expect(server.explainDnsReason("was ready, now failing: DNS misconfigured")).toBe("Verified until recently, now a DNS record is wrong");
    expect(server.explainDnsInline("waiting for DNS")).toBe("waiting for DNS");
    expect(server.explainDnsInline("Removal incomplete")).toBe("removal incomplete");
    expect(server.explainDnsInline("Cloudflare API 400 (1004): refused")).toBe("Cloudflare API 400 (1004): refused");
    for (const s of SAMPLES) expect(server.explainDnsReason(s)).not.toMatch(/(^|, |: |\()(spf|dkim|mx|dmarc)\.[a-z]/);
    expect(server.explainDnsReason(null)).toBeNull();
    // A record value that looks like a code is left alone.
    expect(server.explainDnsReason("spf.foreign: found TXT v=spf1 include:spf.example.net ~all")).toBe("The SPF record does not include Cloudflare: found TXT v=spf1 include:spf.example.net ~all");
    expect(client.explainDnsReason("dkim.missing, spf.foreign")).toBe("Cloudflare does not see the DKIM record yet; the SPF record does not include Cloudflare");
    expect(server.explainDnsInline("spf.multiple")).toBe("there are two SPF records, and only one is allowed");
    expect(server.explainDnsInline("DNS not ready.")).toBe("DNS not ready");
  });
});

import { alertView } from "../src/alerts";
describe("domain_failed alert text", () => {
  const row = (detail: object) => ({ id: "al_1", kind: "domain_failed" as const, scope: "dom_1", state: "open" as const, opened_at: "", resolved_at: null, acknowledged_at: null, detail_json: JSON.stringify(detail) });
  it("names the step for adding and says removing for a removal", () => {
    expect(alertView(row({ domain: "mail.example.com", failed_stage: "records_added", error: "spf.multiple" })).text).toBe("mail.example.com: adding it stopped at “Add DNS records”: there are two SPF records, and only one is allowed");
    expect(alertView(row({ domain: "mail.example.com", failed_stage: "remove", error: "Removal incomplete" })).text).toBe("mail.example.com: removing it did not finish: removal incomplete");
    expect(alertView(row({ domain: "mail.example.com", sending_reason: "was ready, now failing: dkim.missing" })).text).toBe("mail.example.com cannot send any more: verified until recently, now Cloudflare does not see the DKIM record yet");
  });
});
