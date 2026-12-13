// App detail (04 §7): Overview · Sending · Keys · Webhook. Live: GET/PATCH /api/apps/:id, pause/resume, grants
// (+ impact), keys create/rotate/revoke, webhook rotate, archive (+ plan)/unarchive. Fixture: deliveries table.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post, patch, del, ApiError } from "../api.js";
import { chip, tag, filterChip } from "../ui/chip.js";
import { panel, dl, tabs, copyId, codeBlock } from "../ui/bits.js";
import { table, kebab, panelError, skeleton } from "../ui/table.js";
import { menu, tooltip } from "../ui/popover.js";
import { relTime, absUtc, num, middle, readable } from "../ui/format.js";
import { define } from "../ui/glossary.js";
import { field, input, textarea, numberWithUnit, toggle, checkbox, multiSelect, segmented, isEmail, isHttpsUrl } from "../ui/forms.js";
import { confirm, keyReveal, formDialog, errorDialog } from "../ui/dialog.js";
import { filterDropdown } from "../ui/filter.js";

const TABS = [["overview", "Overview"], ["sending", "Sending"], ["keys", "Keys"], ["webhook", "Webhook"]];

export const title = (ctx) => "App";
export const crumbs = (ctx) => [{ label: "Apps", href: "/app/apps" }, { label: "App" }];

export async function render(ctx) {
  const id = ctx.params.id;
  const tab = TABS.some((t) => t[0] === ctx.params.tab) ? ctx.params.tab : "overview";
  const { data } = await get(`/api/apps/${id}`);
  let d = data;
  const app = d.app;
  ctx.setCrumbs([{ label: "Apps", href: "/app/apps" }, { label: app.name }]);
  ctx.setTitle(app.name);
  const reload = async () => { ctx.refresh(); };

  const head = html`<div class="page-head"><div class="col"><h1 class="page">${app.name}</h1>${app.description ? html`<span class="text-2">${app.description}</span>` : html`<span class="meta">No description.</span>`}</div><div class="page-actions"></div></div>`;
  const actions = q(head, ".page-actions");
  actions.append(chip("app", app.archived_at ? "archived" : app.state, app.state === "paused" && app.paused_reason ? { extra: "" } : {}));
  if (!app.is_system) {
    const wh = html`<a href="/app/apps/${id}/webhook" class="chip-link" title="${app.webhook_state === "off" ? "Webhook: off. Set one up in the Webhook tab." : app.webhook_state === "failing" ? "Webhook: failing. See the Webhook tab." : "Webhook: active. See the Webhook tab."}"></a>`;
    wh.append(html`<span class="meta">Webhook</span>`, chip("webhook", app.webhook_state));
    actions.append(wh);
  }
  if (app.is_system) actions.append(tag("System", { title: define("system") }));
  else if (app.archived_at) {
    const b = html`<button type="button" class="btn">Unarchive</button>`;
    b.addEventListener("click", async () => { b.disabled = true; try { await post(`/api/apps/${id}/unarchive`); reload(); } catch (e) { b.disabled = false; alertErr(e); } });
    actions.append(b);
  } else {
    const more = kebab(`Actions for ${app.name}`, (b) => menu(b, [
      app.state === "paused" ? { label: "Resume", onSelect: async () => { try { await post(`/api/apps/${id}/resume`); reload(); } catch (e) { alertErr(e); } } } : { label: "Pause", onSelect: async () => { if (await pauseDialog(app)) reload(); } },
      { label: "Archive", danger: true, onSelect: async () => { if (await archiveDialog(app)) ctx.navigate("/apps"); } },
    ]));
    actions.append(more);
  }
  const page = html`<div class="stack"></div>`;
  page.append(head);
  if (app.state === "paused") page.append(html`<div class="warnbox">${icon("warning")}<span><b>Paused${app.paused_reason ? `: ${app.paused_reason}` : ""}.</b> Sends get <span class="mono">403 app_paused</span> until the app is resumed.</span></div>`);
  if (app.archived_at) page.append(html`<div class="note">${icon("info")}<span>Archived ${absUtc(app.archived_at, { seconds: false })}. Keys were revoked and grants removed; the log keeps its rows. Unarchive restores grants and rules, not keys.</span></div>`);
  const body = html`<div class="stack"></div>`;
  page.append(tabs(TABS.map(([k, l]) => ({ key: k, label: l, href: `/app/apps/${id}${k === "overview" ? "" : "/" + k}` })), tab, "Sections", body));
  page.append(body);
  const view = { overview: overviewTab, sending: sendingTab, keys: keysTab, webhook: webhookTab }[tab];
  mount(body, await view(d, ctx, reload));
  return page;
}

const alertErr = (e) => errorDialog(e);

/* ---------- Overview ---------- */
async function overviewTab(d, ctx) {
  const a = d.app;
  const budget = d.budget_today;
  const left = html`<div class="two-col-cell">
    ${panel({ title: "Today", body: dl([
      { label: "Budget", value: budget ? html`<span class="tab">${num(budget.used)} / ${num(budget.limit)} recipients</span>` : html`<span class="tab">${num(a.budget_used_today ?? 0)} / unlimited</span>` },
      { label: "Burst", value: a.burst_per_minute ? `${num(a.burst_per_minute)} requests per minute` : html`<span class="meta">default</span>` },
      { label: "Grants", value: a.is_system ? "all sendable domains" : d.grants.length ? d.grants.map((g) => g.name).join(", ") : html`<span class="meta">none</span>` },
      { label: "Default from", value: a.default_from ? html`<span class="mono" style="font-size: 12px">${a.default_from}</span>` : html`<span class="meta">none</span>` },
      { label: "Body retention", value: a.body_retention ? "on, up to 7 days" : "off" },
      { label: "Created", value: html`<span title="${absUtc(a.created_at)}">${relTime(a.created_at)}</span>` },
    ]) })}
  </div>`;
  const keys = d.keys.filter((k) => k.state !== "revoked");
  const right = html`<div class="two-col-cell">
    ${panel({ title: "Keys and webhook", body: dl([
      { label: "Active keys", value: a.is_system ? html`<span class="meta">none: the system app sends only from the dashboard</span>` : keys.length ? keys.map((k) => html`<span class="row">${k.name ? html`<span>${k.name}</span>` : ""}<span class="mono ${k.name ? "meta" : ""}" style="font-size: 12px">${k.prefix}…</span>${chip("key", k.state, k.state === "grace" ? { extra: `until ${absUtc(k.grace_until, { seconds: false })}` } : {})}</span>`) : html`<span class="meta">none</span>` },
      { label: "Webhook", value: a.webhook_url ? html`<span class="row" style="flex-wrap: wrap"><span class="mono ellipsis" style="font-size: 12px; max-width: 260px" title="${a.webhook_url}">${a.webhook_url}</span>${chip("webhook", a.webhook_state)}</span>` : html`<span class="meta">not set</span>` },
      { label: "Inbound rules", value: d.rules.length ? d.rules.map((r) => html`<span class="row"><a href="/app/domains">${r.name}</a><span class="meta">on ${r.domain}${r.enabled ? "" : " · disabled"}</span></span>`) : html`<span class="meta">none route to this app</span>` },
    ]) })}
  </div>`;
  const logLink = html`<div class="row"><a class="btn" href="/app/log?direction=out&app=${encodeURIComponent(a.id)}">${icon("log")}Open this app’s log</a></div>`;
  return [html`<div class="two-col">${left}${right}</div>`, logLink];
}

/* ---------- Sending ---------- */
async function sendingTab(d, ctx, reload) {
  const a = d.app;
  const locked = a.is_system || !!a.archived_at;
  const lockNote = locked ? html`<div class="note">${icon("info")}<span>${a.is_system ? "The system app cannot be edited." : "Archived apps cannot be edited. Unarchive first."}</span></div>` : null;
  // Grants
  let domains = [];
  try { const { data } = await get("/api/domains"); domains = data.domains.filter((x) => !x.removed_at && x.sendable); } catch { /* list empty */ }
  const grantsBody = html`<div class="col" style="gap: 8px"></div>`;
  const renderGrants = () => {
    grantsBody.replaceChildren();
    if (!d.grants.length) grantsBody.append(locked ? html`<span class="meta">No grants.</span>` : html`<span class="meta">No grants: the app is paused, and its sends are refused with <span class="mono">403 app_paused</span> until a domain is granted and the app is resumed.</span>`);
    for (const g of d.grants) {
      const rm = html`<button type="button" class="btn btn-sm" disabled=${locked}>Remove</button>`;
      rm.addEventListener("click", () => removeGrant(g));
      grantsBody.append(html`<div class="row-between" style="padding: 6px 0; border-top: 1px solid var(--c-border)"><span class="row"><span class="mono" style="font-size: 12px">${g.name}</span>${a.default_from && a.default_from.toLowerCase().includes(`@${g.name.toLowerCase()}`) ? tag("default from") : ""}</span>${rm}</div>`);
    }
    const avail = domains.filter((x) => !d.grants.some((g) => g.id === x.id));
    if (avail.length && !locked) {
      const add = html`<button type="button" class="btn" disabled>Grant</button>`;
      // multiSelect reports its own changes; no observer to tear down on route change.
      const sel = multiSelect({ options: avail.map((x) => ({ value: x.id, label: x.name })), placeholder: "Add a grant: search domains", ariaLabel: "Add grant", onChange: (vals) => { add.disabled = !vals.length; } });
      add.addEventListener("click", async () => {
        add.disabled = true;
        try { for (const id of sel.values) { const { data } = await post(`/api/apps/${a.id}/grants`, { domain_id: id }); d.grants = data.grants; } renderGrants(); }
        catch (e) { alertErr(e); add.disabled = false; }
      });
      grantsBody.append(html`<div class="row" style="padding-top: 8px; align-items: flex-start"><div class="grow">${sel}</div>${add}</div>`);
    }
  };
  async function removeGrant(g) {
    const loading = get(`/api/apps/${a.id}/grants/${g.id}/impact`).then(({ data: im }) => {
      const items = [im.is_last_grant ? html`<span>${a.name} can no longer send from <span class="mono">${g.name}</span>.</span>` : html`<span>${a.name} can no longer send from <span class="mono">${g.name}</span>; such requests get <span class="mono">403 forbidden_sender</span>.</span>`];
      if (im.default_from_uses_domain) items.push(html`<span>The default from uses this domain and is cleared.</span>`);
      if (im.recent_sends_30d) items.push(html`<span>${num(im.recent_sends_30d)} sends used this domain in the last 30 days.</span>`);
      if (im.is_last_grant) items.push("This is the last grant: the app is paused, and cannot send until another domain is granted and it is resumed.");
      return items;
    });
    const ok = await confirm({ title: `Remove the grant on ${g.name}?`, verb: "Remove grant", loading, onConfirm: async () => { await del(`/api/apps/${a.id}/grants/${g.id}`); } });
    // The server may also clear default_from and pause the app (last grant): re-fetch and re-render the whole
    // page so the header chip, the paused notice and the policy form all show the new state.
    if (ok) reload();
  }
  renderGrants();
  const grantsPanel = panel({ title: "Sender grants", body: grantsBody });

  // Policy form
  const fromF = field({ label: "Default from", control: input({ value: a.default_from ?? "", placeholder: "Billing <receipts@mail.example.com>", disabled: locked }), help: "The sender of the test email sent from this page. Must be on a granted domain." });
  const allowF = field({ label: "Recipient allow list", control: textarea({ value: (a.recipient_allow ?? []).join("\n"), mono: true, rows: 3, placeholder: "One address or @domain per line" }), help: "Empty means any recipient. Requests to other addresses get 403 recipient_not_allowed; an email already scheduled to one fails when it comes due." });
  if (locked) allowF.control.disabled = true;
  const budgetF = field({ label: "Daily budget", control: numberWithUnit({ value: a.daily_budget_recipients ?? "", unit: "recipients per day (UTC)", min: 1, placeholder: "unlimited" }), block: true, help: "Charged recipients, after suppressed addresses are removed. Empty means unlimited." });
  const burstF = field({ label: "Burst", control: numberWithUnit({ value: a.burst_per_minute ?? "", unit: "requests per minute", min: 1, placeholder: "no limit" }), block: true, help: "Requests above this get 429 and a Retry-After. Empty: no limit." });
  if (locked) { budgetF.control.control.disabled = true; burstF.control.control.disabled = true; }
  const retention = toggle({ label: "Keep bodies", checked: !!a.body_retention, disabled: locked, help: "Bodies are kept for at most 7 days, and only while the database is under 8 GB." });
  const save = html`<button type="button" class="btn btn-primary" disabled=${locked}>Save</button>`;
  const status = html`<span class="meta" role="status"></span>`;
  save.addEventListener("click", async () => {
    fromF.setError(null); allowF.setError(null); budgetF.setError(null); burstF.setError(null);
    let ok = true;
    const f = fromF.control.value.trim();
    if (f) {
      const addr = (/<([^>]+)>/.exec(f)?.[1] ?? f).trim();
      if (!isEmail(addr)) { fromF.setError("Default from needs a full address."); ok = false; }
      else if (!d.grants.some((g) => addr.toLowerCase().endsWith(`@${g.name.toLowerCase()}`))) { fromF.setError(`The address must be on a granted domain: ${d.grants.map((g) => g.name).join(", ") || "none granted yet"}.`); ok = false; }
    }
    const allow = allowF.control.value.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const badAllow = allow.find((s) => !(s.startsWith("@") ? /^@[^\s@]+\.[^\s@]+$/.test(s) : isEmail(s)));
    if (badAllow) { allowF.setError(`“${badAllow}” is not an address or @domain.`); ok = false; }
    const budget = budgetF.control.control.value === "" ? null : Number(budgetF.control.control.value);
    if (budget !== null && (!Number.isInteger(budget) || budget < 1)) { budgetF.setError("Daily budget is a whole number of recipients, at least 1, or empty for unlimited."); ok = false; }
    const burst = burstF.control.control.value === "" ? null : Number(burstF.control.control.value);
    if (burst !== null && (!Number.isInteger(burst) || burst < 1)) { burstF.setError("Burst is a whole number of requests per minute, at least 1, or empty for the default."); ok = false; }
    if (!ok) return;
    save.disabled = true; status.textContent = "Saving…";
    try {
      const { data } = await patch(`/api/apps/${a.id}`, { default_from: f || null, recipient_allow: allow.length ? allow : null, daily_budget_recipients: budget, burst_per_minute: burst, body_retention: retention.control.getAttribute("aria-checked") === "true" });
      Object.assign(a, data.app);
      status.textContent = `Saved ${absUtc(new Date().toISOString(), { seconds: false })}`;
    } catch (e) { status.textContent = ""; alertErr(e); }
    save.disabled = false;
  });
  const policy = panel({ title: "Sending policy", body: html`<div class="stack">${fromF.el}${allowF.el}<div class="two-col">${budgetF.el}${burstF.el}</div>${retention}<div class="row">${save}${status}</div></div>` });
  return [lockNote, html`<div class="two-col">${grantsPanel}${policy}</div>`];
}

/* ---------- Keys ---------- */
/** test keys and their emails carry the same tag. */
const sandboxTag = () => html`<span class="tag" title="Sandbox: checked and logged, never sent">Sandbox</span>`;
/** A key as a sentence names it: "Production (os_live_ab12cd34…)", or the prefix alone when it has no name. */
const keyLabel = (k) => (k.name ? `${k.name} (${k.prefix}…)` : `${k.prefix}…`);
async function keysTab(d, ctx, reload) {
  const a = d.app;
  const locked = a.is_system || !!a.archived_at;
  const create = html`<button type="button" class="btn btn-primary" disabled=${locked}>Create key</button>`;
  if (a.is_system) create.title = "The system app has no key.";
  const t = table({
    columns: [{ label: "Key" }, { label: "State" }, { label: "Created" }, { label: "Last used" }, { label: "Revoked", narrowHide: true }, { label: "", cls: "actions" }],
    toolbar: { title: "API keys", right: [create] },
    empty: { text: a.is_system ? "The system app sends only from the dashboard and has no key." : "No key yet. Create one to let this app send." },
    renderRow: (k) => keyRow(k),
  });
  const render = () => { t.setCount(`${d.keys.filter((k) => k.state !== "revoked").length} active`); t.setRows([...d.keys].sort((x, y) => (x.state === "revoked") - (y.state === "revoked") || new Date(y.created_at) - new Date(x.created_at))); };
  function keyRow(k) {
    const tr = html`<tr>
      <td class="stackcell"><span class="col" style="gap: 2px">${k.name ? html`<span style="font-weight: 500" class="wrap">${k.name}</span>` : ""}<span class="row" style="gap: 6px"><span class="mono ${k.name ? "meta" : ""}" style="font-size: 12px">${k.prefix}…</span>${k.mode === "test" ? sandboxTag() : ""}</span></span></td>
      <td>${chip("key", k.state, k.state === "grace" ? { extra: `until ${absUtc(k.grace_until, { seconds: false })}` } : {})}</td>
      <td><span class="meta" title="${absUtc(k.created_at)}">${relTime(k.created_at)}</span></td>
      <td><span class="meta" title="${k.last_used_at ? absUtc(k.last_used_at) : ""}">${k.last_used_at ? relTime(k.last_used_at) : "never"}</span></td>
      <td class="narrow-hide"><span class="meta" title="${k.revoked_at ? absUtc(k.revoked_at) : ""}">${k.revoked_at ? relTime(k.revoked_at) : "—"}</span></td>
      <td class="actions"></td>
    </tr>`;
    if (locked) return tr;
    q(tr, ".actions").append(kebab(`Actions for key ${keyLabel(k)}`, (b) => menu(b, [
      { label: k.name ? "Rename" : "Name", onSelect: () => rename(k) },
      k.state === "active" ? { label: "Rotate", onSelect: () => rotate(k) } : null,
      k.state !== "revoked" ? { label: "Revoke", danger: true, onSelect: () => revoke(k) } : null,
    ].filter(Boolean)), 28));
    return tr;
  }
  const nameField = (value = "") => field({ label: "Name (optional)", control: input({ value, placeholder: "Production, Claude agent…" }), help: "Up to 64 characters, to tell this app's keys apart. Only you see it." });
  async function rename(k) {
    const f = nameField(k.name ?? "");
    const { done } = formDialog({ title: `Name key ${k.prefix}…`, submitLabel: "Save", fields: [f.el ?? f], onSubmit: async (form) => {
      const { data } = await post(`/api/apps/${a.id}/keys/${k.id}/rename`, { name: q(form, "input").value });
      d.keys = d.keys.map((x) => (x.id === k.id ? data.row : x)); render();
    } });
    await done;
  }
  async function createKey() {
    create.disabled = true;
    try {
      const f = nameField();
      const mode = segmented({ ariaLabel: "Key type", value: "live", options: [{ value: "live", label: "Live" }, { value: "test", label: "Sandbox" }], onChange: (v) => { mode.value = v; } });
      const modeField = field({ label: "Type", control: mode, help: "A sandbox key (os_test_…) is for staging and CI: its emails are checked and logged like any others, but never sent and not charged to the daily budget." });
      let created = null;
      const { done } = formDialog({ title: `Create a key for ${a.name}`, submitLabel: "Create key", fields: [f.el ?? f, modeField.el ?? modeField], hint: "The key is shown once, on the next screen.", onSubmit: async (form) => {
        created = (await post(`/api/apps/${a.id}/keys`, { name: q(form, "input").value, mode: mode.value })).data;
      } });
      await done;
      if (!created) { create.disabled = false; return; }
      const data = created;
      d.keys.unshift(data.row); render();
      await keyReveal({ title: `API key for ${a.name}`, label: `API key for ${a.name}`, secret: data.key, appName: a.name, warning: "This key is shown once. Ownsend stores only its hash; it cannot be shown again.", curl: { origin: location.origin, from: a.default_from || `${a.name} <noreply@${d.grants[0]?.name ?? "mail.example.com"}>`, to: ctx.whoami?.email || "you@example.com" } });
    } catch (e) { alertErr(e); }
    create.disabled = false;
  }
  create.addEventListener("click", createKey);
  async function rotate(k) {
    // Grace "None" is a revoke (04 §4.3): the consequence line switches to the revoke wording as the choice changes.
    const effect = html`<span></span>`;
    const describe = (hours) => mount(effect, Number(hours)
      ? [`The old key keeps working for ${hours} h, then is revoked. Deploy the new key before it ends.`]
      : [html`<span>With no grace period the old key <span class="mono">${k.prefix}…</span> stops immediately: requests with it get <span class="mono">401 invalid_api_key</span> from now. Deploy the new key first, or pick a grace period.</span>`]);
    const grace = segmented({ ariaLabel: "Grace period", value: "24", options: [{ value: "0", label: "None" }, { value: "1", label: "1 h" }, { value: "24", label: "24 h" }, { value: "72", label: "72 h" }], onChange: describe });
    describe("24");
    const ok = await confirm({
      title: `Rotate key ${keyLabel(k)}?`, verb: "Rotate", danger: false,
      consequences: [
        k.name ? `A new key is created and shown once; it keeps the name ${k.name}.` : "A new key is created and shown once.",
        effect,
        html`<span class="col" style="gap: 6px"><span>Grace period</span>${grace}</span>`,
      ],
      onConfirm: async () => {
        const { data } = await post(`/api/apps/${a.id}/keys/${k.id}/rotate`, { grace_hours: Number(grace.value) });
        d.keys = d.keys.map((x) => (x.id === k.id ? data.old : x)); d.keys.unshift(data.row); render();
        rotateResult = data;
      },
    });
    if (ok && rotateResult) {
      const data = rotateResult; rotateResult = null;
      await keyReveal({ title: `New API key for ${a.name}`, label: `API key for ${a.name}`, secret: data.key, appName: a.name, warning: Number(grace.value) ? `This key is shown once. The old key ${k.prefix}… works until ${absUtc(data.old.grace_until, { seconds: false })}.` : `This key is shown once. The old key ${k.prefix}… is revoked: requests with it get 401 invalid_api_key from now.`, curl: { origin: location.origin, from: a.default_from || `${a.name} <noreply@${d.grants[0]?.name ?? "mail.example.com"}>`, to: ctx.whoami?.email || "you@example.com" } });
    }
  }
  let rotateResult = null;
  async function revoke(k) {
    const others = d.keys.filter((x) => x.id !== k.id && x.state !== "revoked");
    await confirm({
      title: `Revoke key ${keyLabel(k)}?`, verb: "Revoke key",
      consequences: [
        html`<span>Requests with this key get <span class="mono">401 invalid_api_key</span> from now.</span>`,
        "Emails this key scheduled that have not left yet are not sent: each fails when it comes due, and is refunded to the budget.",
        others.length ? html`<span>${a.name} has ${others.length === 1 ? "one other active key" : `${others.length} other active keys`}, <span>${others.map((o) => keyLabel(o)).join(", ")}</span>, so it can still send if it uses ${others.length === 1 ? "that one" : "one of those"}.</span>` : html`<span>This is the only active key: ${a.name} cannot send until a new key is created.</span>`,
        "This cannot be undone. To restore access, create a new key.",
      ],
      onConfirm: async () => { const { data } = await post(`/api/apps/${a.id}/keys/${k.id}/revoke`); d.keys = d.keys.map((x) => (x.id === k.id ? data.row : x)); render(); },
    });
  }
  render();
  const mcp = html`<div class="stack-sm" style="margin-top: 8px"><span class="l" style="font-weight: 600">Use this app from an agent (MCP)</span><span class="help">Any key of this app also opens an MCP server at <span class="mono">POST ${location.origin}/mcp</span> with <span class="mono">send_email</span>, <span class="mono">get_email</span>, <span class="mono">list_emails</span> and <span class="mono">get_inbound</span>, scoped to this app. The owner server under Settings › Agents operates Ownsend but never sends.</span>${codeBlock(`claude mcp add --transport http ownsend-${d.app.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")} ${location.origin}/mcp \\\n  --header "Authorization: Bearer <this app's key>"`)}</div>`;
  return [t.el, html`<span class="help">Keys are hashed; the prefix is the only part Ownsend keeps readable. Keys in grace still work until their grace ends.</span>`, mcp];
}

/* ---------- Webhook ---------- */
async function webhookTab(d, ctx, reload) {
  const a = d.app;
  const locked = a.is_system || !!a.archived_at;
  const wh = d.webhook;
  const activeSecret = wh.secrets.find((s) => s.state === "active");
  const retiring = wh.secrets.find((s) => s.state === "retiring");
  const editBtn = html`<button type="button" class="btn" disabled=${locked}>${wh.url ? "Edit URL" : "Set URL"}</button>`;
  const removeBtn = html`<button type="button" class="btn" disabled=${locked || !wh.url}>Remove webhook</button>`;
  removeBtn.addEventListener("click", async () => {
    const ok = await confirm({ title: `Remove the webhook of ${a.name}?`, verb: "Remove webhook", consequences: ["No more events are posted; deliveries still retrying are dropped.", "The signing secret is forgotten. Setting a URL later creates a new one.", "The delivery history stays."],
      onConfirm: async () => { await patch(`/api/apps/${a.id}`, { webhook_url: null }); } });
    if (ok) reload();
  });
  const rotateBtn = html`<button type="button" class="btn" disabled=${locked || !wh.url}>Rotate secret</button>`;
  if (retiring) { rotateBtn.disabled = true; rotateBtn.title = `A rotation is in progress; the previous secret retires ${absUtc(retiring.retire_at, { seconds: false })}.`; }
  const cfg = panel({ title: "Endpoint", body: html`<div class="stack">
    <div class="row-between"><div class="col"><span class="meta">URL</span>${wh.url ? html`<span class="mono wrap" style="font-size: 12px">${wh.url}</span>` : html`<span class="meta">Not set. Events are not posted anywhere.</span>`}</div><span class="row">${chip("webhook", wh.state)}${editBtn}${removeBtn}</span></div>
    <div class="row-between" style="border-top: 1px solid var(--c-border); padding-top: 12px"><div class="col"><span>Signing secret</span><span class="meta">${activeSecret ? `active since ${absUtc(activeSecret.created_at, { seconds: false })} · shown only when created` : "created with the first URL"}</span>${retiring ? html`<span class="row">${chip("key", "grace", { label: "Retiring", noGlossary: true })}<span class="meta">previous secret retires ${absUtc(retiring.retire_at, { seconds: false })}</span></span>` : ""}</div>${rotateBtn}</div>
    <span class="help">Ownsend signs each delivery with <span class="mono">Ownsend-Signature</span> (HMAC-SHA256 over timestamp.body). Verify against both secrets while one is retiring.</span>
  </div>` });
  editBtn.addEventListener("click", async () => {
    const urlF = field({ label: "Webhook URL", control: input({ value: wh.url ?? "", placeholder: "https://billing.example.com/hooks/ownsend", mono: true }), help: "https only, no credentials in the URL, no private addresses. Empty turns the webhook off." });
    const { done } = formDialog({ title: wh.url ? "Edit webhook URL" : "Set webhook URL", submitLabel: "Save", fields: [urlF.el], onSubmit: async () => {
      const v = urlF.control.value.trim();
      if (v && !isHttpsUrl(v)) { urlF.setError("Use an https URL without credentials, such as https://billing.example.com/hooks/ownsend."); throw new Error("Fix the URL."); }
      const { data } = await patch(`/api/apps/${a.id}`, { webhook_url: v || null });
      return data;
    } });
    const res = await done;
    if (res && res.webhook_secret) {
      await keyReveal({ title: `Signing secret for ${a.name}`, label: "Signing secret", secret: res.webhook_secret, warning: "This secret is shown once. Ownsend keeps it encrypted to sign with, and cannot show it again." });
    }
    if (res) reload();
  });
  rotateBtn.addEventListener("click", async () => {
    const ok = await confirm({ title: "Rotate the signing secret?", verb: "Rotate", danger: false, consequences: ["A new secret is created and shown once.", "The previous secret keeps verifying for 24 hours, then retires. Accept both until then.", "Deliveries are not interrupted."],
      onConfirm: async () => { const { data } = await post(`/api/apps/${a.id}/webhook/rotate`); rotateData = data; } });
    if (ok && rotateData) {
      await keyReveal({ title: `New signing secret for ${a.name}`, label: "Signing secret", secret: rotateData.secret, warning: "This secret is shown once. Use both secrets until the old one retires.", retiring: { retire_at: rotateData.retiring_until } });
      reload();
    }
  });
  let rotateData = null;

  // Deliveries (fixture until GET /api/apps/:id/deliveries ships)
  let states = [];
  const stateFilter = filterDropdown({ label: "State", vocab: "delivery", options: ["queued", "delivered", "retrying", "dead"].map((s) => ({ value: s, label: readable(s) })), values: states, onChange: (v) => { states = v; loadDeliveries(); } });
  const chipsRow = html`<div class="row" style="flex-wrap: wrap"></div>`;
  // Every event whose latest delivery is dead, in one go; hidden until there is one.
  const replayDeadBtn = html`<button type="button" class="btn hidden">Replay all dead</button>`;
  const replayMsg = html`<span class="meta" role="status"></span>`;
  replayDeadBtn.addEventListener("click", async () => {
    let res = null;
    const ok = await confirm({ title: "Replay every dead delivery?", verb: "Replay", danger: false,
      consequences: ["Each event is posted again with its own event id, to the current webhook URL.", "The receiving app may process an event twice; replay does not resend any email.", "Every event whose last delivery died, at most 100 per click; one delivered or in flight since is skipped."],
      onConfirm: async () => { res = (await post(`/api/apps/${a.id}/deliveries/replay-dead`)).data; } });
    loadDeliveries(); // also after an error: some replays may have gone out
    if (res && !res.stopped) replayMsg.textContent = `${res.replayed} ${res.replayed === 1 ? "event" : "events"} queued again${res.more ? "; more are dead, click again" : ""}.`;
    if (res?.stopped) errorDialog(new Error(`${res.replayed} replayed, then it stopped: ${res.stopped}`), "Not every dead delivery was replayed");
    return res;
  });
  const t = table({
    dense: true,
    columns: [{ label: "Time" }, { label: "Event type" }, { label: "Message", narrowHide: true }, { label: "State" }, { label: "Attempts", num: true, narrowHide: true }, { label: "Last status / error", narrowHide: true }, { label: "Next retry", narrowHide: true }, { label: "Endpoint snapshot", narrowHide: true }, { label: "" }],
    toolbar: { title: "Deliveries", right: [replayMsg, replayDeadBtn, stateFilter] },
    empty: { text: wh.url ? "No deliveries yet. Events appear here as they are posted." : "Set a webhook URL to start receiving events." },
    emptyFiltered: { onClear: () => { states = []; stateFilter.setValues([]); loadDeliveries(); } },
    renderRow: (r) => {
      const replay = html`<button type="button" class="btn btn-sm" disabled=${r.state === "queued"}>Replay</button>`;
      replay.addEventListener("click", () => replayDelivery(r));
      return html`<tr>
        <td><span class="meta" title="${absUtc(r.at)}">${relTime(r.at)}</span></td>
        <td class="mono">${r.event_type}</td>
        <td class="narrow-hide">${eventCell(r)}</td>
        <td>${chip("delivery", r.state)}</td>
        <td class="num tab narrow-hide">${num(r.attempts)}</td>
        <td class="narrow-hide"><span class="mono ellipsis" style="font-size: 12px; max-width: 170px; display: inline-block; vertical-align: middle" title="${r.last_error ?? r.last_status ?? ""}">${r.last_error ?? r.last_status ?? "—"}</span></td>
        <td class="narrow-hide"><span class="meta" title="${r.next_retry_at ? absUtc(r.next_retry_at) : ""}">${r.next_retry_at ? relTime(r.next_retry_at) : "—"}</span></td>
        <td class="narrow-hide"><span class="mono ellipsis" style="font-size: 12px; max-width: 180px; display: inline-block; vertical-align: middle" title="${r.endpoint}">${r.endpoint}</span></td>
        <td class="actions">${replay}</td>
      </tr>`;
    },
  });
  async function loadDeliveries() {
    chipsRow.replaceChildren();
    for (const s of states) chipsRow.append(filterChip(`State = ${readable(s)}`, () => { states = states.filter((x) => x !== s); stateFilter.setValues(states); loadDeliveries(); }));
    chipsRow.classList.toggle("hidden", !states.length);
    t.setLoading(4);
    try {
      const { data } = await get(`/api/apps/${a.id}/deliveries${states.length ? `?state=${states.join(",")}` : ""}`);
      t.setCount(`${data.deliveries.length}`);
      t.setRows(data.deliveries, { filtered: states.length > 0 });
      // Shown while some event's latest delivery is dead (a replayed one no longer counts), with how many.
      get(`/api/apps/${a.id}/deliveries/replayable`).then(({ data: dd }) => {
        replayDeadBtn.textContent = `Replay all dead (${dd.dead_events}${dd.more ? "+" : ""})`;
        replayDeadBtn.classList.toggle("hidden", !dd.dead_events || !wh.url);
      }).catch(() => {});
    } catch (e) { t.setError(e, loadDeliveries); }
  }
  /** The event id is evt_<message>_<recipient>_<status>: cut in the middle it says nothing. Show the message it is
   *  about, linked, and copy the full id. */
  function eventCell(r) {
    const sid = r.subject_id ?? "";
    const href = sid.startsWith("em_") ? `/app/log/emails/${sid}` : sid.startsWith("in_") ? `/app/log/inbound/${sid}` : null;
    const copy = copyId(r.event_id, { keep: 0, label: "event id" });
    const shown = q(copy, ".mono");
    shown.replaceChildren(href ? html`<a href="${href}">${middle(sid, 6)}</a>` : middle(r.event_id, 10));
    return copy;
  }

  async function replayDelivery(r) {
    await confirm({ title: "Replay this webhook delivery?", verb: "Replay", danger: false,
      consequences: [html`<span>Event <span class="mono">${r.event_id}</span> (<span class="mono">${r.event_type}</span>) is posted again with the same event id.</span>`, "The receiving app may process this event twice; replay does not resend the email."],
      onConfirm: async () => { await post(`/api/apps/${a.id}/deliveries/${r.id}/replay`); } });
    loadDeliveries();
  }
  t.toolbar?.insertAdjacentElement("afterend", chipsRow);
  loadDeliveries();
  return [cfg, t.el];
}

/* ---------- Shared dialogs (also used by the Apps list) ---------- */
export function pauseDialog(app) {
  return confirm({
    title: `Pause ${app.name}?`, verb: "Pause", danger: false,
    consequences: [html`<span>Sends from ${app.name} get <span class="mono">403 app_paused</span> until it is resumed.</span>`, "Keys, grants and the webhook stay as they are.", "The reason is shown on the app and in the Log."],
    reason: { label: "Reason", required: true, help: "Shown to anyone reading the app detail." },
    onConfirm: async ({ reason }) => { await post(`/api/apps/${app.id}/pause`, { reason }); },
  });
}

export function archiveDialog(app) {
  const loading = get(`/api/apps/${app.id}/archive`).then(({ data: plan }) => [
    plan.keys.length ? html`<span>Revokes ${plan.keys.length === 1 ? "1 key" : `${plan.keys.length} keys`} now: <span class="mono">${plan.keys.map((k) => k + "…").join(", ")}</span>.</span>` : "No active key to revoke.",
    plan.grants.length ? html`<span>Removes the grant on ${plan.grants.map((g, i) => html`<span><span class="mono">${g}</span>${i < plan.grants.length - 1 ? ", " : ""}</span>`)}.</span>` : "No grant to remove.",
    plan.rules.length ? html`<span>Disables ${plan.rules.length === 1 ? "1 inbound rule" : `${plan.rules.length} inbound rules`}: ${plan.rules.map((r, i) => html`<span>“${r.name}”${i < plan.rules.length - 1 ? ", " : ""}</span>`)}.</span>` : "No inbound rule routes to this app.",
    "The log keeps its rows. Unarchive restores grants and rules, not keys.",
  ]);
  return confirm({ title: `Archive ${app.name}?`, verb: "Archive", busyLabel: "Archiving…", loading, onConfirm: async () => { await post(`/api/apps/${app.id}/archive`); } });
}
