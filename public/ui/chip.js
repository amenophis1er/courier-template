// Status chip (05 §2) with the vocabularies exactly as tokens.css / system README map them.
// chip("recipient", "bounced_hard") → <span class="chip t-bad">glyph Bounced (hard)</span>
import { html } from "./html.js";
import { icon } from "./icons.js";
import { readable } from "./format.js";
import { define } from "./glossary.js";
import { tooltip } from "./popover.js";

// tone per word, per vocabulary (system README "Tokens and tones")
export const VOCAB = {
  attempt: { accepted: "progress", sent: "good", partial: "warning", failed: "bad", unknown: "uncertain", rejected: "muted", scheduled: "waiting", canceled: "muted" },
  recipient: {
    accepted: "progress", sent: "progress", delivered: "good", deferred: "waiting", bounced_soft: "warning",
    bounced_hard: "bad", failed: "bad", rejected: "bad", suppressed: "bad", complained: "bad-strong", unknown: "uncertain", partly_delivered: "warning",
  },
  inbound: {
    forwarded: "good", stored: "good", webhook_delivered: "good", webhook_queued: "progress", processing: "progress",
    dropped: "muted", loop_dropped: "muted", rejected: "bad", forward_failed: "bad", webhook_dead: "bad", unknown: "uncertain",
  },
  sending: { verified: "good", pending: "progress", failed: "bad" },
  receiving: { off: "muted", enabled: "good", degraded: "warning" },
  onboarding: {
    created: "progress", records_added: "progress", dns_ready: "progress", drop_set: "progress", drop_confirmed: "progress",
    subscribed: "progress", done: "good", failed: "bad",
  },
  delivery: { pending: "progress", queued: "progress", delivered: "good", retrying: "warning", dead: "bad" },
  app: { active: "good", paused: "warning", archived: "muted" },
  key: { active: "good", grace: "warning", revoked: "muted" },
  reputation: { healthy: "good", warning: "warning", at_risk: "bad", unknown: "uncertain" },
  budget: { exhausted: "warning" },
  job: { failing: "warning", lagging: "warning" },
  queue: { dead: "bad" },
  events: { orphan: "uncertain", awaiting: "waiting" },
  webhook: { off: "muted", active: "good", failing: "warning" },
  alert: { open: "warning", resolved: "muted" },
  storage: { unmeasured: "warning" },
  dns: { ready: "good", pending: "progress", failed: "bad" },
};

export function toneOf(vocab, word) {
  return VOCAB[vocab]?.[word] ?? "muted";
}

/**
 * Status chip. opts: { count, label (override word), noGlossary, extra (text after the word, e.g. grace date) }.
 */
/** Every recipient has a final outcome, some delivered and the rest failed for good (hard bounce, failed, rejected,
 *  suppressed): "Partly delivered 2 of 3" says more than the worst word alone. Anything pending, a soft bounce or a
 *  complaint keeps the usual chip. Returns null when it does not apply. */
export const FAILED_FINAL = ["bounced_hard", "failed", "rejected", "suppressed"];
export function partlyChip(delivered, failedFinal, total) {
  if (!(delivered > 0) || !(failedFinal > 0) || delivered + failedFinal !== total) return null;
  return chip("recipient", "partly_delivered", { extra: `${delivered} of ${total}` });
}

export function chip(vocab, word, opts = {}) {
  const tone = toneOf(vocab, word);
  const cls = tone === "bad-strong" ? "t-bad strong" : `t-${tone}`;
  const label = opts.label ?? readable(word);
  const el = html`<span class="chip ${cls} ${tone === "uncertain" ? "dashed" : ""}">${icon(tone)}<span>${label}${opts.extra ? ` ${opts.extra}` : ""}</span>${opts.count !== undefined ? html`<span class="chip-count tab">· ${opts.count}</span>` : ""}</span>`;
  if (!opts.noGlossary) {
    const d = define(word);
    if (d) tooltip(el, d);
  }
  return el;
}

/** Filter toggle chip: a real button with aria-pressed; selected adds the tint and the glyph. */
export function chipToggle(vocab, word, pressed, onToggle, label = readable(word)) {
  const tone = toneOf(vocab, word);
  const cls = tone === "bad-strong" ? "t-bad strong" : `t-${tone}`;
  const b = html`<button type="button" class="chip chip-btn ${pressed ? cls : ""} ${tone === "uncertain" && pressed ? "dashed" : ""}" aria-pressed="${pressed ? "true" : "false"}">${pressed ? icon("check") : ""}<span>${label}</span></button>`;
  b.addEventListener("click", () => onToggle(!pressed));
  return b;
}

/** Removable filter chip ("Recipient = a@b.c"): a button labelled "Remove filter …". */
export function filterChip(labelText, onRemove) {
  const b = html`<button type="button" class="chip chip-filter" aria-label="Remove filter ${labelText}"><span>${labelText}</span>${icon("close", 12)}</button>`;
  b.addEventListener("click", onRemove);
  return b;
}

/** Neutral tag (rule actions, "System", "changed"). */
export function tag(labelText, { strong = false, title } = {}) {
  const el = html`<span class="tag" style="${strong ? "font-weight: 600; color: var(--c-text)" : ""}">${labelText}</span>`;
  if (title) tooltip(el, title);
  return el;
}

/** Finality word beside a chip: Final / Awaiting evidence / Stale, as neutral .fin text with the glossary. */
export function finality(recipient) {
  if (recipient.terminal) return tooltip(html`<span class="fin" tabindex="0">Final</span>`, define("final"));
  if (recipient.stale) return tooltip(html`<span class="fin" tabindex="0">Stale: no evidence for 24 h, still checking</span>`, define("stale"));
  const next = recipient.next_check_at ? `, next check ${new Date(recipient.next_check_at).toISOString().slice(11, 16)}` : "";
  return tooltip(html`<span class="fin" tabindex="0">Awaiting evidence${next}</span>`, define("awaiting_evidence"));
}
