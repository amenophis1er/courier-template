// First run (04 §1, A30): Claim · Cloudflare token · Sending domain · First app and key · Test send. One card, no shell: the
// install is being claimed, not operated. Live: GET /api/setup, POST /api/setup/{claim,token,domain,app,test,received,complete}.
// Once complete the route redirects to the dashboard, which owns everything it set up.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { stageRail, panel, dl } from "../ui/bits.js";
import { field, input, checkbox, isEmail, select } from "../ui/forms.js";
import { errorBox, keyReveal } from "../ui/dialog.js";
import { outcomeRow, outcomeStack } from "../ui/outcome.js";
import { relTime } from "../ui/format.js";
import { chip } from "../ui/chip.js";

export const bare = true;
export const title = () => "Set up Ownsend";
const STEPS = [{ key: "1", name: "Claim" }, { key: "2", name: "Cloudflare token" }, { key: "3", name: "Sending domain" }, { key: "4", name: "First app and key" }, { key: "5", name: "Test send" }];

export async function render(ctx) {
  try { sessionStorage.removeItem("courier:return-to"); } catch { /* private mode */ }
  const { data } = await get("/api/setup");
  const setup = data.setup;
  // The URL may not run ahead of what is saved: the server derives the step, and a later step would show earlier ones as
  // done when they are not. Once complete the page is closed: the dashboard owns everything it set up.
  const serverStep = setup.step === null ? null : String(setup.step);
  const requested = ctx.params.step ? String(ctx.params.step) : null;
  if (requested && serverStep && Number(requested) > Number(serverStep)) { ctx.navigate(`/setup/${serverStep}`, { replace: true }); return html`<div></div>`; }
  if (serverStep === null) { ctx.navigate("/", { replace: true }); return html`<div></div>`; } // complete: the dashboard owns everything it set up
  const step = requested ?? serverStep;
  const root = html`<div class="fr">
    <header class="fr-top"><span class="fr-brand"><span class="brand-mark" aria-hidden="true">${icon("mail", 18)}</span>Ownsend</span></header>
    <main class="fr-main"><div class="fr-card">
      <aside class="fr-rail">${stageRail(STEPS, { current: step, label: "Steps", horizontal: ctx.isNarrow() })}</aside>
      <section class="fr-body" tabindex="-1"></section>
      <div class="fr-foot"></div>
    </div></main>
    <footer class="fr-bottom"><span>Ownsend <span class="mono">v${ctx.whoami?.version ?? ""}</span></span><span aria-hidden="true">·</span><a href="https://ownsend.dev/docs/" target="_blank" rel="noopener noreferrer">Documentation</a></footer>
  </div>`;
  const views = { 1: stepClaim, 2: stepToken, 3: stepDomain, 4: stepApp, 5: stepTest };
  const { body, foot } = await (views[step] ?? stepClaim)(setup, ctx);
  mount(q(root, ".fr-body"), body);
  mount(q(root, ".fr-foot"), foot);
  return root;
}

const back = (step) => html`<a class="btn btn-ghost" href="/app/setup/${step}">Back</a>`;
const foot = (left, ...right) => html`<div class="row" style="justify-content: space-between; width: 100%"><span>${left ?? ""}</span><span class="row">${right}</span></div>`;
const head = (h1, lead) => html`<div class="col"><h1 class="page">${h1}</h1><p class="text-2">${lead}</p></div>`;
const busy = (btn, on, label) => { btn.disabled = on; if (on) btn.setAttribute("aria-busy", "true"); else btn.removeAttribute("aria-busy"); if (label) btn.textContent = label; };

// ---- 1 · Claim ----------------------------------------------------------------------------------------------------------

async function stepClaim(setup, ctx) {
  const email = ctx.whoami?.email || setup.owner.email || "";
  const team = ctx.whoami?.team || setup.owner.team || "Cloudflare Access";
  const initial = (email.trim()[0] || "?").toUpperCase();
  const identity = html`<div class="fr-id"><span class="fr-av" aria-hidden="true">${initial}</span><span class="col" style="gap: 2px; min-width: 0"><b class="ellipsis">${email}</b><span class="meta">${ctx.whoami?.auth?.mode === "passkey" ? "Signed in with a passkey" : html`<span>Signed in through Cloudflare Access <span aria-hidden="true">·</span> <span class="mono">${team}</span></span>`}</span></span>${chip("sending", "verified", { label: setup.claimed_at ? "Owner" : "Verified", noGlossary: true })}</div>`;
  const alertF = field({ label: "Address for alerts and the test send", block: true, control: input({ type: "email", value: setup.owner.alert_to || email, placeholder: "you@example.com" }), help: "Alerts (a failing token, bounce rates, retention) and the test message in step 5 go here. Change it later under Settings › Data." });
  const errSlot = html`<div class="hidden"></div>`;
  const next = html`<button type="submit" class="btn btn-primary">${setup.claimed_at ? "Continue" : "This is me: claim and continue"}</button>`;
  const body = html`<form class="stack" id="claim" novalidate>${head("Welcome to your Ownsend", html`<span>This install at <span class="mono">${location.host}</span> is yours: the identity you signed in with is its owner, the only one who can open the dashboard, approve agents and change settings.</span>`)}${identity}<div class="warnbox">${icon("warning")}<span>${ctx.whoami?.auth?.mode === "passkey" ? "Ownership is permanent. Only your passkeys get in. If you lose them, the sign-in page's recovery registers a new one with the Worker's CLAIM_CODE variable." : "Ownership is permanent. Only this identity gets in; another identity in the Access policy is refused and the attempt recorded. Changing the owner later is a recovery procedure in Settings › Account."}</span></div>${alertF.el}${errSlot}</form>`;
  body.addEventListener("submit", async (e) => {
    e.preventDefault(); alertF.setError(null); errSlot.classList.add("hidden");
    const v = alertF.control.value.trim();
    if (!isEmail(v)) { alertF.setError("Enter one address you can read."); return; }
    busy(next, true, "Saving…");
    try { await post("/api/setup/claim", { alert_to: v }); ctx.navigate("/setup/2"); }
    catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); busy(next, false, setup.claimed_at ? "Continue" : "This is me: claim and continue"); }
  });
  next.setAttribute("form", "claim");
  return { body, foot: foot(null, next) };
}

// ---- 2 · Token ----------------------------------------------------------------------------------------------------------

// The "Create token" form at Cloudflare, pre-filled with Ownsend's permissions (the short keys of the permission reference).
// Cloudflare has no OAuth for self-hosted apps, so the owner creates the token there and pastes it back; the form still asks
// them to narrow the zones and set an expiry.
const TOKEN_PERMISSIONS = [
  ["email_sending", "edit"], ["email_routing_rule", "edit"], ["email_routing_address", "edit"], ["zone_settings", "edit"],
  ["queues", "edit"], ["dns", "edit"], ["zone", "read"], ["account_analytics", "read"], ["d1", "read"],
];
export function tokenFormUrl(host = location.host, accountId = null) {
  const keys = JSON.stringify(TOKEN_PERMISSIONS.map(([key, type]) => ({ key, type })));
  const acct = /^[0-9a-f]{32}$/.test(accountId ?? "") ? accountId : "*"; // known once a token resolved it: the form opens on that account
  return `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(keys)}&accountId=${acct}&zoneId=all&name=${encodeURIComponent(`Ownsend (${host})`)}`;
}

async function stepToken(setup, ctx) {
  const create = html`<a class="btn" href="${tokenFormUrl(location.host, setup.account_id)}" target="_blank" rel="noopener noreferrer">Create the token at Cloudflare ${icon("right")}</a>`;
  const tf = field({ label: "API token", block: true, control: input({ type: "password", mono: true }), help: "The button opens Cloudflare's token form with Ownsend's permissions filled in: Email Sending, Email Routing, Zone Settings, Queues and DNS (Edit), Zone, D1 and Account Analytics (Read). There, narrow \"All zones\" to the zones Ownsend will send from and set an expiry, create it, then paste it here. Ownsend tests each permission, stores the token encrypted and shows only its fingerprint." });
  // Shown only when the token reaches several accounts and Ownsend cannot tell which one it runs on (the server answers
  // 422 account_required with the accounts as details).
  let acctSel = null; // built from the server's list
  const af = html`<div class="hidden"></div>`;
  let afField = null;
  const next = html`<button type="submit" class="btn btn-primary" form="tok">Test and continue</button>`;
  const errSlot = html`<div class="hidden"></div>`;
  const results = html`<div class="hidden"></div>`;
  const body = html`<form class="stack" id="tok" novalidate>${head("Connect Cloudflare", "Ownsend drives Email Sending, Email Routing and DNS on your account through one scoped API token. It is stored encrypted and never leaves this Worker.")}<div class="row">${create}</div>${tf.el}${af}${errSlot}${results}${setup.token.fingerprint ? html`<span class="meta">Current token fingerprint <span class="mono">${setup.token.fingerprint}</span>. Paste a new one to replace it, or continue.</span>` : ""}</form>`;
  body.addEventListener("submit", async (e) => {
    e.preventDefault(); errSlot.classList.add("hidden"); results.classList.add("hidden"); tf.setError(null); afField?.setError(null);
    const v = tf.control.value.trim();
    if (!v && setup.token.fingerprint) { ctx.navigate("/setup/3"); return; }
    if (v.length < 20) { tf.setError("Paste the whole token; Cloudflare tokens are 40 characters."); return; }
    busy(next, true, "Testing…");
    const payload = { token: v };
    const acct = acctSel?.value ?? "";
    if (acct) payload.account_id = acct;
    try {
      const { data } = await post("/api/setup/token", payload);
      const perms = data.token?.permissions ?? [];
      // A line "not confirmed yet" on a token this new is asked again by Ownsend: nothing for the owner to weigh here.
      if (perms.every((p) => p.ok || p.pending)) { ctx.navigate("/setup/3"); return; }
      // Saved, with warnings: the owner sees what failed and what it costs before going on.
      mount(results, permissionList(perms, html`<a class="btn btn-primary" href="/app/setup/3">Continue</a>`));
      results.classList.remove("hidden"); busy(next, false, "Test and continue");
    } catch (err) {
      const list = err?.name === "account_required" && Array.isArray(err.details?.accounts) ? err.details.accounts : null;
      if (list?.length) {
        acctSel = select({ options: list.map((a) => ({ value: a.id, label: `${a.name} · ${a.id}` })), value: list.some((a) => a.id === acct) ? acct : "", ariaLabel: "Account" });
        afField = field({ label: "Account", block: true, control: acctSel, help: "This token reaches several accounts; choose the one this Ownsend runs on, then Test and continue." });
        mount(af, afField.el); af.classList.remove("hidden");
        if (acct && !list.some((a) => a.id === acct)) afField.setError("Not one of the accounts this token reaches.");
        if (!acct) { acctSel.focus(); busy(next, false, "Test and continue"); return; } // the list is the message
      }
      mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); busy(next, false, "Test and continue");
    }
  });
  return { body, foot: foot(back(1), next) };
}

function permissionList(perms, action) {
  const rows = perms.map((p) => html`<div class="perm"><span>${p.name}</span><span class="row"><span class="glyph ${p.ok ? "g-good" : p.pending ? "g-waiting" : "g-warning"}">${icon(p.ok ? "good" : p.pending ? "waiting" : "warning")}</span><span class="meta">${p.ok ? "passed" : p.pending ? "not confirmed yet on this new token; Ownsend asks again within 15 minutes" : `failed: ${p.effect ?? p.detail ?? "some features are unavailable"}`}</span></span></div>`);
  return html`<div class="stack"><span class="lbl">Token saved. Permissions</span><div class="col" style="gap: 0">${rows}</div>${action}</div>`;
}

// ---- 3 · Domain ---------------------------------------------------------------------------------------------------------

async function stepDomain(setup, ctx) {
  let domains = [];
  try { const { data } = await get("/api/domains"); domains = data.domains.filter((d) => !d.removed_at); } catch { /* empty */ }
  const list = html`<div class="col" style="gap: 0"></div>`;
  const returned = ctx.query.domain && domains.some((d) => d.id === ctx.query.domain && d.sendable) ? ctx.query.domain : null; // back from Add a domain
  let chosen = returned ?? setup.domain?.id ?? domains.find((d) => d.sendable)?.id ?? null;
  const next = html`<button type="button" class="btn btn-primary" disabled=${!chosen}>Continue</button>`;
  const renderList = () => {
    list.replaceChildren();
    if (!domains.length) list.append(html`<div class="tbl-empty" style="padding: 16px 0"><span>No domain yet. Add one: Ownsend adds the DNS records, verifies them and confirms suppression handling, then brings you back here.</span><a class="btn btn-primary" href="/app/domains/add">Add a domain</a></div>`);
    for (const d of domains) {
      const row = html`<label class="radio" style="padding: 10px 0; border-top: 1px solid var(--c-border); justify-content: space-between"><span class="row"><input type="radio" name="domain" checked=${d.id === chosen} disabled=${!d.sendable}><span class="mono">${d.name}</span></span><span class="row">${chip("sending", d.sendable ? "verified" : "pending")}${d.sendable ? "" : html`<a class="btn btn-sm" href="/app/domains/${d.id}/add">Resume</a>`}</span></label>`;
      q(row, "input").addEventListener("change", () => { chosen = d.id; next.disabled = false; });
      list.append(row);
    }
    if (domains.length) list.append(html`<div style="padding-top: 10px"><a class="btn btn-sm" href="/app/domains/add">Add another domain</a></div>`);
  };
  renderList();
  const errSlot = html`<div class="hidden"></div>`;
  next.addEventListener("click", async () => {
    const d = domains.find((x) => x.id === chosen);
    if (!d) return;
    errSlot.classList.add("hidden"); busy(next, true);
    try { await post("/api/setup/domain", { domain_id: d.id, name: d.name }); ctx.navigate("/setup/4"); }
    catch (e) { mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); busy(next, false); }
  });
  const body = html`<div class="stack">${head("Pick the sending domain", "A subdomain of a zone on this account, such as mail.example.com. Your first app and the test message send from it; the zone's own mail is not touched.")}${list}${errSlot}</div>`;
  return { body, foot: foot(back(2), next) };
}

// ---- 4 · First app and key ----------------------------------------------------------------------------------------------

async function stepApp(setup, ctx) {
  const { appNameError, APP_NAME_HELP } = await import("./apps.js");
  const domain = setup.domain ?? null;
  const errSlot = html`<div class="hidden"></div>`;
  if (setup.app) {
    // Already made (a resumed wizard): show it, go on. More apps are made under Apps.
    const next = html`<a class="btn btn-primary" href="/app/setup/5">Continue</a>`;
    const body = html`<div class="stack">${head("First app and key", "Your services send through apps. An app holds keys, the addresses it may send as, and a daily budget.")}${dl([{ label: "App", value: html`<a href="/app/apps/${setup.app.id}">${setup.app.name}</a>` }, { label: "Key", value: setup.app.key_prefix ? html`<span><span class="mono">${setup.app.key_prefix}…</span> <span class="meta">shown once at creation; rotate it on the app's Keys tab if it was lost</span></span>` : html`<span class="meta">the wizard's key was rotated or revoked; the test uses the system app</span>` }, { label: "Sends from", value: html`<span class="mono">*@${domain?.name ?? "—"}</span>` }])}</div>`;
    return { body, foot: foot(back(3), next) };
  }
  const nameF = field({ label: "App name", block: true, control: input({ placeholder: "Billing" }), help: `${domain ? `Granted every address on ${domain.name}, daily budget 1,000 recipients; both change later under Apps. ` : ""}${APP_NAME_HELP}` });
  const create = html`<button type="submit" class="btn btn-primary" form="app" disabled=${!domain}>Create app and show its key</button>`;
  const skip = html`<button type="button" class="btn">Skip for now</button>`;
  const lock = (on) => { busy(skip, on); busy(create, on, on ? "Creating…" : "Create app and show its key"); if (on) create.disabled = true; else create.disabled = !domain; };
  skip.addEventListener("click", async () => {
    lock(true); busy(create, true);
    try { await post("/api/setup/app", { skip: true }); ctx.navigate("/setup/5"); }
    catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); lock(false); }
  });
  const noDomain = domain ? null : html`<div class="warnbox">${icon("warning")}<span>No sending domain is chosen yet, and an app needs at least one sender grant. <a href="/app/setup/3">Pick a domain in step 3</a>, then come back.</span></div>`;
  const body = html`<form class="stack" id="app" novalidate>${head("First app and key", "Your services send through apps. An app holds keys, the addresses it may send as, and a daily budget. The key is shown once.")}${noDomain}${nameF.el}${errSlot}</form>`;
  body.addEventListener("submit", async (e) => {
    e.preventDefault(); nameF.setError(null); errSlot.classList.add("hidden");
    if (!domain) return;
    const n = nameF.control.value.trim();
    const nameErr = appNameError(n);
    if (nameErr) { nameF.setError(nameErr); return; }
    lock(true);
    try {
      const { data } = await post("/api/setup/app", { name: n });
      // The key is shown before anything else can happen: it is shown once. `data.app` is set even when the state save failed.
      const appName = data.app?.name ?? n;
      await keyReveal({ title: `API key for ${appName}`, label: `API key for ${appName}`, secret: data.key, appName, warning: data.warning ? `${data.warning} This key is shown once.` : "This key is shown once. Ownsend stores only its hash; it cannot be shown again.", curl: { origin: location.origin, from: `${appName} <${data.setup?.test?.from?.address ?? `noreply@${domain.name}`}>`, to: setup.owner.alert_to || ctx.whoami?.email || "you@example.com" } });
      ctx.navigate("/setup/5");
    } catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); lock(false); }
  });
  return { body, foot: foot(back(3), skip, create) };
}

// ---- 5 · Test send ------------------------------------------------------------------------------------------------------

async function stepTest(setup, ctx) {
  const dom = setup.domain?.name ?? "mail.example.com";
  const from = setup.test.from ?? { address: `courier@${dom}`, name: "Ownsend" };
  const viaApp = !!setup.app && from.address !== `courier@${dom}`;
  const to = input({ type: "email", value: setup.test.to ?? setup.owner.alert_to ?? ctx.whoami?.email ?? "", placeholder: "you@example.com", width: "360px" });
  const send = html`<button type="button" class="btn btn-primary">Send test</button>`;
  const sendMeta = html`<span class="meta" role="status"></span>`;
  const outcome = html`<div></div>`;
  const delivered = checkbox({ label: "Delivered to the server", disabled: true, checked: setup.test.outcome?.status === "delivered", help: "Ticks itself when Cloudflare reports delivered. Waiting…" });
  const received = checkbox({ label: "I received it", checked: setup.test.received_confirmed, help: "Check your inbox, and the spam folder; tick when you see the message.", onChange: async (v) => {
    try { await post("/api/setup/received", { confirmed: v }); update(); }
    catch (e) { received.input.checked = !v; received.setHelp(`Could not save: ${e.message}`); }
  } });
  const errSlot = html`<div class="hidden"></div>`;
  const finish = html`<button type="button" class="btn btn-primary" disabled>Open the dashboard</button>`;
  const skip = html`<button type="button" class="btn">Skip for now</button>`;
  const complete = async (btn) => {
    busy(btn, true);
    try { await post("/api/setup/complete", {}); ctx.navigate("/"); }
    catch (e) { mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); busy(btn, false); }
  };
  finish.addEventListener("click", () => complete(finish));
  skip.addEventListener("click", () => complete(skip));
  // Polls stop when the route changes: the router aborts ctx.signal, and a pending timer is cleared.
  let timer = null, countdown = null;
  const gone = () => ctx.signal?.aborted === true;
  ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); clearTimeout(countdown); });
  const update = async () => {
    if (gone()) return;
    let data;
    try { ({ data } = await get("/api/setup")); } catch (e) { if (!gone()) sendMeta.textContent = `Could not refresh the test status: ${e.message}`; return; }
    if (gone()) return;
    const t = data.setup.test;
    if (t.outcome) {
      mount(outcome, panel({ title: "Test message", body: ctx.isNarrow() ? outcomeStack(t.outcome) : outcomeRow(t.outcome, { milestones: { accepted_at: t.sent_at, submitted_at: t.sent_at } }), bodyPadding: false }));
      const ok = t.outcome.status === "delivered";
      delivered.input.checked = ok;
      delivered.setHelp(ok ? "Cloudflare reported delivered." : t.outcome.status === "bounced_hard" || t.outcome.status === "failed" ? `Cloudflare reported ${t.outcome.status.replace("_", " ")}: ${t.outcome.reason ?? ""}. Check the address and send again.` : "Ticks itself when Cloudflare reports delivered. Waiting…");
      finish.disabled = !(ok && t.received_confirmed);
      // Poll while the outcome can still move; a final one (delivered, bounced, failed, …) or a stale one stops.
      if (!ok && !t.outcome.terminal && !t.outcome.stale) { clearTimeout(timer); timer = setTimeout(update, 3000); }
      else if (!ok) delivered.setHelp(`Cloudflare reported ${t.outcome.status.replace("_", " ")}${t.outcome.reason ? `: ${t.outcome.reason}` : ""}. Check the address and send again.`);
    } else if (t.pending) { clearTimeout(timer); timer = setTimeout(update, 3000); } // a send claimed in another tab: its result is coming
    else outcome.replaceChildren();
    // The lock is the server's, whatever happened to the last test (a domain change keeps it).
    const left = t.lock_until ? Math.max(0, Math.ceil((new Date(t.lock_until) - Date.now()) / 1000)) : 0;
    send.disabled = left > 0;
    const sent = t.sent_at ? `Sent ${relTime(t.sent_at)}. ` : "";
    sendMeta.textContent = left > 0 ? `${sent}Send again unlocks in ${left} s; to the same address it repeats the earlier message unless that one failed.` : sent ? `${sent}Sending again to the same address repeats the earlier message unless that one failed.` : "";
    if (left > 0) { clearTimeout(countdown); countdown = setTimeout(update, Math.min(left, 5) * 1000); }
  };
  send.addEventListener("click", async () => {
    const v = to.value.trim();
    if (!isEmail(v)) { toF.setError("Enter a full address you can read."); return; }
    toF.setError(null); send.disabled = true;
    try { await post("/api/setup/test", { to: v }); update(); } catch (e) { sendMeta.textContent = e.message; send.disabled = false; }
  });
  const toF = field({ label: "Recipient", control: to, help: viaApp ? `Sent as ${from.name} <${from.address}> by the app ${setup.app.name}, with the key you were shown: the same send your service will make.` : `Sent from ${from.address} by Ownsend's system app.` });
  if (setup.test.sent_at || setup.test.lock_until || setup.test.pending) update();
  const body = html`<div class="stack">${head("Send the first message", "One real message proves the domain, the token, the key and the event subscription work end to end.")}<div class="row" style="align-items: flex-end; flex-wrap: wrap">${toF.el}${send}</div>${sendMeta}${outcome}<fieldset class="panel" style="margin: 0; padding: 16px; border: 1px solid var(--c-border)"><legend class="lbl" style="padding: 0 6px">Both open the dashboard</legend><div class="stack">${delivered}${received}</div></fieldset>${errSlot}</div>`;
  return { body, foot: foot(back(4), skip, finish) };
}
