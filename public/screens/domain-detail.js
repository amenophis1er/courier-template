// Domain detail (04 §8.3): Sending · Receiving · Rules (staged edit, 05 §14) · Apps.
// Fixture: GET /api/domains/:id, GET|PUT /api/domains/:id/rules, DELETE /api/domains/:id.
import { html, q, mount } from "../ui/html.js";
import { icon, toneGlyph } from "../ui/icons.js";
import { get, put, post } from "../api.js";
import { chip, tag } from "../ui/chip.js";
import { panel, dl, tabs, stageRail } from "../ui/bits.js";
import { dnsTable } from "../ui/dns.js";
import { table } from "../ui/table.js";
import { openDrawer } from "../ui/drawer.js";
import { relTime, absUtc, num, readable } from "../ui/format.js";
import { field, input, textarea, numberWithUnit, segmented, select, toggle } from "../ui/forms.js";
import { confirm, errorBox } from "../ui/dialog.js";
import { STAGES } from "./add-domain.js";
import { removeDomain, nextStepName } from "./domains.js";
import { explainDnsInline } from "../ui/reasons.js";

const TABS = [["sending", "Sending"], ["receiving", "Receiving"], ["rules", "Rules"], ["apps", "Apps"]];
export const title = () => "Domain";
export const crumbs = () => [{ label: "Domains", href: "/app/domains" }, { label: "Domain" }];

export async function render(ctx) {
  const id = ctx.params.id;
  const tab = TABS.some((t) => t[0] === ctx.params.tab) ? ctx.params.tab : "sending";
  const { data } = await get(`/api/domains/${id}`);
  const d = data.domain;
  ctx.setCrumbs([{ label: "Domains", href: "/app/domains" }, { label: d.name }]);
  ctx.setTitle(d.name);
  const remove = html`<button type="button" class="btn" disabled=${data.grants.length > 0}>Remove domain</button>`;
  if (data.grants.length) remove.title = `Granted to ${data.grants.map((g) => g.name).join(", ")}. Remove the grants first.`;
  remove.addEventListener("click", async () => { if (await removeDomain(d)) ctx.navigate("/domains"); });
  const head = html`<div class="page-head"><div class="col"><h1 class="page">${d.name}</h1><span class="meta">zone <span class="mono">${d.zone}</span></span></div><div class="page-actions">${chip("sending", d.sending)}${chip("receiving", d.receiving)}${remove}</div></div>`;
  const page = html`<div class="stack">${head}</div>`;
  if (d.stage && d.stage !== "done") page.append(html`<div class="warnbox">${icon("warning")}<span class="grow">${onboardingNotice(d, data)}</span><a class="btn btn-sm btn-primary" href="/app/domains/${id}/add">${data.failed ? "Resume" : "Continue"}</a></div>`);
  const body = html`<div class="stack"></div>`;
  page.append(tabs(TABS.map(([k, l]) => ({ key: k, label: l, href: `/app/domains/${id}${k === "sending" ? "" : "/" + k}` })), tab, "Sections", body));
  page.append(body);
  const views = { sending: sendingTab, receiving: receivingTab, rules: rulesTab, apps: appsTab };
  mount(body, await views[tab](data, ctx));
  return page;
}

/** What adding the domain waits on, in words: a stop with its reason, Cloudflare's DNS check, or the next step. */
function onboardingNotice(d, data) {
  if (data.failed?.key === "remove") return html`<span>Removing this domain did not finish${data.failed.error ? `: ${explainDnsInline(data.failed.error)}` : ""}.</span>`;
  if (data.failed) return html`<span>Adding this domain stopped at <b>${STAGES.find((s) => s.key === data.failed.key)?.name ?? data.failed.key}</b>${data.failed.error ? `: ${explainDnsInline(data.failed.error)}` : ""}.</span>`;
  const checked = data.sending?.checked_at;
  if (d.stage === "records_added" && d.sending === "verified") return html`<span>Cloudflare verified the records; the next step is <b>${nextStepName(d.stage)}</b>.</span>`;
  if (d.stage === "records_added") return html`<span>The records are in place; Cloudflare has not verified them yet${d.pending_reason && d.pending_reason !== "DNS unconfigured" ? ` (${explainDnsInline(d.pending_reason)})` : ""}. ${checked ? html`<span class="meta" title="${absUtc(checked)}">Last checked ${relTime(checked)}.</span>` : ""}</span>`;
  return html`<span>Adding this domain is not finished; the next step is <b>${nextStepName(d.stage)}</b>.</span>`;
}

function sendingTab(data) {
  const s = data.sending, d = data.domain;
  const facts = panel({ title: "Sending", body: dl([
    { label: "Status", value: chip("sending", d.sending) },
    { label: "Verified", value: s.verified_at ? html`<span title="${absUtc(s.verified_at)}">${relTime(s.verified_at)}</span>` : html`<span class="meta">not yet</span>` },
    { label: "Last send", value: s.last_send_at ? html`<span title="${absUtc(s.last_send_at)}">${relTime(s.last_send_at)}</span>` : html`<span class="meta">no sends yet</span>` },
    { label: "24 h", value: html`<span class="tab">${num(s.sent_24h)} sent · ${num(s.delivered_24h)} delivered · ${num(s.bounced_24h)} bounced</span>` },
    ...(data.events.last_seen_at || data.events.silent || s.sent_24h || s.last_send_at ? [{ label: "Events", value: data.events.last_seen_at ? html`<span title="${absUtc(data.events.last_seen_at)}">last seen ${relTime(data.events.last_seen_at)}</span>` : data.events.silent ? html`<span class="row">${toneGlyph("warning")}<span>sent in the last 24 h but no event since</span></span>` : data.sending?.sent_24h ? html`<span class="meta">waiting for the first event; it usually comes within a minute of a send</span>` : html`<span class="meta">none seen yet</span>` }] : []),
  ]) });
  return [facts, dnsTable(data.records, { domain: d.name, postAdd: true })];
}

async function receivingTab(data, ctx) {
  const r = data.receiving, d = data.domain;
  const on = d.receiving !== "off";
  const errSlot = html`<div class="hidden"></div>`;
  const btn = html`<button type="button" class="btn ${on ? "" : "btn-primary"}">${on ? "Disable receiving" : "Enable receiving"}</button>`;
  // The plan says what enabling would do to the zone and whether Cloudflare's state allows it (foreign MX, a catch-all in use).
  let plan = null;
  if (!on) {
    try { plan = (await get(`/api/domains/${d.id}/receiving`)).data; } catch (e) { mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); }
    if (plan && !plan.can_enable) { btn.disabled = true; btn.title = plan.refusal ?? "Cannot enable right now."; }
  }
  const sub = d.name === d.zone ? null : d.zone;
  const how = on
    ? html`<span class="help">Mail to <span class="mono">*@${d.name}</span> reaches Ownsend: rules first, then the catch-all above. Disabling removes only what Ownsend added${sub ? " for this subdomain" : ""}; other routing in the zone stays.</span>`
    : html`<span class="stack-sm"><span class="help">Enabling adds Email Routing MX records for <span class="mono">${d.name}</span>${sub ? html`<span> only (the zone <span class="mono">${sub}</span> keeps its own mail)</span>` : ""} and points the zone's catch-all at Ownsend, so mail to <span class="mono">*@${d.name}</span> follows the rules and the catch-all above.</span>${plan?.refusal ? html`<span class="help err-x">Cannot enable yet: ${plan.refusal}</span>` : ""}</span>`;
  btn.addEventListener("click", async () => {
    const consequences = on
      ? ["Ownsend's MX records for this domain are deleted; the zone's catch-all goes back to what it was.", "Mail sent to this domain bounces at the sender until routing is set up again.", "Rules are kept, and do not run while receiving is off."]
      : [`Email Routing MX records are added for ${d.name}.`, "The zone's catch-all rule is set to the Ownsend Worker (the previous one is saved and restored on disable).", `Unmatched mail follows the domain default: ${readable(r.catchall)}.`];
    const ok = await confirm({ title: on ? `Disable receiving on ${d.name}?` : `Enable receiving on ${d.name}?`, consequences, verb: on ? "Disable" : "Enable", danger: on });
    if (!ok) return;
    btn.disabled = true; btn.setAttribute("aria-busy", "true");
    try { await post(`/api/domains/${d.id}/receiving`, on ? { enabled: false } : { enabled: true, default: r.catchall === "drop" ? "drop" : "forward_owner" }); ctx.navigate(`/domains/${d.id}/receiving`, { replace: true }); }
    catch (e) { btn.disabled = false; btn.removeAttribute("aria-busy"); mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); }
  });
  return panel({ title: "Receiving", body: html`<div class="stack">${dl([
    { label: "Status", value: html`<span class="row">${chip("receiving", d.receiving)}${r.reason ? html`<span class="meta">${r.reason}</span>` : ""}</span>` },
    { label: "Catch-all", value: html`<span><span class="tag">${readable(r.catchall)}</span> <span class="meta">owned by Ownsend; change it in Rules</span></span>` },
    { label: "Event subscription", value: r.subscription === "active" ? "active" : r.subscription === "missing" ? html`<span class="row">${toneGlyph("warning")}<span>missing: Ownsend puts it back at its next check of this domain</span></span>` : html`<span class="meta">none</span>` },
    { label: "24 h", value: html`<span class="tab">${num(r.inbound_24h)} inbound messages</span>` },
  ])}${how}${errSlot}<div class="row">${btn}</div></div>` });
}

function appsTab(data, ctx) {
  const t = table({ columns: [{ label: "App" }, { label: "Default from" }], toolbar: { title: "Apps granted" }, empty: { text: "No app may send from this domain yet. Grant it from an app’s Sending tab." },
    renderRow: (g) => html`<tr><td><a class="rowlink" href="/app/apps/${g.id}">${g.name}</a></td><td>${g.default_from_uses_domain ? html`<span class="meta">uses this domain</span>` : html`<span class="meta">—</span>`}</td></tr>` });
  t.setCount(`${data.grants.length}`); t.setRows(data.grants);
  return t.el;
}

/* ---------- Rules: staged edit ---------- */
async function rulesTab(data, ctx) {
  const d = data.domain;
  const { data: rd } = await get(`/api/domains/${d.id}/rules`);
  const original = JSON.parse(JSON.stringify(rd.rules));
  let rules = JSON.parse(JSON.stringify(rd.rules));
  let catchall = rd.catchall;
  const changes = () => {
    const out = [];
    const byId = Object.fromEntries(original.map((r) => [r.id, r]));
    rules.forEach((r, i) => {
      const o = byId[r.id];
      if (!o) { out.push({ kind: "add", r }); return; }
      const oi = original.indexOf(o);
      const diff = ["name", "match", "local_part", "sender_filter", "max_size_mb", "action", "target", "enabled"].filter((k) => JSON.stringify(o[k]) !== JSON.stringify(r[k]));
      if (diff.length) out.push({ kind: "edit", r, diff });
      else if (oi !== i) out.push({ kind: "move", r, from: oi, to: i });
    });
    for (const o of original) if (!rules.find((r) => r.id === o.id)) out.push({ kind: "remove", r: o });
    if (catchall !== rd.catchall) out.push({ kind: "catchall", from: rd.catchall, to: catchall });
    return out;
  };
  const wrap = html`<div class="stack"></div>`;
  const render = () => {
    const ch = changes();
    const addBtn = html`<button type="button" class="btn">Add rule</button>`;
    addBtn.addEventListener("click", () => editRule(null));
    const t = table({
      columns: [{ label: "#" }, { label: "Order", narrowHide: true }, { label: "Enabled" }, { label: "Name" }, { label: "Match" }, { label: "Sender filter", narrowHide: true }, { label: "Size cap", num: true, narrowHide: true }, { label: "Action" }, { label: "Hits", num: true, narrowHide: true }, { label: "Last hit", narrowHide: true }, { label: "", cls: "actions" }],
      toolbar: { title: "Rules", left: [html`<span class="meta">first match wins · actions are terminal</span>`], right: [ch.length ? html`<span class="meta">Editing · changes apply on Save</span>` : null, addBtn] },
      empty: { text: "No rule yet. Mail to this domain follows the domain default above." },
      renderRow: (r) => ruleRow(r, ch),
    });
    t.setRows(rules);
    // Rules removed in this edit stay visible, struck through, until Save; Restore puts one back where it was.
    for (const c of ch.filter((x) => x.kind === "remove")) {
      const r = c.r;
      const restore = html`<button type="button" class="btn btn-sm">Restore</button>`;
      restore.addEventListener("click", () => { const at = Math.min(original.indexOf(r), rules.length); rules.splice(at, 0, JSON.parse(JSON.stringify(r))); render(); });
      t.tbody.append(html`<tr class="removed">
        <td class="meta tab">—</td><td class="narrow-hide"></td><td><span class="meta">${r.enabled ? "On" : "Off"}</span></td>
        <td><span class="row"><span class="struck">${r.name}</span>${tag("removed")}</span></td>
        <td><span class="col struck" style="gap: 0"><span class="meta">${r.match === "wildcard" ? "wildcard" : "exact"}</span><span class="mono" style="font-size: 12px">${r.local_part}@${d.name}</span></span></td>
        <td class="mono narrow-hide struck">${r.sender_filter || html`<span class="meta">any</span>`}</td>
        <td class="num tab narrow-hide struck">${r.max_size_mb} MB</td>
        <td><span class="row struck"><span class="tag" style="font-weight: 600">${readable(r.action)}</span>${r.target ? html`<span class="mono" style="font-size: 12px">${r.target}</span>` : ""}</span></td>
        <td class="num tab narrow-hide struck">${num(r.hits)}</td>
        <td class="narrow-hide"><span class="meta">${r.last_hit_at ? relTime(r.last_hit_at) : "never"}</span></td>
        <td class="actions"><span class="row" style="gap: 4px">${restore}</span></td>
      </tr>`);
    }
    // Catch-all pinned row
    const ca = select({ options: [{ value: "drop", label: "Drop" }, { value: "forward_owner", label: "Forward to owner" }, { value: "store", label: "Store" }], value: catchall, onChange: (v) => { catchall = v; render(); }, ariaLabel: "Domain default action" });
    ca.style.width = "200px"; ca.style.height = "32px";
    t.tbody.append(html`<tr class="${catchall !== rd.catchall ? "changed" : ""}"><td class="meta">—</td><td class="narrow-hide"></td><td><span class="meta">always</span></td><td><span class="row">Domain default (catch-all)${catchall !== rd.catchall ? tag("changed") : ""}</span></td><td><span class="meta">everything else</span></td><td class="narrow-hide"></td><td class="narrow-hide"></td><td>${ca}</td><td class="narrow-hide"></td><td class="narrow-hide"></td><td></td></tr>`);
    const notice = html`<div class="note">${icon("info")}<span>Rules route mail to <span class="mono">${d.name}</span> only. Forward destinations must be verified in <a href="${rd.destinations_url ?? "https://dash.cloudflare.com/?to=/:account/email-service/routing/destination-addresses"}" data-ext target="_blank" rel="noreferrer">Cloudflare Email Routing</a> (or added from the rule drawer). Mail sent to an <a href="/app/apps">app</a> is posted to its webhook when it has one, and the app can always list it over its API key.</span></div>`;
    const parts = [t.el, notice];
    if (ch.length) {
      const list = html`<ul></ul>`;
      for (const c of ch) list.append(html`<li>${impact(c)}</li>`);
      const discard = html`<button type="button" class="btn">Discard</button>`;
      const save = html`<button type="button" class="btn btn-primary">Save ${ch.length} ${ch.length === 1 ? "change" : "changes"}</button>`;
      const errSlot = html`<div class="hidden"></div>`;
      discard.addEventListener("click", async () => {
        const ok = await confirm({ title: `Discard ${ch.length} staged ${ch.length === 1 ? "change" : "changes"} to rules on ${d.name}?`, verb: "Discard changes", cancelLabel: "Keep editing", consequences: ["Nothing was saved; the rules return to what Cloudflare and Ownsend have now."], onConfirm: async () => {} });
        if (ok) { rules = JSON.parse(JSON.stringify(original)); catchall = rd.catchall; render(); }
      });
      save.addEventListener("click", async () => {
        save.disabled = true; discard.disabled = true; save.setAttribute("aria-busy", "true"); save.textContent = "Saving…";
        try { await put(`/api/domains/${d.id}/rules`, { rules, catchall }); ctx.refresh(); }
        catch (e) { save.disabled = false; discard.disabled = false; save.removeAttribute("aria-busy"); save.textContent = "Try again"; mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); }
      });
      parts.push(html`<div class="savebar"><div class="col" style="gap: 4px"><span style="font-weight: 500">Impact of ${ch.length} staged ${ch.length === 1 ? "change" : "changes"}</span>${list}${errSlot}</div><div class="row">${discard}${save}</div></div>`);
    }
    mount(wrap, parts);
  };
  function ruleRow(r, ch) {
    const i = rules.indexOf(r);
    const c = ch.find((x) => x.r?.id === r.id);
    const up = html`<button type="button" class="btn btn-ghost btn-icon btn-28" aria-label="Move ${r.name} up" disabled=${i === 0}>${icon("up")}</button>`;
    const down = html`<button type="button" class="btn btn-ghost btn-icon btn-28" aria-label="Move ${r.name} down" disabled=${i === rules.length - 1}><span style="display: inline-flex; transform: scaleY(-1)">${icon("up")}</span></button>`;
    up.addEventListener("click", () => { [rules[i - 1], rules[i]] = [rules[i], rules[i - 1]]; render(); });
    down.addEventListener("click", () => { [rules[i + 1], rules[i]] = [rules[i], rules[i + 1]]; render(); });
    const sw = html`<button type="button" role="switch" class="switch" aria-checked="${r.enabled}" aria-label="Enabled: ${r.name}"></button>`;
    sw.addEventListener("click", () => { r.enabled = !r.enabled; render(); });
    const edit = html`<button type="button" class="btn btn-sm">Edit</button>`;
    edit.addEventListener("click", () => editRule(r));
    const rm = html`<button type="button" class="btn btn-sm">Remove</button>`;
    rm.addEventListener("click", () => { rules = rules.filter((x) => x !== r); render(); });
    return html`<tr class="${c ? "changed" : ""}">
      <td class="meta tab">${i + 1}</td>
      <td class="narrow-hide"><span class="row" style="gap: 2px">${up}${down}</span></td>
      <td><span class="row">${sw}<span class="meta">${r.enabled ? "On" : "Off"}</span></span></td>
      <td><span class="row">${r.name}${c ? tag(c.kind === "move" ? "moved" : c.kind === "add" ? "new" : "changed") : ""}</span></td>
      <td><span class="col" style="gap: 0"><span class="meta">${r.match === "wildcard" ? "wildcard" : "exact"}</span><span class="mono" style="font-size: 12px">${r.local_part}@${d.name}</span></span></td>
      <td class="mono narrow-hide">${r.sender_filter || html`<span class="meta">any</span>`}</td>
      <td class="num tab narrow-hide">${r.max_size_mb === null || r.max_size_mb === undefined ? html`<span class="meta" title="The inbound size cap in Settings applies">global</span>` : `${r.max_size_mb} MB`}</td>
      <td>${(() => {
        // A rule to an app without an active webhook still gives the app its mail (listed over the API); say there is no post.
        const app = r.action === "webhook" && r.target_id ? rd.apps.find((a) => a.id === r.target_id) : null;
        const hookOff = r.action === "webhook" && r.target_id && !app?.webhook;
        return hookOff
          ? html`<span class="row" title="${r.target} has no active webhook, so matching mail is stored for it: the app lists it with GET /api/inbound. Set a webhook on the app to have it posted too."><span class="tag" style="font-weight: 600">App</span><span class="mono" style="font-size: 12px">${r.target}</span><span class="meta">no webhook</span></span>`
          : html`<span class="row"><span class="tag" style="font-weight: 600">${r.action === "webhook" ? "App" : readable(r.action)}</span>${r.target ? html`<span class="mono" style="font-size: 12px">${r.target}</span>` : ""}</span>`;
      })()}</td>
      <td class="num tab narrow-hide">${num(r.hits)}</td>
      <td class="narrow-hide"><span class="meta" title="${r.last_hit_at ? absUtc(r.last_hit_at) : ""}">${r.last_hit_at ? relTime(r.last_hit_at) : "never"}</span></td>
      <td class="actions"><span class="row" style="gap: 4px">${edit}${rm}</span></td>
    </tr>`;
  }
  function impact(c) {
    const addr = (r) => html`<span class="mono">${r.local_part}@${d.name}</span>`;
    switch (c.kind) {
      case "add": return html`<span>Mail to ${addr(c.r)} will ${verb(c.r)} once saved${c.r.sender_filter ? ` (senders matching ${c.r.sender_filter})` : ""}.</span>`;
      case "remove": return html`<span>“${c.r.name}” is deleted; mail to ${addr(c.r)} falls through to the next rule or the domain default (${readable(catchall)}).</span>`;
      case "move": return html`<span>“${c.r.name}” moves from position ${c.from + 1} to ${c.to + 1}; a message matching several rules follows the first.</span>`;
      case "catchall": return html`<span>Mail matching no rule changes from ${readable(c.from)} to ${readable(c.to)}.</span>`;
      default: return html`<span>“${c.r.name}” changes ${c.diff.map(readable).join(", ").toLowerCase()}${c.diff.includes("enabled") ? (c.r.enabled ? "; it starts matching" : "; it stops matching, mail falls through") : ""}.</span>`;
    }
  }
  const verb = (r) => ({ forward: `be forwarded to ${r.target}`, webhook: rd.apps.find((a) => a.name === r.target)?.webhook ? `be stored for ${r.target} and posted to its webhook` : `be stored for ${r.target}`, store: "be stored", drop: "be dropped" }[r.action]);

  function editRule(r) {
    const isNew = !r;
    const draft = r ? { ...r } : { id: null, name: "", match: "exact", local_part: "", sender_filter: "", max_size_mb: 25, action: "forward", target: rd.destinations[0] ?? null, enabled: true, hits: 0, last_hit_at: null };
    const nameF = field({ label: "Name", control: input({ value: draft.name, placeholder: "support to Billing" }) });
    const match = segmented({ ariaLabel: "Match type", large: true, value: draft.match, options: [{ value: "exact", label: "Exact" }, { value: "wildcard", label: "Wildcard" }], onChange: (v) => { draft.match = v; validateLocal(); } });
    const local = input({ value: draft.local_part, mono: true, placeholder: draft.match === "wildcard" ? "support-*" : "support" });
    const localF = field({ label: "Local part", control: html`<span class="row" style="gap: 6px">${local}<span class="meta mono">@${d.name}</span></span>`, block: true, help: "The part before @. Wildcards use one *, at the start or the end." });
    const validateLocal = () => {
      const v = local.value.trim();
      if (!v) { localF.setError(null); return false; }
      if (draft.match === "wildcard" && !/^(\*[A-Za-z0-9._+-]+|[A-Za-z0-9._+-]+\*)$/.test(v)) { localF.setError("Use exactly one *, at the start or the end: support-* or *-support."); return false; }
      if (draft.match === "exact" && !/^[A-Za-z0-9._+-]+$/.test(v)) { localF.setError("Letters, digits, dots, underscores, plus and hyphen only."); return false; }
      localF.setError(null); return true;
    };
    local.addEventListener("input", validateLocal);
    const senderF = field({ label: "Sender filter", control: textarea({ value: draft.sender_filter, mono: true, rows: 2 }), help: "Matched on the envelope sender. One address or @domain per line; empty means any sender." });
    const sizeF = field({ label: "Max size", control: numberWithUnit({ value: draft.max_size_mb, unit: "MB", min: 1, max: 25 }), block: true, help: "Larger messages fall through to the next rule. The global cap is in Settings." });
    const targetSlot = html`<div></div>`;
    const renderTarget = () => {
      targetSlot.replaceChildren();
      if (draft.action === "forward") {
        // The last item of the list reveals the add form (hidden until then, unless there is nothing to pick).
        const ADD = "\u0000add";
        const addForm = html`<div class="stack ${rd.destinations.length ? "hidden" : ""}" style="gap: 6px"></div>`;
        const sel = select({ options: [...rd.destinations.map((x) => ({ value: x, label: x })), { value: ADD, label: "Add a destination…" }], value: draft.target, onChange: (v) => { if (v === ADD) { sel.value = draft.target ?? ""; sel.dispatchEvent(new Event("rerender")); addForm.classList.remove("hidden"); addr.focus(); return; } draft.target = v; }, mono: true });
        targetSlot.append(field({ label: "Forward to", control: sel, block: true, help: rd.destinations.length ? "Verified destinations of the account." : "No verified destination yet: add one below." }).el);
        // Another address: Cloudflare creates it and emails its owner a verification link; once clicked, Refresh lists it.
        const addr = input({ placeholder: "name@example.com", mono: true }); addr.setAttribute("aria-label", "New destination address");
        const send = html`<button type="button" class="btn">Send verification</button>`;
        const refresh = html`<button type="button" class="btn btn-ghost">${icon("refresh")} Refresh</button>`;
        const msg = html`<span class="help"></span>`;
        const pending = rd.pending?.length ? html`<span class="help">Waiting for verification: <span class="mono">${rd.pending.join(", ")}</span></span>` : "";
        send.addEventListener("click", async () => {
          const email = addr.value.trim(); if (!email) { addr.focus(); return; }
          send.disabled = true; send.setAttribute("aria-busy", "true"); msg.textContent = "";
          try {
            const { data } = await post("/api/destinations", { email });
            rd.destinations = data.verified_list; rd.pending = data.pending;
            if (data.verified) { draft.target = data.email; renderTarget(); return; }
            msg.textContent = `Cloudflare emailed a verification link to ${data.email}${data.existed ? " earlier" : ""}. Once it is clicked, Refresh and pick it.`;
            addr.value = "";
          } catch (err) { msg.textContent = err?.message ?? "Could not add the address."; }
          finally { send.disabled = false; send.removeAttribute("aria-busy"); }
        });
        refresh.addEventListener("click", async () => {
          refresh.disabled = true;
          try { const { data } = await get("/api/destinations"); rd.destinations = data.verified; rd.pending = data.pending; if (!rd.destinations.includes(draft.target)) draft.target = rd.destinations[0] ?? null; renderTarget(); }
          catch (err) { msg.textContent = err?.message ?? "Could not refresh."; refresh.disabled = false; }
        });
        addForm.append(pending, html`<div class="row">${addr}${send}${refresh}</div>`, msg, html`<span class="help">Destinations are the account's, shared by every domain; manage them in <a href="${rd.destinations_url ?? "https://dash.cloudflare.com/?to=/:account/email-service/routing/destination-addresses"}" data-ext target="_blank" rel="noreferrer">Cloudflare Email Routing</a>.</span>`);
        targetSlot.append(addForm);
      }
      else if (draft.action === "webhook") targetSlot.append(field({ label: "App", control: select({ options: rd.apps.map((a) => ({ value: a.name, label: a.webhook ? a.name : `${a.name} (no webhook)` })), value: draft.target, onChange: (v) => { draft.target = v; draft.target_id = null; } }), block: true, help: "The message is stored for the app, which lists it with GET /api/inbound; an app with a webhook also receives it as inbound.received." }).el);
    };
    const action = segmented({ ariaLabel: "Action", large: true, value: draft.action, options: [{ value: "forward", label: "Forward" }, { value: "webhook", label: "App" }, { value: "store", label: "Store" }, { value: "drop", label: "Drop" }], onChange: (v) => { draft.action = v; draft.target = v === "forward" ? rd.destinations[0] ?? null : v === "webhook" ? rd.apps[0]?.name ?? null : null; draft.target_id = null; renderTarget(); } });
    renderTarget();
    const cancel = html`<button type="button" class="btn">Cancel</button>`;
    const stage = html`<button type="button" class="btn btn-primary">${isNew ? "Add to staged changes" : "Stage change"}</button>`;
    const drawer = openDrawer({ title: isNew ? "New rule" : `Edit “${r.name}”`, body: html`<div class="stack">${nameF.el}${field({ label: "Match type", control: match, block: true }).el}${localF.el}${senderF.el}${sizeF.el}${field({ label: "Action", control: action, block: true, help: "Actions are terminal: the first matching rule decides." }).el}${targetSlot}</div>`, footer: [cancel, stage] });
    cancel.addEventListener("click", drawer.close);
    stage.addEventListener("click", () => {
      let ok = true;
      nameF.setError(null);
      draft.name = nameF.control.value.trim();
      if (!draft.name) { nameF.setError("Give the rule a name."); ok = false; }
      draft.local_part = local.value.trim();
      if (!draft.local_part) { localF.setError("Enter the local part, such as support."); ok = false; } else if (!validateLocal()) ok = false;
      draft.sender_filter = senderF.control.value.split(/\n+/).map((s) => s.trim()).filter(Boolean).join("\n");
      draft.max_size_mb = Number(sizeF.control.control.value) || 25;
      if ((draft.action === "forward" || draft.action === "webhook") && !draft.target) { ok = false; }
      if (!ok) return;
      if (isNew) { draft.id = `new_${Date.now().toString(36)}`; rules.push(draft); } else Object.assign(r, draft);
      drawer.close(); render();
    });
  }
  render();
  return wrap;
}
