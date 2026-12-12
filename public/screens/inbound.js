// Inbound detail (04 §5). Fixture: GET /api/inbound/:id.
import { html, q, mount } from "../ui/html.js";
import { icon, toneGlyph } from "../ui/icons.js";
import { get, post } from "../api.js";
import { chip } from "../ui/chip.js";
import { panel, dl, idStrip, codeBlock, copyId } from "../ui/bits.js";
import { table } from "../ui/table.js";
import { relTime, absUtc, bytes, readable, num, safeHref } from "../ui/format.js";
import { viewer } from "../ui/viewer.js";
import { confirm, errorBox } from "../ui/dialog.js";

export const title = () => "Inbound message";
export const crumbs = () => [{ label: "Log", href: "/app/log" }, { label: "Inbound message" }];

export async function render(ctx) {
  const { data } = await get(`/api/inbound/${ctx.params.id}`);
  const i = data.inbound;
  ctx.setTitle(i.subject);
  ctx.setCrumbs([{ label: "Log", href: "/app/log" }, { label: i.subject }]);
  const replay = html`<button type="button" class="btn" disabled=${i.action.kind !== "webhook"}>Replay webhook</button>`;
  if (i.action.kind !== "webhook") replay.title = "Only messages routed to a webhook can be replayed.";
  const headerLines = (i.headers ?? "").split("\n").length;
  // The raw .eml exists only for stored messages; a forwarded one keeps metadata only.
  const dl_ = i.download_href ? html`<a class="btn" href="${safeHref(i.download_href)}" download>${icon("download")}Download raw .eml</a>` : html`<button type="button" class="btn" disabled title="Not stored: this message was forwarded or dropped, so there is no raw copy.">${icon("download")}Download raw .eml</button>`;
  const head = html`<div class="page-head"><div class="col"><h1 class="page">${i.subject}</h1><span class="row" style="flex-wrap: wrap">${chip("inbound", i.state)}<a href="/app/domains/${i.domain.id}">${i.domain.name}</a><span class="meta tab">${relTime(i.received_at)} · ${absUtc(i.received_at)}</span></span></div><div class="page-actions">${dl_}${replay}</div></div>`;
  const ids = idStrip([
    { label: "Ownsend id", id: i.id }, { label: "RFC Message-ID", id: i.rfc_message_id, keep: 8 },
    { label: "Action", value: i.action.kind === "webhook" ? html`<span>Webhook to <a href="/app/apps/${i.action.app.id}">${i.action.app.name}</a></span>` : readable(i.action.kind) },
    { label: "Rule", value: i.rule ? html`<a href="/app/domains/${i.rule.domain_id}/rules">${i.rule.name}</a>` : html`<span class="meta">domain default</span>` },
  ]);
  const authRow = (k) => html`<div class="row" style="gap: 6px">${toneGlyph(i.auth[k] === "pass" ? "good" : i.auth[k] === "none" ? "muted" : "bad")}<span style="font-weight: 500">${k.toUpperCase()}</span><span class="meta">${i.auth[k]}</span></div>`;
  const cols = html`<div class="three-col">
    ${panel({ title: "Envelope", body: dl([{ label: "From", value: html`<span class="mono" style="font-size: 12px">${i.from}</span>` }, { label: "To", value: html`<span class="mono" style="font-size: 12px">${i.to}</span>` }, { label: "Size", value: bytes(i.size_bytes) }, { label: "Stage", value: readable(i.stage) }]) })}
    ${panel({ title: "Authentication", body: html`<div class="col" style="gap: 8px">${authRow("spf")}${authRow("dkim")}${authRow("dmarc")}<span class="help">${i.auth.source}</span></div>` })}
    ${panel({ title: "Outcome", body: html`<div class="col" style="gap: 8px">${chip("inbound", i.state)}<span>${i.outcome_detail}</span></div>` })}
  </div>`;
  const body = i.body?.state === "retained" ? { ...i.body, headers: i.headers } : { ...(i.body ?? { state: "not_stored" }), headers: i.headers, download_href: i.download_href, reason: i.body?.reason ?? (i.state === "forwarded" ? "This message was forwarded, so Ownsend kept only its metadata." : undefined) };
  const lower = html`<div class="two-col"><div class="col" style="gap: 6px"><span class="lbl">Headers</span>${foldedHeaders(i.headers)}</div><div class="col" style="gap: 6px"><span class="row-between"><span class="lbl">Body</span>${i.body?.stored_until ? html`<span class="meta">Stored with parsed content until ${absUtc(i.body.stored_until, { seconds: false }).slice(0, 10)}.</span>` : ""}</span>${viewer(body, { kind: "inbound", initial: i.body?.html ? "html" : "text" })}</div></div>`;
  const t = table({ dense: true, columns: [{ label: "Time" }, { label: "Event type" }, { label: "Event id", narrowHide: true }, { label: "State" }, { label: "Attempts", num: true }, { label: "Last status", narrowHide: true }, { label: "Next retry", narrowHide: true }, { label: "Endpoint snapshot", narrowHide: true }],
    toolbar: { title: "Webhook deliveries" }, empty: { text: i.action.kind === "webhook" ? "No delivery recorded yet." : "This message was not routed to a webhook." },
    renderRow: (r) => html`<tr><td><span class="meta" title="${absUtc(r.at)}">${relTime(r.at)}</span></td><td class="mono">${r.event_type}</td><td class="narrow-hide">${copyId(r.event_id, { label: "event id" })}</td><td>${chip("delivery", r.state)}</td><td class="num tab">${num(r.attempts)}</td><td class="mono narrow-hide">${r.last_status ?? "—"}</td><td class="narrow-hide"><span class="meta">${r.next_retry_at ? relTime(r.next_retry_at) : "—"}</span></td><td class="narrow-hide"><span class="mono ellipsis" style="font-size: 12px; max-width: 220px; display: inline-block; vertical-align: middle" title="${r.endpoint}">${r.endpoint}</span></td></tr>` });
  t.setRows(data.deliveries ?? []);
  const replayErr = html`<div class="hidden"></div>`;
  replay.addEventListener("click", async () => {
    replayErr.classList.add("hidden");
    const d = data.deliveries?.[0];
    // confirm() keeps the dialog open with the error when the replay request fails; the catch covers everything else.
    try {
      const ok = await confirm({ title: "Replay this webhook delivery?", verb: "Replay", danger: false, consequences: [d ? html`<span>Event <span class="mono">${d.event_id}</span> (<span class="mono">${d.event_type}</span>) is posted again with the same event id.</span>` : "The inbound.received event is posted again with the same event id.", "The receiving app may process this event twice; replay does not re-run the rule."],
        onConfirm: async () => { if (d) await post(`/api/apps/${i.action.app.id}/deliveries/${d.id}/replay`); } });
      if (ok) ctx.refresh();
    } catch (e) { mount(replayErr, errorBox(e)); replayErr.classList.remove("hidden"); }
  });
  return html`<div class="stack">${head}${replayErr}${ids}${cols}${lower}${t.el}</div>`;
}

/** The header block folded to a few lines, with a button to show all of them (the copy button copies everything either way). */
function foldedHeaders(text) {
  const lines = (text ?? "").split("\n").length;
  const block = codeBlock(text);
  if (lines <= 12) return block;
  const wrap = html`<div class="fold folded"></div>`;
  const btn = html`<button type="button" class="btn btn-sm" style="align-self: flex-start">Show all ${lines} lines</button>`;
  btn.addEventListener("click", () => { const open = wrap.classList.toggle("folded"); btn.textContent = open ? `Show all ${lines} lines` : "Show less"; });
  wrap.append(block, btn);
  return wrap;
}
