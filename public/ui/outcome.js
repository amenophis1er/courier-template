// Outcome row (05 §3) and evidence list (05 §4).
// Collapsed row: address + field tag · plain-language outcome · latest reason verbatim · last evidence time ·
// finality word · expand · actions. Expanded: evidence in event_at order, milestones lighter.
import { html, q, mount } from "./html.js";
import { icon, toneGlyph } from "./icons.js";
import { toneOf, finality } from "./chip.js";
import { absUtc, relTime, readable, summarize } from "./format.js";
import { tooltip, menu } from "./popover.js";
import { define } from "./glossary.js";

// Fixed phrase table keyed by status + reason class (05 §3 content rule); the raw reason is shown beneath, never replaced.
export function outcomePhrase(r) {
  const reason = r.reason ?? "";
  switch (r.status) {
    case "delivered": return "Delivered";
    case "sent": return "Sent";
    case "accepted": return "Accepted by Ownsend";
    case "deferred": return "Deferred: the server asked to try later";
    case "bounced_soft": return "Bounced (soft): temporary failure";
    case "bounced_hard":
      if (/5\.1\.1|does not exist|no such user|unknown user/i.test(reason)) return "Bounced: mailbox does not exist";
      if (/5\.1\.2|domain|host/i.test(reason)) return "Bounced: domain not found";
      if (/5\.7\./.test(reason)) return "Bounced: refused by policy";
      return "Bounced (hard)";
    case "complained": return "Complained: marked as spam";
    case "suppressed": return "Suppressed before sending";
    case "failed": return "Failed";
    case "rejected": return "Rejected before sending";
    case "unknown": return "Unknown: no response from Cloudflare";
    default: return readable(r.status);
  }
}

/** The raw reason beneath the phrase, unless it only repeats the status word ("delivered" under "Delivered"). */
function reasonText(r, fallback) {
  const raw = (r.reason ?? "").trim();
  if (!raw) return fallback;
  const norm = (x) => x.toLowerCase().replace(/[_\s]+/g, " ");
  return norm(raw) === norm(r.status) || norm(raw) === norm(outcomePhrase(r)) ? "" : raw;
}

/** Problem-first order: bad outcomes, then awaiting, then good. */
const ORDER = { complained: 0, bounced_hard: 1, failed: 2, rejected: 3, suppressed: 4, unknown: 5, bounced_soft: 6, deferred: 7, accepted: 8, sent: 9, delivered: 10 };
export function sortRecipients(list) {
  return [...list].sort((a, b) => (ORDER[a.status] ?? 20) - (ORDER[b.status] ?? 20));
}

/** "1 bounced · 1 awaiting · 3 delivered" in problem-first order. */
export function outcomeCounts(list) {
  const c = {};
  for (const r of sortRecipients(list)) {
    const k = r.status === "complained" ? "complained" : r.status.startsWith("bounced") ? "bounced" : r.status === "failed" || r.status === "rejected" ? "failed" : r.status === "suppressed" ? "suppressed" : r.status === "unknown" ? "unknown" : r.status === "delivered" ? "delivered" : "awaiting";
    c[k] = (c[k] ?? 0) + 1;
  }
  return summarize(c);
}

/**
 * Full outcome row (desktop grid). r: recipient {address, field, status, reason, last_event_at, terminal, stale,
 * next_check_at, evidence: [...]}. opts: { expanded, highlighted, actions: [{label, onSelect, disabled}], milestones: {accepted_at, submitted_at|null} }
 */
export function outcomeRow(r, opts = {}) {
  const tone = toneOf("recipient", r.status);
  let expanded = !!opts.expanded;
  const el = html`<div class="outcome ${opts.highlighted ? "hl" : ""}"></div>`;
  const render = () => {
    const btn = html`<button type="button" class="outcome-btn" aria-expanded="${expanded}">
      <span class="chev">${icon("right")}</span>
      <span class="col min0 c2" style="gap: 2px"><span class="addr">${r.address}</span><span class="row" style="gap: 8px">${r.field ? html`<span class="fieldtag">${r.field}</span>` : ""}${opts.highlighted ? html`<span class="meta text-2">Matches your search</span>` : ""}</span></span>
      <span class="col min0 c3" style="gap: 2px"><span class="outcome-what">${toneGlyph(tone, { top: true })}<span>${outcomePhrase(r)}</span></span>${(() => { const t = reasonText(r, r.status === "sent" ? "Queued by Cloudflare; no event yet" : r.status === "unknown" ? "No response from Cloudflare" : ""); return t ? html`<span class="outcome-reason">${t}</span>` : ""; })()}</span>
      <span class="meta tab c4" style="padding-top: 2px" title="${absUtc(r.last_event_at)}">${relTime(r.last_event_at)}</span>
      <span class="c5" style="padding-top: 2px">${finality(r)}</span>
    </button>`;
    btn.addEventListener("click", () => { expanded = !expanded; render(); });
    const head = html`<div class="outcome-head">${btn}</div>`;
    if (opts.actions?.length) {
      const k = html`<button type="button" class="btn btn-ghost btn-icon outcome-kebab" aria-label="Actions for ${r.address}" aria-haspopup="menu" aria-expanded="false">${icon("kebab")}</button>`;
      k.addEventListener("click", () => menu(k, opts.actions));
      head.append(k);
    }
    mount(el, [head, expanded ? evidenceList(r, opts.milestones) : null]);
  };
  render();
  return el;
}

/** Stacked outcome row (drawer and narrow): address + finality; glyph + phrase; reason. Optional evidence disclosure. */
export function outcomeStack(r, { withEvidence = false, milestones } = {}) {
  const tone = toneOf("recipient", r.status);
  const el = html`<div class="outcome-stack"><div class="top"><span class="mono" style="font-size: 12px">${r.address}</span>${finality(r)}</div><span class="outcome-what">${toneGlyph(tone, { top: true })}${outcomePhrase(r)}</span>${(() => { const t = reasonText(r, r.status === "sent" ? "No event yet" : ""); return t ? html`<span class="outcome-reason">${t}</span>` : ""; })()}</div>`;
  if (withEvidence) {
    const b = html`<button type="button" aria-expanded="false" class="btn btn-ghost btn-sm" style="margin: 6px 0; align-self: flex-start">${icon("down")}Evidence</button>`;
    const slot = html`<div class="hidden"></div>`;
    b.addEventListener("click", () => { const open = b.getAttribute("aria-expanded") !== "true"; b.setAttribute("aria-expanded", String(open)); slot.classList.toggle("hidden", !open); if (open && !slot.children.length) slot.append(evidenceList(r, milestones, { bare: true })); });
    el.append(b, slot);
  }
  return el;
}

/** Evidence list for one recipient. Milestones are rendered only from stored evidence (attempt created_at; finished_at when the response had the recipient queued or delivered). */
export function evidenceList(r, milestones = {}, { bare = false } = {}) {
  const ol = html`<ol class="evidence"></ol>`;
  const items = [];
  if (milestones.accepted_at) items.push({ milestone: true, at: milestones.accepted_at, label: "Accepted by Ownsend" });
  if (milestones.submitted_at && r.submitted !== false) items.push({ milestone: true, at: milestones.submitted_at, label: "Submitted to Cloudflare" });
  for (const e of r.evidence ?? []) items.push(e);
  items.sort((a, b) => new Date(a.at ?? a.event_at) - new Date(b.at ?? b.event_at) || new Date(a.received_at ?? 0) - new Date(b.received_at ?? 0));
  for (const e of items) {
    if (e.milestone) {
      ol.append(html`<li class="milestone"><span class="mono tab meta">${absUtc(e.at)}</span><span class="meta">Milestone</span><span class="row"><span class="dot"></span><span>${e.label}</span></span></li>`);
      continue;
    }
    const tone = toneOf("recipient", e.status);
    const lag = e.received_at && e.event_at && new Date(e.received_at) - new Date(e.event_at) > 60_000 ? `received ${lagText(e.event_at, e.received_at)} later` : null;
    const li = html`<li><span class="mono tab meta" title="${absUtc(e.event_at)}">${absUtc(e.event_at)}</span><span><span class="src">${e.source}</span></span><span class="col min0" style="gap: 2px"><span class="row" style="flex-wrap: wrap">${toneGlyph(tone)}<span style="font-weight: 500">${[e.type ?? e.status, e.detail].filter(Boolean).join(" · ")}</span>${e.terminal ? tooltip(html`<span class="fin" tabindex="0">Final</span>`, define("final")) : ""}${lag ? html`<span class="meta">${lag}</span>` : ""}${e.truncated ? html`<span class="tag">payload truncated at 16 KB</span>` : ""}</span>${e.reason ? html`<span class="outcome-reason">${e.reason}</span>` : ""}</span></li>`;
    ol.append(li);
  }
  if (bare) return ol;
  return html`<div class="evidence-wrap">${ol}</div>`;
}
function lagText(a, b) {
  const s = Math.round((new Date(b) - new Date(a)) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/**
 * Banner above the rows when the whole attempt failed. With Cloudflare's answer on the attempt: its code and text. Without
 * one, Cloudflare was never asked: Ownsend stopped the email itself (a scheduled email whose app, domain, key or recipients
 * no longer allowed it when due, a batch not fully admitted, a queue that never took it); each row says which.
 */
export function attemptFailedNote(attempt) {
  const cf = [attempt.cf_error_code, attempt.cf_error_text].filter(Boolean).join(" ");
  return html`<div class="attempt-failed"><span class="glyph-top g-bad">${icon("bad")}</span><div class="col" style="gap: 2px"><span style="font-weight: 500">${cf ? "Cloudflare refused the whole send, so no recipient was submitted." : "Ownsend did not send this email, so nothing went to Cloudflare."}</span><span class="outcome-reason">${cf}</span></div></div>`;
}
