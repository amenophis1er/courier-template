// Apps list (04 §6). Live: GET /api/apps?archived=1, GET /api/domains, POST /api/apps → key reveal.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { chip, tag } from "../ui/chip.js";
import { table, kebab } from "../ui/table.js";
import { menu } from "../ui/popover.js";
import { relTime, absUtc, num } from "../ui/format.js";
import { define } from "../ui/glossary.js";
import { field, input, textarea, multiSelect, isEmail } from "../ui/forms.js";
import { formDialog, keyReveal, confirm, errorDialog } from "../ui/dialog.js";
import { pauseDialog, archiveDialog } from "./app-detail.js";

export const title = () => "Apps";

/** Server rule (src/apps.ts createApp): 1 to 64 characters, letters, digits, space, dot, underscore or dash, not starting with a space or punctuation; `ownsend` (and `courier`, its old name) is the system app. */
export const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
export const APP_NAME_HELP = "1 to 64 characters: letters, digits, space, dot, underscore or dash, starting with a letter or digit. “ownsend” and “courier” are reserved for the system app.";
export function appNameError(n) {
  if (!n) return "Enter a name for the app.";
  if (!APP_NAME.test(n)) return `The name must be ${APP_NAME_HELP.charAt(0).toLowerCase()}${APP_NAME_HELP.slice(1, APP_NAME_HELP.indexOf("."))}.`;
  if (["ownsend", "courier"].includes(n.toLowerCase())) return `“${n.toLowerCase()}” is reserved for the system app; choose another name.`;
  return null;
}

export async function render(ctx) {
  let showArchived = ctx.query.archived === "1";
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Apps</h1><span class="meta">Each app has its own keys, sender grants, budget and webhook.</span></div></div></div>`;
  const showArchivedBox = html`<label class="check"><input type="checkbox" checked=${showArchived}><span class="box" aria-hidden="true">${icon("check", 12)}</span><span>Show archived</span></label>`;
  // The guided path (domain, app and key, test send) is the primary action; the quick dialog stays for an app with several grants or a default from.
  const newBtn = html`<a class="btn btn-primary" href="/app/apps/new">${icon("plus")}Add an app</a>`;
  // One create button; the quick dialog (name and grants, no guide) sits in a menu beside it.
  const quickBtn = kebab("More ways to add an app", (b) => menu(b, [{ label: "Quick create: name and domains only", onSelect: () => create() }]));
  const emptyBtn = html`<a class="btn btn-primary" href="/app/apps/new">${icon("plus")}Add an app</a>`;
  const t = table({
    columns: [
      { label: "Name" }, { label: "State" }, { label: "Grants" }, { label: "Budget today", num: true }, { label: "Webhook", narrowHide: true },
      { label: "24 h sent", num: true, narrowHide: true }, { label: "Delivered", num: true, narrowHide: true }, { label: "Bounced", num: true, narrowHide: true }, { label: "Last send", narrowHide: true }, { label: "", cls: "actions" },
    ],
    toolbar: { title: "Apps", right: [showArchivedBox, html`<span class="row" style="gap: 4px">${newBtn}${quickBtn}</span>`] },
    empty: { text: "Apps you create appear here, each with its own keys and sender grants.", action: emptyBtn },
    renderRow: (a) => row(a, ctx, load),
  });
  page.append(t.el);

  async function load() {
    t.setLoading(6);
    try {
      const { data } = await get(`/api/apps${showArchived ? "?archived=1" : ""}`);
      const apps = data.apps.filter((a) => showArchived || !a.archived_at);
      t.setCount(`${apps.length}`);
      t.setRows(apps);
    } catch (e) { t.setError(e, load); }
  }
  showArchivedBox.querySelector("input").addEventListener("change", (e) => { showArchived = e.target.checked; history.replaceState(null, "", `/app/apps${showArchived ? "?archived=1" : ""}`); load(); });

  async function create() {
    let domains = [];
    try { const { data } = await get("/api/domains"); domains = data.domains.filter((d) => !d.removed_at); } catch { /* the field shows none */ }
    const name = field({ label: "Name", control: input({ placeholder: "Billing" }), help: `Shown in the Log and on keys. ${APP_NAME_HELP}` });
    const desc = field({ label: "Description", control: textarea({ rows: 2 }), help: "Optional. What this app sends." });
    const sendable = domains.filter((d) => d.sendable);
    const grants = multiSelect({ options: sendable.map((d) => ({ value: d.id, label: d.name })), placeholder: "Search domains", ariaLabel: "Sender grants" });
    const grantsF = field({ label: "Sender grants", control: grants, block: true, help: sendable.length ? "At least one domain this app may send from. Add more later from the app’s Sending tab." : "An app needs at least one sender grant, and no domain is verified yet. Add one under Domains, then create the app." });
    const from = field({ label: "Default from", control: input({ placeholder: "Billing <receipts@mail.example.com>" }), help: "The sender of the app’s test email. The address must be on a granted domain." });
    const { done } = formDialog({
      title: "New app", submitLabel: "Create app", fields: [name.el, desc.el, grantsF.el, from.el],
      hint: "The API key is shown once, right after the app is created. Budget, burst, recipient restriction, body retention and webhook are set afterwards on the app’s detail page.",
      onSubmit: async () => {
        let ok = true;
        name.setError(null); grantsF.setError(null); from.setError(null);
        const n = name.control.value.trim();
        const nameErr = appNameError(n);
        if (nameErr) { name.setError(nameErr); ok = false; }
        if (!grants.values.length) { grantsF.setError(sendable.length ? "Grant at least one domain." : "No verified domain to grant: add one under Domains first."); ok = false; }
        const f = from.control.value.trim();
        if (f) {
          const addr = (/<([^>]+)>/.exec(f)?.[1] ?? f).trim();
          if (!isEmail(addr)) { from.setError("Default from needs a full address, such as receipts@mail.example.com."); ok = false; }
          else {
            const dom = addr.split("@")[1].toLowerCase();
            const granted = grants.values.map((id) => sendable.find((d) => d.id === id)?.name.toLowerCase());
            if (!granted.includes(dom)) { from.setError(`Grant ${dom} to this app first, or choose an address on a granted domain.`); ok = false; }
          }
        }
        if (!ok) throw new Error("Fix the fields marked above.");
        const { data } = await post("/api/apps", { name: n, description: desc.control.value.trim() || undefined, grants: grants.values, default_from: f || undefined });
        return data;
      },
    });
    const result = await done;
    if (!result || result === true) return;
    const app = result.app;
    const dom = grants.values.length ? sendable.find((d) => d.id === grants.values[0])?.name : "mail.example.com";
    await keyReveal({ title: `API key for ${app.name}`, label: `API key for ${app.name}`, secret: result.key, appName: app.name,
      warning: "This key is shown once. Ownsend stores only its hash; it cannot be shown again.",
      curl: { origin: location.origin, from: app.default_from || `${app.name} <noreply@${dom}>`, to: ctx.whoami?.email || "you@example.com" } });
    ctx.navigate(`/apps/${app.id}`);
  }

  await load();
  return page;
}

function row(a, ctx, reload) {
  const href = `/app/apps/${a.id}`;
  const stateWord = a.archived_at ? "archived" : a.state;
  const tr = html`<tr>
    <td><span class="row" style="gap: 6px"><a class="rowlink" href="${href}">${a.name}</a>${a.is_system ? tag("System", { title: define("system") }) : ""}</span></td>
    <td>${chip("app", stateWord)}</td>
    <td class="mono">${a.is_system ? "all sendable" : a.grants === 0 ? html`<span class="meta">none</span>` : num(a.grants)}</td>
    <td class="num tab" title="Charged recipients today (UTC) / daily budget">${a.daily_budget_recipients ? `${num(a.budget_used_today ?? 0)} / ${num(a.daily_budget_recipients)}` : a.is_system ? "unlimited" : `${num(a.budget_used_today ?? 0)} / unlimited`}</td>
    <td class="narrow-hide" title="${a.is_system ? "" : a.webhook_state === "off" ? "No webhook set for this app" : `Webhook ${a.webhook_state}`}">${a.is_system ? html`<span class="meta">—</span>` : chip("webhook", a.webhook_state)}</td>
    <td class="num tab narrow-hide">${num(a.sent_24h ?? null)}</td>
    <td class="num tab narrow-hide">${num(a.delivered_24h ?? null)}</td>
    <td class="num tab narrow-hide">${num(a.bounced_24h ?? null)}</td>
    <td class="narrow-hide"><span class="meta" title="${a.last_send_at ? absUtc(a.last_send_at) : ""}">${a.last_send_at ? relTime(a.last_send_at) : "never"}</span></td>
    <td class="actions"></td>
  </tr>`;
  if (a.is_system) return tr;
  q(tr, ".actions").append(kebab(`Actions for ${a.name}`, (b) => menu(b, [
    { label: "Open", onSelect: () => ctx.navigate(href) },
    { label: "Keys", onSelect: () => ctx.navigate(`${href}/keys`) },
    a.archived_at ? { label: "Unarchive", onSelect: async () => { try { await post(`/api/apps/${a.id}/unarchive`); reload(); } catch (e) { errorDialog(e); } } }
      : a.state === "paused" ? { label: "Resume", onSelect: async () => { try { await post(`/api/apps/${a.id}/resume`); reload(); } catch (e) { errorDialog(e); } } }
      : { label: "Pause", onSelect: async () => { if (await pauseDialog(a)) reload(); } },
    a.archived_at ? null : { label: "Archive", danger: true, onSelect: async () => { if (await archiveDialog(a)) reload(); } },
  ].filter(Boolean)), 28));
  return tr;
}
