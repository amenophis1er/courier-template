// First-run wizard (04 §0): Token · Domain · Test send · First app. Renders without the shell.
// Live: GET /api/setup, POST /api/setup/{token,domain,test,received,complete}. Domains and apps use their own routes.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { stageRail, panel, codeBlock } from "../ui/bits.js";
import { field, input, checkbox, isEmail } from "../ui/forms.js";
import { errorBox, keyReveal } from "../ui/dialog.js";
import { outcomeRow, outcomeStack } from "../ui/outcome.js";
import { relTime } from "../ui/format.js";
import { chip } from "../ui/chip.js";

export const bare = true;
export const title = () => "Set up Courier";
const STEPS = [{ key: "1", name: "Cloudflare token" }, { key: "2", name: "Sending domain" }, { key: "3", name: "Test send" }, { key: "4", name: "First app" }];

export async function render(ctx) {
  const { data } = await get("/api/setup");
  const setup = data.setup;
  // The URL may not run ahead of what is saved: the server derives the step (token → domain → test → app), and a step
  // beyond it would show earlier steps as done when they are not (a domain added under Domains is not yet chosen here).
  const serverStep = setup.step === null ? null : String(setup.step);
  const requested = ctx.params.step ? String(ctx.params.step) : null;
  if (requested && serverStep && Number(requested) > Number(serverStep)) { ctx.navigate(`/setup/${serverStep}`, { replace: true }); return html`<div></div>`; }
  const step = requested ?? serverStep ?? "4";
  const root = html`<div class="wizard"><aside class="wizard-rail"><span style="font-weight: 600; font-size: 15px">Set up Courier</span>${stageRail(STEPS, { current: step, label: "Steps", horizontal: ctx.isNarrow() })}<span class="meta" style="margin-top: auto">Protected by Cloudflare Access. Each step saves on its own; you can leave and come back.</span></aside><main class="wizard-body" tabindex="-1"></main></div>`;
  const main = q(root, ".wizard-body");
  main.append(html`<div class="note" style="background: var(--c-surface-2)"><span class="glyph g-good">${icon("good")}</span><span>Protected as <span class="mono">${ctx.whoami?.email ?? setup.owner.email}</span> via <span class="mono">${setup.owner.team}</span></span></div>`);
  const views = { 1: stepToken, 2: stepDomain, 3: stepTest, 4: stepApp };
  main.append(await (views[step] ?? stepToken)(setup, ctx));
  return root;
}

function foot(primary, back) {
  return html`<div class="wizard-foot">${back ? html`<a class="btn" href="/app/setup/${back}">Back</a>` : ""}${primary}</div>`;
}

// The "Create token" form at Cloudflare, pre-filled with Courier's permissions (the short keys of the permission reference).
// Cloudflare has no OAuth for self-hosted apps, so the owner creates the token there and pastes it back; the form still asks
// them to narrow the zones and set an expiry.
const TOKEN_PERMISSIONS = [
  ["email_sending", "edit"], ["email_routing_rule", "edit"], ["email_routing_address", "edit"], ["zone_settings", "edit"],
  ["queues", "edit"], ["dns", "edit"], ["zone", "read"], ["account_analytics", "read"], ["d1", "read"],
];
export function tokenFormUrl(host = location.host) {
  const keys = JSON.stringify(TOKEN_PERMISSIONS.map(([key, type]) => ({ key, type })));
  return `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(keys)}&accountId=*&zoneId=all&name=${encodeURIComponent(`Courier (${host})`)}`;
}

async function stepToken(setup, ctx) {
  const create = html`<a class="btn" href="${tokenFormUrl()}" target="_blank" rel="noopener noreferrer">Create the token at Cloudflare ${icon("right")}</a>`;
  const tf = field({ label: "API token", control: input({ type: "password", mono: true }), help: "The button opens Cloudflare's token form with Courier's permissions filled in: Email Sending, Email Routing, Zone Settings, Queues and DNS (Edit), Zone and Account Analytics (Read). There, narrow \"All zones\" to the zones Courier will send from and set an expiry, create it, then paste it here. Courier tests each permission, stores the token encrypted and shows only its fingerprint." });
  // Shown only when the token reaches several accounts (the server answers 422 account_required naming them).
  const af = field({ label: "Account id", control: input({ mono: true, placeholder: "32 hex characters" }), help: "This token reaches several accounts; paste the id of the one Courier should use." });
  af.el.classList.add("hidden");
  const next = html`<button type="submit" class="btn btn-primary">Test and continue</button>`;
  const errSlot = html`<div class="hidden"></div>`;
  const results = html`<div class="hidden"></div>`;
  const form = html`<form class="stack" novalidate><div class="col"><h1 class="page">Cloudflare token</h1><p class="text-2">Courier talks to Cloudflare with a scoped API token you create in the dashboard.</p></div>${panel({ title: "Token", body: html`<div class="stack"><div class="row">${create}</div>${tf.el}${af.el}${errSlot}${results}${setup.token.fingerprint ? html`<span class="meta">Current token fingerprint <span class="mono">${setup.token.fingerprint}</span>. Paste a new one to replace it, or continue.</span>` : ""}</div>` })}${foot(next)}</form>`;
  const idle = () => { next.disabled = false; next.removeAttribute("aria-busy"); next.textContent = "Test and continue"; };
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); errSlot.classList.add("hidden"); results.classList.add("hidden"); tf.setError(null); af.setError(null);
    const v = tf.control.value.trim();
    if (!v && setup.token.fingerprint) { ctx.navigate("/setup/2"); return; }
    if (v.length < 20) { tf.setError("Paste the whole token; Cloudflare tokens are 40 characters."); return; }
    next.disabled = true; next.setAttribute("aria-busy", "true"); next.textContent = "Testing…";
    const body = { token: v };
    const acct = af.control.value.trim();
    if (acct) body.account_id = acct;
    try {
      const { data } = await post("/api/setup/token", body);
      const perms = data.token?.permissions ?? [];
      if (perms.every((p) => p.ok)) { ctx.navigate("/setup/2"); return; }
      // Saved, with warnings: the owner sees what failed and what it costs before going on.
      mount(results, permissionList(perms, html`<a class="btn btn-primary" href="/app/setup/2">Continue</a>`));
      results.classList.remove("hidden"); idle();
    } catch (err) {
      if (err?.name === "account_required") { af.el.classList.remove("hidden"); af.setError(acct ? "Not one of the accounts this token reaches." : null); }
      mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); idle();
    }
  });
  return form;
}

function permissionList(perms, action) {
  const rows = perms.map((p) => html`<div class="perm"><span>${p.name}</span><span class="row"><span class="glyph ${p.ok ? "g-good" : "g-warning"}">${icon(p.ok ? "good" : "warning")}</span><span class="meta">${p.ok ? "passed" : `failed: ${p.effect ?? p.detail ?? "some features are unavailable"}`}</span></span></div>`);
  return html`<div class="stack"><span class="lbl">Token saved. Permissions</span><div class="col" style="gap: 0">${rows}</div>${action}</div>`;
}

async function stepDomain(setup, ctx) {
  let domains = [];
  try { const { data } = await get("/api/domains"); domains = data.domains.filter((d) => !d.removed_at); } catch { /* empty */ }
  const list = html`<div class="col" style="gap: 0"></div>`;
  let chosen = setup.domain?.id ?? domains.find((d) => d.sendable)?.id ?? null;
  const next = html`<button type="button" class="btn btn-primary" disabled=${!chosen}>Continue</button>`;
  const render = () => {
    list.replaceChildren();
    if (!domains.length) list.append(html`<div class="tbl-empty" style="padding: 16px 0"><span>No domain yet. Add one; Courier adds the DNS records and verifies it, then come back here.</span><a class="btn btn-primary" href="/app/domains/add">Add domain</a></div>`);
    for (const d of domains) {
      const row = html`<label class="radio" style="padding: 10px 0; border-top: 1px solid var(--c-border); justify-content: space-between"><span class="row"><input type="radio" name="domain" checked=${d.id === chosen} disabled=${!d.sendable}><span class="mono">${d.name}</span></span>${chip("sending", d.sendable ? "verified" : "pending")}</label>`;
      q(row, "input").addEventListener("change", () => { chosen = d.id; next.disabled = false; });
      list.append(row);
    }
    if (domains.length) list.append(html`<div style="padding-top: 10px"><a class="btn btn-sm" href="/app/domains/add">Add another domain</a></div>`);
  };
  render();
  const errSlot = html`<div class="hidden"></div>`;
  next.addEventListener("click", async () => {
    const d = domains.find((x) => x.id === chosen);
    if (!d) return;
    errSlot.classList.add("hidden"); next.disabled = true; next.setAttribute("aria-busy", "true");
    try { await post("/api/setup/domain", { domain_id: d.id, name: d.name }); ctx.navigate("/setup/3"); }
    catch (e) { mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); next.disabled = false; next.removeAttribute("aria-busy"); }
  });
  return html`<div class="stack"><div class="col"><h1 class="page">Sending domain</h1><p class="text-2">Pick the verified domain the test message and your first app send from.</p></div>${panel({ title: "Domains", body: html`<div class="stack">${list}${errSlot}</div>` })}${foot(next, "1")}</div>`;
}

async function stepTest(setup, ctx) {
  const dom = setup.domain?.name ?? "mail.example.com";
  const to = input({ value: setup.test.to ?? ctx.whoami?.email ?? "", placeholder: "you@example.com", width: "360px" });
  const send = html`<button type="button" class="btn btn-primary">Send test</button>`;
  const sendMeta = html`<span class="meta" role="status"></span>`;
  const outcome = html`<div></div>`;
  const delivered = checkbox({ label: "Delivered to the server", disabled: true, checked: setup.test.outcome?.status === "delivered", help: "Ticks itself when Cloudflare reports delivered. Waiting…" });
  const received = checkbox({ label: "I received it", checked: setup.test.received_confirmed, help: "Check your inbox, and the spam folder; tick when you see the message.", onChange: async (v) => {
    try { await post("/api/setup/received", { confirmed: v }); update(); }
    catch (e) { received.input.checked = !v; received.setHelp(`Could not save: ${e.message}`); }
  } });
  const next = html`<button type="button" class="btn btn-primary" disabled>Continue</button>`;
  next.addEventListener("click", () => ctx.navigate("/setup/4"));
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
      next.disabled = !(ok && t.received_confirmed);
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
  const toF = field({ label: "Recipient", control: to, help: `Sent from courier@${dom} by the courier system app.` });
  if (setup.test.sent_at || setup.test.lock_until || setup.test.pending) update();
  return html`<div class="stack"><div class="col"><h1 class="page">Test send</h1><p class="text-2">One message proves the domain, the token and the event subscription work end to end.</p></div>${panel({ title: "Send a test", body: html`<div class="stack"><div class="row" style="align-items: flex-end; flex-wrap: wrap">${toF.el}${send}</div>${sendMeta}</div>` })}${outcome}<fieldset class="panel" style="margin: 0; padding: 16px; border: 1px solid var(--c-border)"><legend class="lbl" style="padding: 0 6px">Both are needed to continue</legend><div class="stack">${delivered}${received}</div></fieldset>${foot(next, "2")}</div>`;
}

async function stepApp(setup, ctx) {
  const { appNameError, APP_NAME_HELP } = await import("./apps.js");
  const domain = setup.domain ?? null;
  const nameF = field({ label: "Name", control: input({ placeholder: "Billing" }), help: `${domain ? `The first app sends from ${domain.name}; add more later under Apps. ` : ""}${APP_NAME_HELP}` });
  const create = html`<button type="submit" class="btn btn-primary" disabled=${!domain}>Create app and show its key</button>`;
  const skip = html`<button type="button" class="btn">Skip for now</button>`;
  skip.addEventListener("click", async () => {
    skip.disabled = true;
    try { await post("/api/setup/complete", {}); ctx.navigate("/"); }
    catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); skip.disabled = false; }
  });
  const errSlot = html`<div class="hidden"></div>`;
  // An app needs at least one sender grant, and this step grants the wizard's domain: without one it cannot be created yet.
  const noDomain = domain ? null : html`<div class="warnbox">${icon("warning")}<span>No sending domain is chosen yet, and an app needs at least one sender grant. <a href="/app/setup/2">Pick a domain in step 2</a>, then come back to create the app.</span></div>`;
  const form = html`<form class="stack" novalidate><div class="col"><h1 class="page">First app</h1><p class="text-2">Apps hold API keys, sender grants and budgets. Your services send through them.</p></div>${panel({ title: "App", body: html`<div class="stack">${noDomain}${nameF.el}${errSlot}</div>` })}<div class="wizard-foot"><a class="btn" href="/app/setup/3">Back</a>${skip}${create}</div></form>`;
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); nameF.setError(null); errSlot.classList.add("hidden");
    if (!domain) return;
    const n = nameF.control.value.trim();
    const nameErr = appNameError(n);
    if (nameErr) { nameF.setError(nameErr); return; }
    create.disabled = true; create.setAttribute("aria-busy", "true"); create.textContent = "Creating…";
    try {
      const { data } = await post("/api/apps", { name: n, grants: [domain.id] });
      // The key is shown before anything else can fail: it is shown once.
      await keyReveal({ title: `API key for ${data.app.name}`, label: `API key for ${data.app.name}`, secret: data.key, appName: data.app.name, warning: "This key is shown once. Courier stores only its hash; it cannot be shown again.", curl: { origin: location.origin, from: `${data.app.name} <noreply@${setup.domain?.name ?? "mail.example.com"}>`, to: ctx.whoami?.email || "you@example.com" } });
      try { await post("/api/setup/complete", { app: { id: data.app.id } }); } catch { /* the app exists and its key is shown; the wizard can be completed on a later visit */ }
      ctx.navigate(`/apps/${data.app.id}`);
    } catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); create.disabled = false; create.removeAttribute("aria-busy"); create.textContent = "Create app and show its key"; }
  });
  return form;
}
