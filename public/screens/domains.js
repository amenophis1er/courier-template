// Domains list (04 §8.1). Live: GET /api/domains (id, name, sendable, removed_at). Per-domain detail columns
// (zone, receiving, onboarding stage, events, apps granted) come from GET /api/domains/:id, fixture until it ships.
import { html, q } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, del } from "../api.js";
import { chip } from "../ui/chip.js";
import { table, kebab } from "../ui/table.js";
import { menu } from "../ui/popover.js";
import { relTime, absUtc, num } from "../ui/format.js";
import { confirm } from "../ui/dialog.js";
import { STAGES, STAGE_NAMES } from "./add-domain.js";
import { explainDnsReason } from "../ui/reasons.js";

/** The step a domain waits on: its stage is the last one done. */
export const nextStepName = (stage) => { const i = STAGES.findIndex((s) => s.key === stage); return i >= 0 ? STAGES[i + 1]?.name ?? STAGE_NAMES[stage] : stage; };

export const title = () => "Domains";

export async function render(ctx) {
  const add = html`<a class="btn btn-primary" href="/app/domains/add">Add domain</a>`;
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Domains</h1><span class="meta">Sending domains verified through Cloudflare; receiving through Email Routing.</span></div><div class="page-actions">${add}</div></div></div>`;
  const t = table({
    columns: [{ label: "Domain" }, { label: "Zone", narrowHide: true }, { label: "Sending" }, { label: "Receiving" }, { label: "Onboarding", narrowHide: true }, { label: "Events last seen", narrowHide: true }, { label: "Apps granted", num: true, narrowHide: true }, { label: "", cls: "actions" }],
    toolbar: { title: "Domains" },
    empty: { text: "Add a domain you control in this Cloudflare account; Ownsend adds the records and verifies it.", action: html`<a class="btn btn-primary" href="/app/domains/add">Add domain</a>` },
    renderRow: (d) => row(d, ctx, load),
  });
  page.append(t.el);
  async function load() {
    t.setLoading(4);
    try {
      const { data } = await get("/api/domains");
      const list = data.domains.filter((d) => !d.removed_at);
      // Enrich each row from the detail route (parallel; a failure leaves the row with its list fields only).
      const rows = await Promise.all(list.map(async (d) => { try { const { data: det } = await get(`/api/domains/${d.id}`); return { ...d, ...det.domain, det }; } catch { return d; } }));
      t.setCount(`${rows.length}`);
      t.setRows(rows);
    } catch (e) { t.setError(e, load); }
  }
  await load();
  return page;
}

function row(d, ctx, reload) {
  const href = `/app/domains/${d.id}`;
  const sending = d.sending ?? (d.sendable ? "verified" : "pending");
  const stage = d.stage ?? d.onboarding;
  const tr = html`<tr>
    <td><a class="rowlink" href="${href}">${d.name}</a></td>
    <td class="mono narrow-hide">${d.zone ?? "—"}</td>
    <td class="tall"><span class="col" style="gap: 2px; align-items: flex-start">${chip("sending", sending)}${sending === "pending" && d.pending_reason ? html`<span class="meta">${explainDnsReason(d.pending_reason)}</span>` : ""}</span></td>
    <td>${d.receiving ? chip("receiving", d.receiving) : html`<span class="meta">—</span>`}</td>
    <td class="narrow-hide">${!stage || stage === "done" ? html`<span class="meta">done</span>` : html`<span class="row">${chip("onboarding", stage, { label: stage === "failed" ? "Stopped" : `Next: ${nextStepName(stage)}` })}<a class="btn btn-sm btn-primary" href="${href}/add">Resume</a></span>`}</td>
    <td class="narrow-hide">${d.events_last_seen ? html`<span class="meta" title="${absUtc(d.events_last_seen)}">${relTime(d.events_last_seen)}</span>` : html`<span class="meta">${!d.det ? "—" : d.det.events?.silent ? "none since the last send" : d.det.sending?.last_send_at ? "none yet" : "no sends yet"}</span>`}</td>
    <td class="num tab narrow-hide">${d.apps_granted !== undefined ? num(d.apps_granted) : "—"}</td>
    <td class="actions"></td>
  </tr>`;
  q(tr, ".actions").append(kebab(`Actions for ${d.name}`, (b) => menu(b, [
    { label: "Open", onSelect: () => ctx.navigate(href) },
    { label: "Rules", onSelect: () => ctx.navigate(`${href}/rules`) },
    { label: "Remove domain", danger: true, disabled: (d.apps_granted ?? 0) > 0, title: (d.apps_granted ?? 0) > 0 ? "Remove the app grants first." : undefined, onSelect: () => removeDomain(d).then((ok) => ok && reload()) },
  ]), 28));
  return tr;
}

export async function removeDomain(d) {
  // What stays at Cloudflare comes from the plan: records Ownsend did not create, and _dmarc, which Cloudflare
  // leaves behind when the sending domain goes. Without the plan the dialog still works, with the general sentence only.
  let keeps = [];
  try { keeps = (await get(`/api/domains/${d.id}/remove-plan`)).data.keeps ?? []; } catch { /* the general sentence covers it */ }
  return confirm({ title: `Remove ${d.name}?`, verb: "Remove domain", consequences: [
    html`<span>Ownsend stops sending from <span class="mono">${d.name}</span> and removes it from Cloudflare Email Sending.</span>`,
    "Inbound rules on this domain are turned off and the catch-all Ownsend set is removed.",
    "DNS records, the sending domain, the event subscription and the catch-all Ownsend created are deleted at Cloudflare; anything that existed before Ownsend stays.",
    ...(keeps.length ? [html`<span class="col" style="gap: 2px"><span>Stays at Cloudflare:</span><ul class="list">${keeps.map((k) => html`<li class="wrap">${k}</li>`)}</ul></span>`] : []),
    "The log keeps its rows.",
  ], phrase: d.name, onConfirm: async () => { const { data } = await del(`/api/domains/${d.id}`); if (data && data.removed === false) throw new Error(`Removal incomplete: ${(data.errors || []).join("; ")}. The domain stays until Remove succeeds.`); } });
}
