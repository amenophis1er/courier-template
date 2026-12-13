// Suppressions (04 §9): Cloudflare's list read through Ownsend. Fixture: GET/POST/DELETE /api/suppressions, refresh.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post, del } from "../api.js";
import { filterChip } from "../ui/chip.js";
import { table } from "../ui/table.js";
import { asOf } from "../ui/bits.js";
import { tooltip } from "../ui/popover.js";
import { relTime, absUtc, readable, middle, qs } from "../ui/format.js";
import { define } from "../ui/glossary.js";
import { filterDropdown } from "../ui/filter.js";
import { field, input, isEmail } from "../ui/forms.js";
import { formDialog, confirm } from "../ui/dialog.js";

export const title = () => "Suppressions";
const REASONS = ["bounce_hard", "bounce_soft", "complaint", "manual", "courier_probe"];
const SOURCES = ["cloudflare", "owner", "courier"];

export async function render(ctx) {
  const f = { reason: list(ctx.query.reason), source: list(ctx.query.source), scope: list(ctx.query.scope), address: ctx.query.address ?? "" };
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Suppressions</h1><span class="meta" role="status"></span></div><div class="page-actions"></div></div></div>`;
  const stamp = q(page, ".page-head .meta");
  const addBtn = html`<button type="button" class="btn btn-primary">Add</button>`;
  const stampSlot = html`<span></span>`;
  q(page, ".page-actions").append(stampSlot, addBtn);
  const apply = () => { history.replaceState(null, "", `/app/suppressions${qs(f)}`); load(); };
  const scopeDd = filterDropdown({ label: "Scope", options: [{ value: "account", label: "Account" }], values: f.scope, onChange: (v) => { f.scope = v; apply(); } });
  const reasonDd = filterDropdown({ label: "Reason", options: REASONS.map((r) => ({ value: r, label: reasonLabel(r), meta: r })), values: f.reason, onChange: (v) => { f.reason = v; apply(); } });
  const sourceDd = filterDropdown({ label: "Source", options: SOURCES.map((s) => ({ value: s, label: readable(s), meta: s })), values: f.source, onChange: (v) => { f.source = v; apply(); } });
  const addr = html`<label class="field" style="width: 220px"><span class="glyph" style="color: var(--c-text-meta)">${icon("search")}</span><span class="sr-only">Address</span><input type="search" placeholder="Address" autocomplete="off"></label>`;
  q(addr, "input").value = f.address;
  q(addr, "input").addEventListener("keydown", (e) => { if (e.key === "Enter") { f.address = e.target.value.trim(); apply(); } });
  const chipsRow = html`<div class="row hidden" style="flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--c-border)"></div>`;
  const t = table({
    columns: [{ label: "Address" }, { label: "Scope", narrowHide: true }, { label: "Reason" }, { label: "Source", narrowHide: true }, { label: "Expires", narrowHide: true }, { label: "Last hit", narrowHide: true }, { label: "Synced", narrowHide: true }, { label: "", cls: "actions" }],
    toolbar: { title: "Entries", right: [scopeDd, reasonDd, sourceDd, addr] },
    empty: { text: "No suppressed address. Hard bounces and complaints are added by Cloudflare as they happen." },
    emptyFiltered: { onClear: () => { f.reason = []; f.source = []; f.scope = []; f.address = ""; reasonDd.setValues([]); sourceDd.setValues([]); scopeDd.setValues([]); q(addr, "input").value = ""; apply(); } },
    renderRow: (s) => row(s),
  });
  t.toolbar.insertAdjacentElement("afterend", chipsRow);
  page.append(t.el);

  async function load() {
    chipsRow.replaceChildren();
    const items = [];
    for (const r of f.reason) items.push([`Reason = ${reasonLabel(r)}`, () => { f.reason = f.reason.filter((x) => x !== r); reasonDd.setValues(f.reason); }]);
    for (const s of f.source) items.push([`Source = ${readable(s)}`, () => { f.source = f.source.filter((x) => x !== s); sourceDd.setValues(f.source); }]);
    if (f.address) items.push([`Address contains ${f.address}`, () => { f.address = ""; q(addr, "input").value = ""; }]);
    for (const [l, rm] of items) chipsRow.append(filterChip(l, () => { rm(); apply(); }));
    chipsRow.classList.toggle("hidden", !items.length);
    t.setLoading(5);
    try {
      const { data } = await get(`/api/suppressions${qs(f)}`);
      stamp.textContent = `Cloudflare’s list, read through Ownsend. ${data.total} ${data.total === 1 ? "entry" : "entries"}.`;
      mount(stampSlot, asOf({ at: data.as_of, refreshLabel: "Refresh now", onRefresh: async () => { await post("/api/suppressions/refresh"); load(); } }));
      t.setCount(`${data.suppressions.length}`);
      t.setRows(data.suppressions, { filtered: items.length > 0 });
    } catch (e) { t.setError(e, load); }
  }
  function row(s) {
    const tr = html`<tr>
      <td class="mono">${s.address}</td>
      <td class="narrow-hide">${s.scope === "account" ? "Account" : html`<span class="mono">${s.scope}</span>`}</td>
      <td>${reasonLabel(s.reason)}</td>
      <td class="narrow-hide">${readable(s.source)}</td>
      <td class="tab narrow-hide">${s.expires_at ? html`<span title="${absUtc(s.expires_at)}">${relTime(s.expires_at)}</span>` : html`<span class="meta">never</span>`}</td>
      <td class="narrow-hide">${s.last_hit ? html`<a class="mono" style="font-size: 12px" href="/app/log/emails/${s.last_hit.id}" title="${absUtc(s.last_hit.at)}">${middle(s.last_hit.id, 6)}</a>` : html`<span class="meta">—</span>`}</td>
      <td class="narrow-hide"><span class="meta" title="${absUtc(s.synced_at)}">${relTime(s.synced_at)}</span></td>
      <td class="actions"></td>
    </tr>`;
    const cell = q(tr, ".actions");
    if (s.probe && !s.leftover) cell.append(tooltip(html`<span class="meta help-term" tabindex="0">Probe address</span>`, define("probe")));
    else if (s.read_only) cell.append(tooltip(html`<span class="meta help-term" tabindex="0">Read-only</span>`, define("read_only")));
    else { const b = html`<button type="button" class="btn btn-sm">Remove</button>`; b.addEventListener("click", () => remove(s)); cell.append(b); }
    return tr;
  }
  async function remove(s) {
    // The test address of a domain that was removed before removals took it along: nobody's mailbox, so no consent to ask for.
    if (s.leftover) {
      if (await confirm({ title: `Remove ${s.address} from suppressions?`, verb: "Remove suppression",
        consequences: ["This is the test address Ownsend made for a domain that is no longer here. It is nobody's mailbox.", "It is taken off the suppression list of your Cloudflare account."],
        onConfirm: async () => { await del(`/api/suppressions/${s.id}`); } })) load();
      return;
    }
    const ok = await confirm({ title: `Remove ${s.address} from suppressions?`, verb: "Remove suppression",
      consequences: [html`<span>Ownsend sends to <span class="mono">${s.address}</span> again from the next request.</span>`, "If the address bounces or complains again, Cloudflare suppresses it again on its own.", "Only remove an address whose owner asked for mail again."],
      phrase: "the recipient has re-consented", onConfirm: async () => { await del(`/api/suppressions/${s.id}`); } });
    if (ok) load();
  }
  async function add(prefill = "") {
    const af = field({ label: "Address", control: input({ value: prefill, placeholder: "name@example.com", mono: true }), help: "One full address. Ownsend leaves it out of every send; a request with no other recipient is refused with 422 all_recipients_suppressed." });
    const { done } = formDialog({ title: "Add a suppression", submitLabel: "Add", fields: [af.el], onSubmit: async () => {
      const v = af.control.value.trim().toLowerCase();
      if (!isEmail(v)) { af.setError("Enter one full address, such as name@example.com."); throw new Error("Fix the address."); }
      await post("/api/suppressions", { address: v });
    } });
    if (await done) load();
  }
  addBtn.addEventListener("click", () => add());
  await load();
  if (ctx.query.add) { history.replaceState(null, "", "/app/suppressions"); add(ctx.query.add); }
  return page;
}
const list = (s) => (s ? String(s).split(",").filter(Boolean) : []);
function reasonLabel(r) { return { bounce_hard: "Hard bounce", bounce_soft: "Soft bounce", complaint: "Complaint", manual: "Added by hand", courier_probe: "Ownsend’s test address" }[r] ?? readable(r); }
