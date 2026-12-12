// Message detail (04 §4): header, id strip, recipients with outcome rows and evidence, message panel, body viewer.
// Fixture: GET /api/emails/:id.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { confirm } from "../ui/dialog.js";
import { chip, partlyChip, FAILED_FINAL } from "../ui/chip.js";
import { panel, dl, idStrip, codeBlock } from "../ui/bits.js";
import { relTime, absUtc, bytes, num } from "../ui/format.js";
import { define } from "../ui/glossary.js";
import { popover } from "../ui/popover.js";
import { outcomeRow, outcomeStack, sortRecipients, outcomeCounts, attemptFailedNote } from "../ui/outcome.js";
import { viewer } from "../ui/viewer.js";
import { copyText } from "../ui/copy.js";

export const title = () => "Message";
export const crumbs = () => [{ label: "Log", href: "/app/log" }, { label: "Message" }];

export async function render(ctx) {
  const { data } = await get(`/api/emails/${ctx.params.id}`);
  const e = data.email, at = data.attempt;
  ctx.setTitle(e.subject);
  ctx.setCrumbs([{ label: "Log", href: "/app/log" }, { label: e.subject }]);
  const headState = at.canceled_at ? chip("attempt", "canceled") : at.scheduled === "scheduled" ? chip("attempt", "scheduled") : at.state === "failed" ? chip("attempt", "failed") : at.state === "unknown" ? chip("attempt", "unknown") : worstChip(data.recipients);
  const head = html`<div class="page-head"><div class="col"><h1 class="page">${e.subject}</h1><span class="row" style="flex-wrap: wrap">${headState}<a href="/app/apps/${e.app.id}">${e.app.name}</a><span class="meta tab">${relTime(e.created_at)} · ${absUtc(e.created_at)}</span></span></div></div>`;
  const ids = idStrip([{ label: "Ownsend id", id: e.id }, { label: "Cloudflare message id", id: e.cf_message_id }, { label: "RFC Message-ID", id: e.rfc_message_id, keep: 8 }, { label: "Idempotency key", id: e.idempotency_key, full: e.idempotency_key?.length < 24 }]);

  // Recipients
  const help = html`<button type="button" class="btn btn-ghost btn-icon" aria-label="What Delivered means" aria-haspopup="dialog" aria-expanded="false">${icon("help")}</button>`;
  help.addEventListener("click", () => popover(help, html`<div role="dialog" aria-label="What Delivered means" style="width: 320px; padding: 10px 12px"><p>${define("delivered")}</p><p class="meta" style="margin-top: 6px">${define("final")}</p></div>`, { align: "right" }));
  const highlight = ctx.query.recipient?.toLowerCase();
  const sorted = sortRecipients(data.recipients);
  const list = html`<div></div>`;
  const narrow = ctx.isNarrow();
  for (const r of sorted) {
    const actions = [
      { label: "Copy address", onSelect: () => copyText(r.address) },
      { label: "Search the Log for this address", onSelect: () => ctx.navigate(`/log?q_type=recipient&q=${encodeURIComponent(r.address)}`) },
      { label: "Add to suppressions", onSelect: () => ctx.navigate(`/suppressions?add=${encodeURIComponent(r.address)}`) },
    ];
    list.append(narrow ? outcomeStack(r, { withEvidence: true, milestones: { accepted_at: at.created_at, submitted_at: at.state === "failed" ? null : at.finished_at } }) : outcomeRow(r, { highlighted: highlight && r.address.toLowerCase() === highlight, expanded: highlight && r.address.toLowerCase() === highlight, actions, milestones: { accepted_at: at.created_at, submitted_at: at.state === "failed" ? null : at.finished_at } }));
  }
  const recipients = panel({ title: "Recipients", visible: true, right: [html`<span class="meta">${outcomeCounts(data.recipients)}</span>`, help], body: [at.state === "failed" && !at.canceled_at ? attemptFailedNote(at) : null, list], bodyPadding: false });
  q(recipients, ".panel-h h2").after(help); help.remove(); q(recipients, ".panel-h h2").insertAdjacentElement("afterend", help);

  // Message panel
  const tagsEl = e.tags && Object.keys(e.tags).length ? html`<span class="row" style="flex-wrap: wrap; gap: 4px">${Object.entries(e.tags).map(([k, v]) => html`<span class="tag">${k}=${v}</span>`)}</span>` : html`<span class="meta">none</span>`;
  const msg = panel({ title: "Message", body: html`<div class="stack">
    <div class="two-col" style="gap: 12px">${dl([{ label: "From", value: html`<span class="mono" style="font-size: 12px">${e.from}</span>` }, { label: "Reply-to", value: e.reply_to ? html`<span class="mono" style="font-size: 12px">${e.reply_to}</span>` : html`<span class="meta">none</span>` }, { label: "Tags", value: tagsEl }, ...(e.template ? [{ label: "Template", value: e.template.deleted ? html`<span>${e.template.name} <span class="meta">v${e.template.version ?? "?"} · deleted</span></span>` : html`<span><a href="/app/templates/${e.template.id}">${e.template.name}</a> <span class="meta">v${e.template.version ?? "?"}</span></span>` }] : []), { label: "Attachments", value: e.attachments?.length ? html`<span class="col" style="gap: 2px">${e.attachments.map((a) => html`<span><span class="mono" style="font-size: 12px">${a.name}</span> <span class="meta tab">${bytes(a.size)}</span></span>`)}<span class="help">Names and sizes only; Ownsend keeps attachment content only while a scheduled email waits.</span></span>` : html`<span class="meta">none</span>` }])}${dl([{ label: "Size", value: bytes(e.size_bytes) }, { label: "Request IP", value: html`<span class="mono" style="font-size: 12px">${e.request_ip}</span>` }, { label: "Key prefix", value: html`<span class="mono" style="font-size: 12px">${e.key_prefix}…</span>` }, { label: "Cloudflare status", value: html`<span class="mono" style="font-size: 12px">${at.cf_status ?? "—"}</span>` }])}</div>
    <div class="col" style="gap: 6px"><span class="lbl">Submitted headers</span>${e.headers && Object.keys(e.headers).length ? codeBlock(Object.entries(e.headers).map(([k, v]) => `${k}: ${v}`).join("\n")) : html`<span class="meta">none</span>`}</div>
  </div>` });
  const body = data.body ?? { state: "not_retained" };
  const view = viewer(body, { kind: "outbound", onRetry: () => ctx.refresh() });
  const bodyPanel = html`<div class="col" style="gap: 6px"><span class="row-between"><span class="lbl">Body</span>${body.state === "retained" && body.expires_at ? html`<span class="meta">kept until ${absUtc(body.expires_at, { seconds: false })}</span>` : ""}</span>${view}</div>`;
  // a test key's send. Recorded as delivered, never sent.
  const sandbox = at.sandbox ? html`<div class="note">${icon("info")}<span><strong>Sandbox.</strong> Made with a test key: Ownsend checks it like any other email and records the outcome a send would have had (recipients it accepts as delivered), but nothing goes to Cloudflare and nobody receives it. It is not charged to the daily budget.</span></div>` : null;
  return html`<div class="stack">${head}${sandbox}${scheduleNote(ctx, e, at)}${ids}${recipients}<div class="two-col">${msg}${bodyPanel}</div></div>`;
}

function worstChip(recipients) {
  const order = ["complained", "bounced_hard", "failed", "rejected", "suppressed", "unknown", "bounced_soft", "deferred", "accepted", "sent", "delivered"];
  const worst = [...recipients].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0];
  if (!worst) return chip("attempt", "sent");
  if (recipients.every((r) => r.status === "delivered")) return chip("recipient", "delivered", { count: recipients.length });
  const partly = partlyChip(recipients.filter((r) => r.status === "delivered").length, recipients.filter((r) => FAILED_FINAL.includes(r.status)).length, recipients.length);
  if (partly) return partly;
  const n = recipients.filter((r) => r.status === worst.status).length;
  return chip("recipient", worst.status, n > 1 ? { count: n } : {});
}

/** A scheduled email: when it leaves, and Cancel until then; or that it was canceled. */
function scheduleNote(ctx, e, at) {
  if (at.canceled_at) return html`<div class="note">${icon("info")}<span>Canceled ${absUtc(at.canceled_at, { seconds: false })}, before it was sent. Its recipients were refunded to the daily budget.</span></div>`;
  if (at.scheduled !== "scheduled") return null;
  const btn = html`<button type="button" class="btn">Cancel send</button>`;
  btn.addEventListener("click", async () => {
    const ok = await confirm({ title: "Cancel this scheduled email?", verb: "Cancel send", cancelLabel: "Keep it", consequences: [
      html`<span>“${e.subject}” is not sent; its recipients are refunded to ${e.app.name}’s daily budget.</span>`,
      "A canceled email cannot be rescheduled; the app would send it again.",
    ], onConfirm: async () => { await post(`/api/emails/${encodeURIComponent(e.id)}/cancel`); } });
    if (ok) ctx.refresh();
  });
  return html`<div class="note row-between" style="align-items: center">${icon("calendar")}<span style="flex: 1">Scheduled for ${absUtc(at.scheduled_at, { seconds: false })} (${relTime(at.scheduled_at)}). Ownsend sends it then, after checking again that the app and domain may still send.</span>${btn}</div>`;
}
