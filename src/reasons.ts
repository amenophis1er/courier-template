// Cloudflare's DNS check codes as sentences: the server's copy of public/ui/reasons.js, for alert emails and Needs
// attention. test/reasons.test.ts keeps the two identical.

import { STAGES } from "./domains";

/** A stage key as the dashboard names it ("records_added" → "Add DNS records"). */
export const stageName = (key: string | null | undefined): string => STAGES.find((s) => s.key === key)?.name ?? (key ?? "").replace(/_/g, " ");

const RECORD: Record<string, string> = { spf: "SPF", dkim: "DKIM", domainkey: "DKIM", mx: "MX", dmarc: "DMARC", sending_subdomain: "sending subdomain" };
const KNOWN: Record<string, string> = {
  "spf.missing": "the SPF record is missing",
  "spf.multiple": "there are two SPF records, and only one is allowed",
  "spf.foreign": "the SPF record does not include Cloudflare",
  "dkim.missing": "Cloudflare does not see the DKIM record yet",
  "domainkey.missing": "Cloudflare does not see the DKIM record yet",
  "mx.missing": "the MX records are missing",
  "dmarc.missing": "the DMARC record is missing",
  "sending_subdomain.conflict": "another sending subdomain on this zone is in the way",
};
const STATUS: Record<string, string> = { "DNS unconfigured": "the records are not in place yet", "DNS misconfigured": "a DNS record is wrong", "DNS unlocked": "the records are in place",
  "drop_suppressed_recipients was turned off in Cloudflare; resume onboarding to set and confirm it again": "Cloudflare stopped dropping mail to suppressed addresses on this domain; resume adding it to turn that back on" };
// A code stands alone: at the start, or after ", ", ": " or "("; never inside a record value (include:spf.example.net).
const CODE = /(?<=^|, |: |\()(spf|dkim|domainkey|mx|dmarc|sending_subdomain)\.([a-z_]+)(?![\w.])/g;

/** One code as a phrase (lower case, no final period). */
export function explainDnsCode(code: string): string {
  if (KNOWN[code]) return KNOWN[code];
  const [part, problem = ""] = code.split(".");
  return `${RECORD[part] ?? part} record: ${problem.replace(/_/g, " ")}`;
}

/** A stored reason ("dkim.missing, spf.foreign", "was ready, now failing: mx.missing", "DNS unconfigured") as a
 *  sentence with a capital and no final period. Text without codes comes back unchanged apart from the capital. */
export function explainDnsReason(text: string): string;
export function explainDnsReason(text: string | null): string | null;
export function explainDnsReason(text: string | null): string | null {
  if (!text) return text;
  let s = STATUS[text] ?? text.replace(/^(was ready, now failing: )(DNS \w+)$/, (m, pre, st) => pre + (STATUS[st] ?? st));
  s = s.replace(CODE, (m) => explainDnsCode(m));
  // Codes were joined with ", "; two sentences read better with "; ".
  s = s.replace(/, (?=(the |there |Cloudflare |another |[A-Z]+ record))/g, "; ").replace(/^was ready, now failing: /, "verified until recently, now ");
  return /^\S*\./.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1); // a hostname keeps its case
}

/** The same, to follow a colon mid-sentence: the sentences written here lose their capital (names such as Cloudflare or DNS keep theirs), no final period. */
export function explainDnsInline(text: string): string {
  const s = explainDnsReason(text).replace(/\.$/, "");
  return /^([A-Z]{2}|Cloudflare\b|Courier\b|\S*\.)/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1);
}
