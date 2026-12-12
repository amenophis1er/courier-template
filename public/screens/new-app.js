// Add an app: one path from a sending domain to a tested key, inside the shell. Three steps: the domain
// (pick a verified one or add one), the app and its key (shown once), a test message sent as the app with that key.
// The app is the state: /apps/new is steps 1 and 2; /apps/new/<id> is step 3 for that app, any time.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { stageRail, panel, dl } from "../ui/bits.js";
import { field, input, isEmail } from "../ui/forms.js";
import { errorBox, keyReveal } from "../ui/dialog.js";
import { outcomeRow, outcomeStack } from "../ui/outcome.js";
import { relTime } from "../ui/format.js";
import { chip } from "../ui/chip.js";

export const title = () => "Add an app";
export const crumbs = () => [{ label: "Apps", href: "/app/apps" }, { label: "Add an app" }];
const STEPS = [{ key: "domain", name: "Sending domain" }, { key: "app", name: "App and key" }, { key: "test", name: "Test send" }];
export const RETURN_KEY = "courier:return-to"; // add-domain reads it: where its Done leads back to

export async function render(ctx) {
  try { sessionStorage.removeItem(RETURN_KEY); } catch { /* private mode */ } // back here: the marker set before "Add a domain" is spent
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Add an app</h1><span class="meta">A sending domain, an app with its key, and one test message sent with that key.</span></div></div><div class="flow"></div></div>`;
  const flow = q(page, ".flow");
  const body = html`<div class="stack" style="flex: 1 1 auto; min-width: 0"></div>`;
  const step = ctx.params.id ? "test" : "domain";
  flow.append(stageRail(STEPS, { current: step, label: "Steps", horizontal: ctx.isNarrow() }), body);
  if (ctx.params.id) mount(body, await stepTest(ctx, ctx.params.id));
  else mount(body, await stepDomainAndApp(ctx, flow));
  return page;
}

// ---- 1 + 2 · Domain, then app and key -----------------------------------------------------------------------------------

async function stepDomainAndApp(ctx, flow) {
  const { appNameError, APP_NAME_HELP } = await import("./apps.js");
  let domains = [];
  try { const { data } = await get("/api/domains"); domains = data.domains.filter((d) => !d.removed_at); } catch { /* shown as none */ }
  const sendable = domains.filter((d) => d.sendable);
  let chosen = ctx.query.domain && sendable.some((d) => d.id === ctx.query.domain) ? ctx.query.domain : sendable[0]?.id ?? null;
  const addHref = "/app/domains/add?return=1";
  const rememberReturn = () => { try { sessionStorage.setItem(RETURN_KEY, "/app/apps/new"); } catch { /* private mode */ } };
  const list = html`<div class="col" style="gap: 0"></div>`;
  const nameF = field({ label: "App name", block: true, control: input({ placeholder: "Billing" }), help: `Shown in the Log and on keys. ${APP_NAME_HELP}` });
  const create = html`<button type="submit" class="btn btn-primary" disabled=${!chosen}>Create app and show its key</button>`;
  const errSlot = html`<div class="hidden"></div>`;
  const renderList = () => {
    list.replaceChildren();
    if (!domains.length) list.append(html`<div class="tbl-empty" style="padding: 16px 0"><span>No domain yet. Add one: Ownsend adds the DNS records, verifies them and confirms suppression handling, then brings you back here.</span><a class="btn btn-primary" href="${addHref}">Add a domain</a></div>`);
    for (const d of domains) {
      const row = html`<label class="radio" style="padding: 10px 0; border-top: 1px solid var(--c-border); justify-content: space-between"><span class="row"><input type="radio" name="domain" checked=${d.id === chosen} disabled=${!d.sendable}><span class="mono">${d.name}</span></span><span class="row">${chip("sending", d.sendable ? "verified" : "pending")}${d.sendable ? "" : html`<a class="btn btn-sm" href="/app/domains/${d.id}/add">Resume</a>`}</span></label>`;
      q(row, "input").addEventListener("change", () => { chosen = d.id; create.disabled = false; });
      list.append(row);
    }
    if (domains.length) list.append(html`<div style="padding-top: 10px"><a class="btn btn-sm" href="${addHref}">Add another domain</a></div>`);
    for (const a of list.querySelectorAll("a[href^=\"/app/domains/\"]")) a.addEventListener("click", rememberReturn);
  };
  renderList();
  const form = html`<form class="stack" novalidate>${panel({ title: "1 · Sending domain", body: html`<div class="stack"><span class="help">The app is granted every address on the chosen domain; more domains can be granted later on the app's Sending tab.</span>${list}</div>` })}${panel({ title: "2 · App and key", body: html`<div class="stack">${nameF.el}<span class="help">The API key is shown once, right after the app is created. Budget, burst, recipient restriction, body retention and webhook are set afterwards on the app's page.</span>${errSlot}</div>` })}<div class="row" style="justify-content: flex-end"><a class="btn btn-ghost" href="/app/apps">Cancel</a>${create}</div></form>`;
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); nameF.setError(null); errSlot.classList.add("hidden");
    const d = domains.find((x) => x.id === chosen);
    if (!d) { mount(errSlot, errorBox({ message: "Pick a verified domain first." })); errSlot.classList.remove("hidden"); return; }
    const n = nameF.control.value.trim();
    const nameErr = appNameError(n);
    if (nameErr) { nameF.setError(nameErr); return; }
    create.disabled = true; create.setAttribute("aria-busy", "true"); create.textContent = "Creating…";
    try {
      const { data } = await post("/api/apps", { name: n, grants: [d.id] });
      const local = n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "test";
      await keyReveal({ title: `API key for ${data.app.name}`, label: `API key for ${data.app.name}`, secret: data.key, appName: data.app.name, warning: "This key is shown once. Ownsend stores only its hash; it cannot be shown again.", curl: { origin: location.origin, from: `${data.app.name} <${local}@${d.name}>`, to: ctx.whoami?.email || "you@example.com" } });
      ctx.navigate(`/apps/new/${data.app.id}`);
    } catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); create.disabled = false; create.removeAttribute("aria-busy"); create.textContent = "Create app and show its key"; }
  });
  return form;
}

// ---- 3 · Test send as the app -------------------------------------------------------------------------------------------

async function stepTest(ctx, appId) {
  let data;
  try { ({ data } = await get(`/api/apps/${appId}/test`)); } catch (e) { return errorBox(e); }
  const from = data.from;
  const to = input({ type: "email", value: data.test.to ?? ctx.whoami?.email ?? "", placeholder: "you@example.com", width: "360px" });
  const send = html`<button type="button" class="btn btn-primary" disabled=${!from || !data.key || data.app.state === "paused"}>Send test</button>`;
  const sendMeta = html`<span class="meta" role="status"></span>`;
  const outcome = html`<div></div>`;
  const status = html`<div class="stack"></div>`;
  const done = html`<a class="btn btn-primary" href="/app/apps/${appId}">Open the app</a>`;
  const blockers = [];
  if (data.app.state === "paused") blockers.push(html`<div class="warnbox">${icon("warning")}<span>${data.app.name} is paused; <a href="/app/apps/${appId}">resume it</a> to send the test.</span></div>`);
  if (!data.key) blockers.push(html`<div class="warnbox">${icon("warning")}<span>${data.app.name} has no live key. <a href="/app/apps/${appId}/keys">Create one</a>, then send the test.</span></div>`);
  if (!from) blockers.push(html`<div class="warnbox">${icon("warning")}<span>${data.app.name} has no verified domain to send from. <a href="/app/apps/${appId}/sending">Grant one</a>, then send the test.</span></div>`);
  let timer = null, countdown = null, pendingPolls = 0;
  const gone = () => ctx.signal?.aborted === true;
  ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); clearTimeout(countdown); });
  const paint = (t) => {
    if (t.outcome) {
      mount(outcome, panel({ title: "Test message", body: ctx.isNarrow() ? outcomeStack(t.outcome) : outcomeRow(t.outcome, { milestones: { accepted_at: t.sent_at, submitted_at: t.sent_at } }), bodyPadding: false }));
      const ok = t.outcome.status === "delivered";
      status.replaceChildren(ok
        ? html`<div class="note plain">${icon("good")}<span>Delivered. Check your inbox, and the spam folder: this is what ${data.app.name} sends.</span></div>`
        : t.outcome.terminal || t.outcome.stale ? html`<div class="warnbox">${icon("warning")}<span>Cloudflare reported ${t.outcome.status.replace("_", " ")}${t.outcome.reason ? `: ${t.outcome.reason}` : ""}. Check the address and send again.</span></div>`
        : html`<span class="help">Waiting for Cloudflare to report delivery…</span>`);
      if (!ok && !t.outcome.terminal && !t.outcome.stale) { clearTimeout(timer); timer = setTimeout(update, 3000); }
    } else if (t.pending && ++pendingPolls <= 20) { clearTimeout(timer); timer = setTimeout(update, 3000); }
    else if (t.pending) { status.replaceChildren(html`<div class="warnbox">${icon("warning")}<span>The last send did not finish. Send again: the same message is reused if it went out.</span></div>`); }
    else { outcome.replaceChildren(); status.replaceChildren(); }
    const left = t.lock_until ? Math.max(0, Math.ceil((new Date(t.lock_until) - Date.now()) / 1000)) : 0;
    send.disabled = left > 0 || !from || !data.key || data.app.state === "paused";
    const sent = t.sent_at ? `Sent ${relTime(t.sent_at)}. ` : "";
    sendMeta.textContent = left > 0 ? `${sent}Send again unlocks in ${left} s; to the same address it repeats the earlier message unless that one failed.` : sent ? `${sent}Sending again to the same address repeats the earlier message unless that one failed.` : "";
    if (left > 0) { clearTimeout(countdown); countdown = setTimeout(update, Math.min(left, 5) * 1000); }
  };
  const update = async () => {
    if (gone()) return;
    let fresh;
    try { ({ data: fresh } = await get(`/api/apps/${appId}/test`)); } catch (e) { if (!gone()) sendMeta.textContent = `Could not refresh: ${e.message}`; return; }
    if (gone()) return;
    paint(fresh.test);
  };
  send.addEventListener("click", async () => {
    const v = to.value.trim();
    if (!isEmail(v)) { toF.setError("Enter a full address you can read."); return; }
    toF.setError(null); send.disabled = true;
    try { const { data: r } = await post(`/api/apps/${appId}/test`, { to: v }); paint(r.test); } catch (e) { sendMeta.textContent = e.message; send.disabled = false; }
  });
  const toF = field({ label: "Recipient", control: to, help: from ? `Sent as ${from.name} <${from.address}> with the key ${data.key?.prefix ?? ""}…: the same send your service will make.` : "" });
  if (data.test.sent_at || data.test.lock_until || data.test.pending) paint(data.test);
  return html`<div class="stack">${panel({ title: `3 · Test send as ${data.app.name}`, body: html`<div class="stack">${dl([{ label: "App", value: html`<a href="/app/apps/${appId}">${data.app.name}</a>` }, { label: "From", value: from ? html`<span class="mono">${from.address}</span>` : html`<span class="meta">—</span>` }, { label: "Key", value: data.key ? html`<span class="mono">${data.key.prefix}…</span>` : html`<span class="meta">none live</span>` }])}${blockers}<div class="row" style="align-items: flex-end; flex-wrap: wrap">${toF.el}${send}</div>${sendMeta}</div>` })}${outcome}${status}<div class="row" style="justify-content: flex-end"><a class="btn btn-ghost" href="/app/apps/${appId}/keys">Connect an agent or a service</a>${done}</div></div>`;
}
