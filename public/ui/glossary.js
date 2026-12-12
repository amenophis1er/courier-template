// Glossary (05 §20): one sentence per term, the single source every chip, finality word and label points at.
// Definitions were accepted as drafts in ; correct them here only.
export const GLOSSARY = {
  // recipient status
  accepted: "Ownsend accepted the request and has not yet submitted this recipient to Cloudflare.",
  sent: "Cloudflare queued the message for this recipient; no delivery evidence yet.",
  delivered: "The recipient’s server accepted the message. It says nothing about the inbox, and a complaint can still follow.",
  deferred: "The recipient’s server asked Cloudflare to try again later.",
  bounced_soft: "A temporary failure reported by the recipient’s server; Cloudflare may retry.",
  bounced_hard: "A permanent failure: the address does not exist or refuses mail.",
  complained: "The recipient marked the message as spam; Cloudflare suppresses the address.",
  suppressed: "The address was on a suppression list, so Cloudflare did not send to it.",
  failed: "Cloudflare refused the send, or the attempt failed before any recipient was submitted.",
  rejected: "Ownsend refused the request before sending; nothing was charged.",
  unknown: "Ownsend could not tell whether Cloudflare accepted the send.",
  partly_delivered: "Some recipients’ servers accepted the message and the others bounced or were refused; the recipient list says which.",
  // attempt
  scheduled: "Ownsend accepted the email and sends it at the time asked for; until then it can be rescheduled or canceled.",
  canceled: "The scheduled email was canceled before it left; nothing was sent and its recipients were refunded to the budget.",
  partial: "Some recipients were submitted to Cloudflare and some were not.",
  // finality
  final: "No later evidence will change this outcome, except a complaint.",
  awaiting_evidence: "Ownsend has no final result for this recipient yet and keeps checking.",
  awaiting: "A send has no final result from Cloudflare yet; Ownsend keeps checking.",
  stale: "No evidence for 24 h. Ownsend still checks daily; this is not a failure.",
  // cached data
  as_of: "When Ownsend last read this from Cloudflare.",
  charged: "Recipients counted against the app’s daily budget, after suppressed addresses are removed.",
  // inbound
  forwarded: "Cloudflare forwarded the message to the rule’s destination.",
  stored: "Ownsend kept the raw message and its parsed content in storage.",
  webhook_queued: "The message is stored and its webhook delivery is queued.",
  webhook_delivered: "The receiving app acknowledged the webhook.",
  webhook_dead: "Every webhook delivery attempt failed within 24 h.",
  dropped: "A rule or the domain default discarded the message.",
  loop_dropped: "The message came from a bounce address Ownsend manages, so it was discarded to avoid a loop.",
  forward_failed: "Cloudflare could not forward the message; the raw message was kept in storage.",
  processing: "The message was received and Ownsend is still acting on it.",
  // domain
  verified: "Cloudflare verified every required record; the domain can send.",
  pending: "Cloudflare has not verified every required record yet.",
  enabled: "Email Routing is on for this domain and Ownsend owns the catch-all.",
  degraded: "Email Routing is on but something Ownsend expects is missing or changed.",
  off: "Not enabled.",
  // delivery
  queued: "Waiting to be posted.",
  retrying: "A delivery failed; the next attempt is scheduled.",
  dead: "Every attempt failed within 24 h; replay posts it again by hand.",
  // app and key
  active: "In use.",
  paused: "Sends from this app are refused with 403 until it is resumed.",
  archived: "Hidden from lists, keys revoked, grants removed; the log keeps its rows.",
  grace: "This key still works until its grace period ends, then it is revoked.",
  revoked: "Requests with this key get 401.",
  sending_disabled: "The kill switch is on: sends from every app except the system app are refused with 503 sending_disabled.",
  system: "System app: no key, granted every sendable domain automatically, unlimited budget, not stopped by the kill switch. It cannot be edited or archived.",
  // reputation and alerts
  healthy: "Cloudflare reports the account’s sending reputation as healthy.",
  warning: "Cloudflare reports a reputation warning; the thresholds are shown below.",
  at_risk: "Cloudflare may suspend sending if the reputation does not recover.",
  open: "The condition still holds; the alert stays in the banner until it resolves.",
  resolved: "The condition cleared; a recovery notice was sent.",
  ready: "Cloudflare found the record with the expected value.",
  read_only: "Cloudflare marks this entry read-only; it expires on its own.",
  probe: "Ownsend’s own probe address, kept suppressed to verify the drop-suppressed setting.",
  events_silent: "A domain sent mail in the last 24 h but no event arrived since; the subscription may be broken.",
  reconciliation_failing: "The reconciliation job could not reach Cloudflare’s activity log; this is not the same as no events.",
};

export const define = (key) => GLOSSARY[key] ?? null;
