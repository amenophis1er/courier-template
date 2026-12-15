// Settings (04 §11): Owner · Cloudflare token · Kill switch · Retention · Alerts · Diagnostics · About · Uninstall.
// Live: GET|PATCH /api/settings, POST /api/settings/token/test, GET /api/alerts, GET /api/jobs, GET /api/dead-letters,
// GET /api/recovery, GET /api/diagnostics (download).
import { html, q, mount } from "../ui/html.js";
import { icon, toneGlyph } from "../ui/icons.js";
import { get, post, patch, del } from "../api.js";
import { chip } from "../ui/chip.js";
import { panel, dl, codeBlock, copyId, tabs } from "../ui/bits.js";
import { table, panelError, skeleton } from "../ui/table.js";
import { relTime, absUtc, bytes, num, readable, safeHref, plural } from "../ui/format.js";
import { field, numberWithUnit, input, toggle, segmented, checkbox } from "../ui/forms.js";
import { confirm, formDialog, errorBox, openDialog, errorDialog, keyReveal } from "../ui/dialog.js";
import { select } from "../ui/forms.js";
import { refreshBanners } from "../app.js";
import { registerPasskey, logout as authLogout, supported as passkeysSupported } from "../auth.js";

export const title = () => "Settings";

export async function render(ctx) {
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Settings</h1><span class="meta">Account-wide controls. App-level policy lives on each app.</span></div></div></div>`;
  const { data } = await get("/api/settings");
  const s = data.settings;
  let recovery = null;
  try { recovery = (await get("/api/recovery")).data; } catch { /* shown as unavailable */ }

  const ownerPanel = () => {
    // Owner
    const rec = html`<details><summary style="color: var(--c-accent); cursor: pointer">Recovery procedure</summary><div class="stack" style="padding-top: 12px"></div></details>`;
    const recBody = q(rec, "div");
    if (recovery) { recBody.append(html`<p class="text-2">${recovery.message}</p>`); const ol = html`<ol class="inter-steps"></ol>`; for (const st of recovery.steps) ol.append(html`<li>${/^wrangler/.test(st) ? codeBlock(st) : st}</li>`); recBody.append(ol); }
    else recBody.append(html`<span class="meta">The recovery steps could not be loaded; they are in the README under “Lost owner identity”.</span>`);
    const owner = panel({ title: "Owner", id: "owner", body: html`<div class="stack">${dl([{ label: "Identity", value: ctx.whoami?.email ?? s.owner.email }, { label: "Subject", id: ctx.whoami?.sub ?? s.owner.sub, keep: 8 }, ...(s.owner.team ? [{ label: "Access team", value: html`<span class="mono" style="font-size: 12px">${s.owner.team}</span>` }] : []), { label: "Set at", value: html`<span title="${absUtc(s.owner.set_at)}">${absUtc(s.owner.set_at, { seconds: false })}</span>` }])}${rec}</div>` });
    return owner;
  };
  const passkeysPanel = () => {
    // Passkeys and sessions (A32): sign-in without Access, or layered behind it.
    const add = html`<button type="button" class="btn">Add a passkey</button>`;
    const p = panel({ title: "Passkeys", id: "passkeys", right: [add], body: skeleton(3) });
    const MODE = { access: "Cloudflare Access only", passkey: "Passkey only (no Zero Trust)", both: "Cloudflare Access, then a passkey" };
    const load = async () => {
      let d;
      try { ({ data: d } = await get("/api/passkeys")); } catch (e) { p.setBody(panelError(e, load)); return; }
      const rows = html`<div class="col" style="gap: 0"></div>`;
      if (!d.passkeys.length) rows.append(html`<span class="meta">No passkey yet.${d.mode === "access" ? " Add one to require it after Access, to sign in without Zero Trust, or to keep a way in if Access ever goes away." : ""}</span>`);
      for (const k of d.passkeys) {
        // The server refuses to remove the last passkey unless Access lets the owner in: say so here instead of after a click.
        const last = d.mode !== "access" && d.passkeys.length === 1;
        const rm = last
          ? html`<button type="button" class="btn btn-sm" disabled aria-describedby="pk-only-why" title="The only passkey: add another first.">Remove</button>`
          : html`<button type="button" class="btn btn-sm">Remove</button>`;
        const row = html`<div class="row" style="justify-content: space-between; padding: 8px 0; border-top: 1px solid var(--c-border)"><span class="col" style="gap: 2px; min-width: 0"><span class="row"><b>${k.name}</b>${k.current ? html`<span class="meta">· this session</span>` : ""}${k.rp_id !== d.host ? html`<span class="meta" title="Passkeys only work on the address they were made on">· for ${k.rp_id}</span>` : ""}</span><span class="meta">Added ${relTime(k.created_at)}${k.last_used_at ? ` · last used ${relTime(k.last_used_at)}` : " · never used"}${k.backed_up ? " · synced" : ""}</span></span>${rm}</div>`;
        if (!last) rm.addEventListener("click", async () => {
          const ok = await confirm({ title: `Remove ${k.name}?`, consequences: ["Sessions signed in with it end now.", "The device keeps its copy, which stops working here."], verb: "Remove" });
          if (!ok) return;
          try { await post(`/api/passkeys/${encodeURIComponent(k.id)}/remove`); await load(); } catch (e) { errorDialog(e); }
        });
        rows.append(row);
        if (last) rows.append(html`<span class="meta" id="pk-only-why">Your only way in: to remove or replace it, add a second passkey first (another device or a security key).</span>`);
      }
      const pkOwner = (ctx.whoami?.sub ?? "").startsWith("pk_");
      const none = !d.passkeys.length;
      // A mode that needs a passkey is offered only once one exists; a passkey owner has no Access identity to go back to.
      const modeSel = select({ options: [{ value: "access", label: MODE.access, disabled: pkOwner, meta: pkOwner ? "no Access identity" : undefined }, { value: "both", label: MODE.both, disabled: pkOwner || none, meta: pkOwner ? "no Access identity" : none ? "add a passkey first" : undefined }, { value: "passkey", label: MODE.passkey, disabled: none, meta: none ? "add a passkey first" : undefined }], value: d.mode, ariaLabel: "Sign-in mode", onChange: async (v) => {
        if (v === "passkey" && d.mode !== "passkey") {
          const ok = await confirm({ title: "Sign in with a passkey only?", consequences: ["Ownsend stops requiring Cloudflare Access; your passkey is the only way in.", ...(d.access_at_edge ? ["Cloudflare Access is in front of this page right now. It keeps asking at the edge until you delete the Access application in Zero Trust; do that after this switch, not before. The secrets TEAM_DOMAIN and POLICY_AUD can then go."] : []), "You can come back to Access from here while its secrets exist."], verb: "Use passkey only", danger: false });
          if (!ok) { modeSel.value = d.mode; modeSel.dispatchEvent(new Event("rerender")); return; }
        }
        try { await post("/api/auth/mode", { mode: v }); await load(); if (v !== "access") location.reload(); }
        catch (e) { errorDialog(e); modeSel.value = d.mode; modeSel.dispatchEvent(new Event("rerender")); }
      } });
      const modeF = field({ label: "Sign-in mode", control: !d.access_configured ? html`<span>${MODE[d.mode] ?? d.mode}</span>` : modeSel, help: !d.access_configured ? "Cloudflare Access is not configured on this Worker, so the passkey is the way in. Access can be put in front at the edge later; the owner stays as it is." : d.mode === "passkey" ? (d.access_at_edge ? "Ownsend no longer requires Access, but Zero Trust still asks at the edge: delete the Access application there (Access → Applications), then the secrets TEAM_DOMAIN and POLICY_AUD can go." : "Ownsend no longer requires Access, and nothing asks at the edge any more.") : "Access, then a passkey: a second factor, and the owner stays the one Access identity even when the Access policy admits several people. Passkey only: leave Zero Trust." });
      const others = html`<button type="button" class="btn btn-sm" disabled=${d.sessions <= 1}>Sign out everywhere else</button>`;
      others.addEventListener("click", async () => { try { const { data: r } = await post("/api/sessions/revoke-others"); others.textContent = `Signed out ${plural(r.revoked, "session")}`; others.disabled = true; } catch (e) { errorDialog(e); } });
      const out = html`<button type="button" class="btn btn-sm">Sign out</button>`;
      out.addEventListener("click", async () => { try { await authLogout(); location.href = "/app/"; } catch (e) { errorDialog(e); } });
      p.setBody(html`<div class="stack"><div class="col" style="gap: 0">${rows}<span class="help" style="margin-top: 8px">Passkeys are bound to the address they were made on (<span class="mono">${d.host}</span>). After a move to a custom domain, register one there through the sign-in page's recovery, which needs the Worker's CLAIM_CODE variable.</span></div>${modeF.el}${d.this_session ? html`<div class="row"><span class="meta">${plural(d.sessions, "signed-in session")}.</span>${others}${out}</div>` : ""}</div>`);
    };
    add.addEventListener("click", async () => {
      if (!passkeysSupported()) { errorDialog(new Error("This browser does not support passkeys.")); return; }
      const nameF = field({ label: "Name", control: input({ placeholder: "This laptop" }), help: "The device or manager that holds it." });
      const { done } = formDialog({ title: "Add a passkey", submitLabel: "Create passkey", fields: [nameF.el], hint: "Your browser asks you to create it: Touch ID, Windows Hello, a security key or a password manager.", onSubmit: async () => { await registerPasskey({ name: nameF.control.value.trim() || "Passkey" }); return true; } });
      try { if (await done) await load(); } catch { /* the dialog showed it */ }
    });
    load();
    return p;
  };
  const tokenPanel = () => {
    // Token
    const retest = html`<button type="button" class="btn">Re-test</button>`;
    const rotate = html`<button type="button" class="btn">Rotate token</button>`;
    const token = panel({ title: "Cloudflare token", id: "token", right: [retest, rotate], body: tokenBody(s.token) });
    retest.addEventListener("click", async () => { retest.disabled = true; retest.setAttribute("aria-busy", "true"); retest.textContent = "Testing…"; try { const { data: r } = await post("/api/settings/token/test"); token.setBody(tokenBody(r.token)); } catch (e) { token.setBody([errorBox(e), tokenBody(s.token)]); } retest.disabled = false; retest.removeAttribute("aria-busy"); retest.textContent = "Re-test"; });
    rotate.addEventListener("click", async () => {
      const tf = field({ label: "New token", control: input({ type: "password", mono: true, autocomplete: "off" }), help: "Pasted once and tested; Ownsend stores it encrypted and shows only its fingerprint." });
      const { done } = formDialog({ title: "Rotate the Cloudflare token", submitLabel: "Test and save", fields: [tf.el], onSubmit: async () => { if (tf.control.value.trim().length < 20) { tf.setError("Paste the whole token; it is longer than this."); throw new Error("Fix the token."); } await patch("/api/settings", { token: { value: tf.control.value.trim() } }); } });
      if (await done) ctx.refresh();
    });
    return token;
  };
  const killPanel = () => {
    // Kill switch
    const ks = toggle({ label: "Kill switch", checked: s.kill_switch.on, help: "On: new sends from every app except the system app are refused with 503 sending_disabled. Alerts still go out; queues, inbound and the dashboard keep working.", onChange: (next) => { toggleKill(next); return false; } });
    const ksMeta = html`<span class="meta">${s.kill_switch.on ? `On since ${absUtc(s.kill_switch.set_at, { seconds: false })}${s.kill_switch.reason ? ` · ${s.kill_switch.reason}` : ""}` : ""}</span>`;
    const kill = panel({ title: "Kill switch", id: "kill-switch", body: html`<div class="stack-sm">${ks}${ksMeta}</div>` });
    async function toggleKill(next) {
      const ok = await confirm({ title: next ? "Turn the kill switch on?" : "Turn the kill switch off?", verb: next ? "Turn on" : "Turn off", danger: next,
        consequences: next ? [html`<span>New sends from every app except the system app are refused with <span class="mono">503 sending_disabled</span> from now; alerts still go out; queued webhook deliveries and inbound routing continue.</span>`, "A banner stays on every page until it is turned off.", "The reason is recorded and shown in the banner."] : ["Apps send again from the next request. Paused apps stay paused.", "Nothing refused while the switch was on is retried."],
        reason: next ? { label: "Reason", required: true, help: "Shown in the banner." } : undefined,
        onConfirm: async ({ reason }) => { await patch("/api/settings", { kill_switch: { on: next, reason: reason ?? null } }); } });
      if (ok) { ks.setChecked(next); ksMeta.textContent = next ? `On since ${absUtc(new Date().toISOString(), { seconds: false })}` : ""; refreshBanners(); }
    }
    return kill;
  };
  const retentionPanel = () => {
    // Retention
    const r = s.retention;
    const meta = numberWithUnit({ value: r.metadata_days, unit: "days", min: 7, max: 365 });
    const bodies = numberWithUnit({ value: r.bodies_days, unit: "days", min: 0, max: 7 });
    const inbound = numberWithUnit({ value: r.inbound_days, unit: "days", min: 1, max: 90 });
    const cap = numberWithUnit({ value: r.inbound_size_cap_mb, unit: "MB", min: 1, max: 25 });
    const saveRet = html`<button type="button" class="btn btn-primary">Save</button>`;
    const retStatus = html`<span class="meta" role="status"></span>`;
    const gb = r.db_size_bytes / 1024 ** 3;
    const retention = panel({ title: "Retention", id: "retention", body: html`<div class="stack">
      <div class="fieldgrid">${field({ label: "Metadata", control: meta, block: true, help: "Log rows, recipients, evidence." }).el}${field({ label: "Bodies", control: bodies, block: true, help: "At most 7. Shortening applies to bodies already stored." }).el}${field({ label: "Inbound store", control: inbound, block: true, help: "Raw and parsed inbound messages, with their webhook deliveries. Shortening applies to messages already stored." }).el}${field({ label: "Global inbound size cap", control: cap, block: true, help: "Larger messages are rejected at the edge." }).el}</div>
      <span class="meta">${r.db_size_bytes === null ? "Database size: not measured yet (needs D1: Read on the token; the sync job measures it)" : `Database size ${gb >= 0.1 ? `${gb.toFixed(1)} GB` : `${(r.db_size_bytes / 1024 ** 2).toFixed(1)} MB`}`} · alert at 7 · bodies stop at 8 · sends stop at 9 GB · limit 10 GB</span>
      <div class="row">${saveRet}${retStatus}</div></div>` });
    saveRet.addEventListener("click", async () => {
      const next = { metadata_days: Number(meta.control.value), bodies_days: Number(bodies.control.value), inbound_days: Number(inbound.control.value), inbound_size_cap_mb: Number(cap.control.value) };
      if (next.bodies_days > 7) { retStatus.textContent = "Bodies are kept for at most 7 days."; return; }
      const shorter = ["metadata_days", "bodies_days", "inbound_days"].filter((k) => next[k] < r[k]);
      if (shorter.length) {
        const ok = await confirm({ title: "Shorten retention?", verb: "Shorten", consequences: [...shorter.map((k) => { const days = `${next[k]} ${next[k] === 1 ? "day" : "days"}`; return k === "metadata_days" ? `Emails in the Log older than ${days} are deleted at the next daily run (03:17 UTC), with their recipients, events and bodies, and cannot be recovered. An email still scheduled is kept.` : k === "inbound_days" ? `Inbound messages older than ${days} are deleted at the next daily run (03:17 UTC) and cannot be recovered.` : next[k] === 0 ? "Bodies are no longer stored, and the ones stored are deleted at the next daily run (03:17 UTC)." : `Bodies older than ${days} are deleted at the next daily run (03:17 UTC) and cannot be recovered.`; })], onConfirm: async () => { await patch("/api/settings", { retention: next }); } });
        if (ok) { Object.assign(r, next); retStatus.textContent = "Saved."; }
        return;
      }
      saveRet.disabled = true; retStatus.textContent = "Saving…";
      try { await patch("/api/settings", { retention: next }); Object.assign(r, next); retStatus.textContent = "Saved."; } catch (e) { retStatus.textContent = e.message; }
      saveRet.disabled = false;
    });
    return retention;
  };
  const alertsPanel = () => {
    // Alerts: thresholds, where notices go (email, a signed webhook), which kinds, quiet hours.
    const a = s.alerts;
    const br = numberWithUnit({ value: a.bounce_rate_pct, unit: "%", min: 1, max: 50 });
    const cr = numberWithUnit({ value: a.complaint_rate_pct, unit: "%", min: 0.1, max: 10 });
    cr.control.step = "0.1";
    const minR = numberWithUnit({ value: a.min_recipients_per_hour, unit: "recipients / h", min: 1 });
    const cool = numberWithUnit({ value: a.cooldown_hours, unit: "h", min: 1, max: 72 });
    const quota = numberWithUnit({ value: a.quota_pct, unit: "%", min: 50, max: 100 });
    const to = input({ value: a.send_to, placeholder: "owner@example.com" });
    const hook = input({ value: a.webhook_url, placeholder: "https://hooks.slack.com/services/…", mono: true });
    const kindBoxes = a.kinds.map((k) => ({ kind: k.kind, box: checkbox({ label: k.label, checked: k.on }) }));
    const quietOn = checkbox({ label: "Quiet hours", checked: !!a.quiet_hours, help: "Notices wait, then go out together as one digest." });
    const qStart = numberWithUnit({ value: a.quiet_hours?.start ?? 22, unit: "h", min: 0, max: 23, width: "64px" });
    const qEnd = numberWithUnit({ value: a.quiet_hours?.end ?? 7, unit: "h", min: 0, max: 23, width: "64px" });
    const qTz = input({ value: a.quiet_hours?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC", placeholder: "Europe/Paris", width: "200px" });
    const quietRow = html`<div class="row" style="gap: 8px; flex-wrap: wrap"><span class="meta">From</span>${qStart}<span class="meta">to</span>${qEnd}<span class="meta">in</span>${qTz}</div>`;
    const syncQuiet = () => { for (const c of [qStart.control, qEnd.control, qTz]) c.disabled = !quietOn.input.checked; };
    quietOn.input.addEventListener("change", syncQuiet); syncQuiet();

    const saveAl = html`<button type="button" class="btn btn-primary">Save</button>`;
    const testBtn = html`<button type="button" class="btn">Send a test alert</button>`;
    const rotateBtn = html`<button type="button" class="btn btn-ghost btn-sm${a.webhook_secret_set ? "" : " hidden"}">New signing secret</button>`;
    const alStatus = html`<span class="meta" role="status"></span>`;
    const revealSecret = (secret) => keyReveal({ title: "Alert webhook signing secret", label: "Signing secret", secret, warning: "Shown once. Check each alert's Ownsend-Signature header with it, as for app webhooks. Slack and Discord ignore the header." });
    const body = () => ({
      bounce_rate_pct: Number(br.control.value), complaint_rate_pct: Number(cr.control.value), min_recipients_per_hour: Number(minR.control.value),
      cooldown_hours: Number(cool.control.value), quota_pct: Number(quota.control.value), send_to: to.value.trim(), webhook_url: hook.value.trim(),
      kinds_off: kindBoxes.filter((k) => !k.box.input.checked).map((k) => k.kind),
      quiet_hours: quietOn.input.checked ? { start: Number(qStart.control.value), end: Number(qEnd.control.value), tz: qTz.value.trim() || "UTC" } : null,
    });
    const save = async (extra = {}) => {
      saveAl.disabled = true; alStatus.textContent = "Saving…";
      try {
        const { data } = await patch("/api/settings", { alerts: { ...body(), ...extra } });
        Object.assign(a, data.settings.alerts);
        rotateBtn.classList.toggle("hidden", !a.webhook_secret_set);
        alStatus.textContent = "Saved.";
        if (data.alert_webhook_secret) await revealSecret(data.alert_webhook_secret);
      } catch (e) { alStatus.textContent = e.message; }
      saveAl.disabled = false;
    };
    saveAl.addEventListener("click", () => save());
    rotateBtn.addEventListener("click", async () => {
      if (await confirm({ title: "Issue a new signing secret?", verb: "Issue new secret", consequences: ["The current secret stops working at once.", "Update whatever checks the Ownsend-Signature header."] })) await save({ rotate_webhook_secret: true });
    });
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true; alStatus.textContent = "Sending a test…";
      try {
        const { data } = await post("/api/settings/alerts/test", {});
        const w = data.webhook ? (data.webhook.ok ? "webhook: delivered" : `webhook: ${data.webhook.error}`) : "webhook: none set";
        const m = data.email.ok ? `email: sent to ${data.email.to}` : `email: ${data.email.error}`;
        alStatus.textContent = `Test sent. ${w}; ${m}. Save first to test new values.`;
      } catch (e) { alStatus.textContent = e.message; }
      testBtn.disabled = false;
    });
    const alertsTable = table({ dense: true, columns: [{ label: "Alert" }, { label: "Scope", narrowHide: true }, { label: "Opened" }, { label: "State" }, { label: "Acknowledged", narrowHide: true }, { label: "Resolved", narrowHide: true }], toolbar: { title: "Alert history" }, empty: { text: "No alert has opened yet." },
      renderRow: (al) => html`<tr><td>${al.link ? html`<a class="rowlink" href="${safeHref(al.link)}">${al.text}</a>` : al.text}</td><td class="narrow-hide">${al.scope}</td><td><span class="meta" title="${absUtc(al.opened_at)}">${relTime(al.opened_at)}</span></td><td>${chip("alert", al.state)}</td><td class="narrow-hide"><span class="meta">${al.acknowledged_at ? relTime(al.acknowledged_at) : "—"}</span></td><td class="narrow-hide"><span class="meta">${al.resolved_at ? relTime(al.resolved_at) : "—"}</span></td></tr>` });
    alertsTable.setLoading(3);
    get("/api/alerts").then(({ data: d }) => alertsTable.setRows(d.alerts)).catch((e) => alertsTable.setError(e));
    const alerts = panel({ title: "Alerts", id: "alerts", body: html`<div class="stack">
      <div class="fieldgrid five">${field({ label: "Bounce rate", control: br, block: true, help: "Over the last hour." }).el}${field({ label: "Complaint rate", control: cr, block: true, help: "Over 24 hours. Providers ask for under 0.3 %." }).el}${field({ label: "Minimum recipients", control: minR, block: true, help: "Below this the rates are not judged." }).el}${field({ label: "Daily budget", control: quota, block: true, help: "An app's share of its budget that alerts." }).el}${field({ label: "Cooldown", control: cool, block: true, help: "Before the same alert mails again." }).el}</div>
      <div class="fieldgrid">${field({ label: "Send alerts to", control: to, help: "By email, through Ownsend's own system app. Empty: the owner's address." }).el}<div style="grid-column: span 3">${field({ label: "Webhook", control: hook, help: "A signed JSON POST per alert. Slack and Discord incoming webhooks show it as it is. If sending itself is the problem, the email may not arrive: add a webhook too." }).el}</div></div>
      <div class="lab"><span class="l">Tell me about</span><div class="alert-kinds">${kindBoxes.map((k) => k.box)}</div><span class="help">An unticked kind still opens in the dashboard; nobody is told.</span></div>
      <div class="col" style="gap: 6px">${quietOn}${quietRow}</div>
      <div class="row">${saveAl}${testBtn}${rotateBtn}${alStatus}</div>${alertsTable.el}</div>` });
    return alerts;
  };
  const diagPanel = () => {
    // Diagnostics
    const dlBtn = html`<a class="btn" href="/app/api/diagnostics" download>${icon("download")}Download diagnostics JSON</a>`;
    const jobsT = table({ dense: true, columns: [{ label: "Job" }, { label: "Last run" }, { label: "Last ok" }, { label: "Last error" }, { label: "Lease", narrowHide: true }], toolbar: { title: "Jobs" }, empty: { text: "No job has run yet." },
      renderRow: (j) => html`<tr><td class="mono">${j.name}</td><td><span class="meta" title="${absUtc(j.last_run_at)}">${relTime(j.last_run_at)}</span></td><td><span class="meta" title="${absUtc(j.last_ok_at)}">${relTime(j.last_ok_at)}</span></td><td>${j.last_error ? html`<span class="row">${toneGlyph("warning")}<span class="mono" style="font-size: 12px">${j.last_error}</span></span>` : html`<span class="meta">—</span>`}</td><td class="narrow-hide"><span class="meta">${j.lease ? `held until ${absUtc(j.lease).slice(11)}` : "—"}</span></td></tr>` });
    jobsT.setLoading(3);
    const queue = html`<div class="three-col"></div>`;
    get("/api/jobs").then(({ data: d }) => {
      jobsT.setRows(d.jobs);
      const showDl = html`<button type="button" class="btn btn-sm">Show list</button>`;
      showDl.addEventListener("click", async () => {
        showDl.disabled = true;
        let dd;
        try { dd = (await get("/api/dead-letters")).data; } catch (e) { showDl.disabled = false; errorDialog(e, "The dead letters could not be loaded"); return; }
        showDl.disabled = false;
        const close = html`<button type="button" class="btn">Close</button>`;
        const list = html`<div class="stack-sm"></div>`;
        for (const x of dd.dead_letters) list.append(html`<div class="col" style="gap: 2px; padding: 8px 0; border-top: 1px solid var(--c-border)"><span class="row"><span class="mono" style="font-size: 12px">${x.id}</span><span class="tag">${x.queue}</span><span class="meta">${relTime(x.at)}</span></span><span class="outcome-reason">${x.error}</span><pre class="code" style="font-size: 11px">${x.body_excerpt}</pre></div>`);
        const dlg = openDialog({ title: "Failed background tasks", width: "wide", body: [html`<span class="meta">Work Ownsend queued for itself (events to apply, jobs to run) that could not be done: retried until it gave up, or unreadable. Webhook deliveries are on each app’s Webhook tab.</span>`, list], footer: [close] });
        close.addEventListener("click", () => dlg.close());
      });
      mount(queue, [
        panel({ title: "Failed background tasks", body: html`<div class="col" style="gap: 6px; align-items: flex-start"><span style="font: var(--text-display)">${num(d.queue.dead_letters)}</span><span class="meta">could not be done; webhook deliveries are on each app’s Webhook tab</span>${d.queue.dead_letters ? showDl : ""}</div>` }),
        panel({ title: "Orphan events", body: html`<div class="col" style="gap: 6px"><span style="font: var(--text-display)">${num(d.queue.orphan_events)}</span><span class="meta">events whose message Ownsend does not know</span></div>` }),
        panel({ title: "Outbox backlog", body: html`<div class="col" style="gap: 6px"><span style="font: var(--text-display)">${num(d.queue.outbox_backlog)}</span><span class="meta">webhook deliveries waiting to be posted</span></div>` }),
      ]);
    }).catch((e) => { jobsT.setError(e); mount(queue, panelError(e)); });
    const diag = panel({ title: "Diagnostics", id: "diagnostics", right: [dlBtn], body: html`<div class="stack">${jobsT.el}${queue}</div>` });
    return diag;
  };
  const aboutPanel = () => {
    // About (live from whoami), the update check and how this Ownsend updates.
    const installer = !!s.uninstall?.installer;
    const body = html`<div class="stack-sm"></div>`;
    const about = panel({ title: "About", id: "about", body });
    let u = s.about.update;
    const paint = () => {
      const latest = !u.check ? html`<span class="meta">Check off</span>`
        : u.latest ? html`<span><span class="mono">v${u.latest.version}</span> <span class="meta">· checked ${relTime(u.latest.checked_at)}</span></span>`
        : html`<span class="meta">Not checked yet (once a day)</span>`;
      const rows = [
        { label: "Installed version", value: html`<span class="mono">v${ctx.whoami?.version ?? s.about.version}</span>` },
        { label: "Latest release", value: latest },
        { label: "Releases", value: html`<a href="${safeHref(s.about.releases_url)}" data-ext target="_blank" rel="noreferrer">${String(s.about.releases_url ?? "").replace(/^https?:\/\//, "")}</a>` },
        { label: "API reference", value: html`<a href="${safeHref(s.about.contract_url)}" data-ext target="_blank" rel="noreferrer">${String(s.about.contract_url ?? "").replace(/^https?:\/\//, "")}</a>` },
      ];
      const avail = u.available ? html`<div class="callout t-progress"><b>Ownsend ${u.latest.version} is available.</b> <a href="${safeHref(u.latest.changelog_url)}" data-ext target="_blank" rel="noreferrer">What changed</a></div>` : "";
      const how = installer
        // One root: html() keeps only the first element, which hid the button below until .
        ? html`<div class="stack-sm"><p class="help">The installer made this Ownsend, and updates it the same way: sign in with Cloudflare once, check the account, then Update now. It uploads the latest release and applies its database changes; data, passkeys, secrets and Ownsend's token are kept.</p><div class="row"><a class="btn ${u.available ? "btn-primary" : ""}" href="${safeHref(s.about.update_url)}" target="_blank" rel="noopener noreferrer">Update Ownsend</a></div></div>`
        : html`<p class="help">Made with the deploy button, Ownsend updates when its GitHub copy changes: pull the release tag from the Ownsend template (github.com/ownsend-dev/ownsend) into your copy and push, and Workers Builds deploys it. From a clone, pull the tag and run <span class="mono">npm run deploy</span>.</p>`;
      const sw = toggle({ label: "Check for new releases", checked: u.check,
        help: "Once a day Ownsend fetches ownsend.dev/version.json, a public file holding the latest version number. Nothing about this Ownsend is sent. Off: Ownsend stops asking within a minute.",
        onChange: (next) => { save(next); return false; } });
      const status = html`<span class="meta" aria-live="polite"></span>`;
      const now = html`<button type="button" class="btn btn-sm">Check now</button>`;
      now.addEventListener("click", async () => {
        now.disabled = true; status.textContent = "Checking…";
        try { const { data } = await post("/api/settings/updates/check"); u = data.update; paint(); refreshBanners(); if (!data.ok) q(body, "[aria-live]").textContent = "No answer from ownsend.dev; the last known release is shown."; }
        catch (e) { status.textContent = e.message; now.disabled = false; }
      });
      mount(body, html`<div class="stack-sm">${dl(rows)}${avail}${how}${sw}${u.check ? html`<div class="row">${now}${status}</div>` : status}</div>`);
    };
    const save = async (next) => {
      try { const { data } = await patch("/api/settings", { updates: { check: next } }); u = data.settings.about.update; paint(); refreshBanners(); }
      catch (e) { q(body, "[aria-live]").textContent = e.message; }
    };
    paint();
    return about;
  };
  const uninstallPanel = () => {
    // Uninstall: one button does what Ownsend can do itself, in the order the installer requires:
    // archive the apps (their grants go), remove the domains (Ownsend deletes what it created at Cloudflare), then
    // hand over to the installer's uninstall page, which deletes the Worker and its storage after a fresh sign-in.
    const u = s.uninstall;
    const mono = (x) => html`<span class="mono">${x}</span>`;
    const href = u.installer
      ? `${u.uninstall_url}${u.account_id ? `?account=${encodeURIComponent(u.account_id)}` : ""}`
      : `${u.uninstall_url}?${new URLSearchParams({ ...(u.account_id ? { account: u.account_id } : {}), ...(u.worker_known ? { worker: u.worker_name } : {}) })}`;
    const go = html`<button type="button" class="btn btn-danger">Uninstall Ownsend…</button>`;
    go.addEventListener("click", () => runUninstall());

    async function runUninstall() {
      let apps = [], domains = [], loaded = false;
      const loading = Promise.all([get("/api/apps"), get("/api/domains")]).then(([{ data: a }, { data: d }]) => {
        apps = a.apps.filter((x) => !x.is_system && !x.archived_at);
        domains = d.domains.filter((x) => !x.removed_at);
        loaded = true;
        const names = (xs) => { const el = html`<span></span>`; xs.forEach((x, i) => el.append(i ? ", " : "", mono(x.name))); return el; };
        return [
          apps.length
            ? html`<span><b>Archive ${plural(apps.length, "app")}</b>: ${names(apps)}. Their API keys stop working at once and their sends are refused.</span>`
            : html`<span class="meta">No app to archive.</span>`,
          domains.length
            ? html`<span><b>Remove ${plural(domains.length, "domain")}</b>: ${names(domains)}. Ownsend deletes the DNS records, sending domains, event subscriptions and Email Routing setup it created; what existed before stays. Mail to a domain that receives through Ownsend bounces from then on. A removed domain comes back only by adding it again.</span>`
            : html`<span class="meta">No domain to remove.</span>`,
          html`<span><b>Then Ownsend’s uninstall page opens</b>: sign in with Cloudflare once, check the list, and confirm. It deletes the Worker ${mono(u.worker_name)}, its database, KV, bucket and queues${u.installer ? " and Ownsend’s token" : ""}; until then the dashboard still works.</span>`,
          "If a step fails, it stops there and says why; what is done stays done, and trying again carries on from there.",
        ];
      });
      const done = { apps: 0, domains: 0 }, finished = new Set(); // "Try again" in the dialog skips what is done
      const ok = await confirm({
        title: "Uninstall Ownsend?", verb: "Archive, remove and continue", busyLabel: "Archiving apps and removing domains…",
        loading, phrase: u.worker_name,
        onConfirm: async () => {
          // Without the list there is nothing to show or do: never go on to the uninstall page blind.
          if (!loaded) throw new Error("Ownsend could not read its apps and domains, so nothing was done. Close this and open Uninstall again.");
          const sofar = () => [done.apps && `archived ${plural(done.apps, "app")}`, done.domains && `removed ${plural(done.domains, "domain")}`].filter(Boolean).join(" and ");
          const stop = (what, e) => { throw new Error(`${sofar() ? `${sofar()[0].toUpperCase()}${sofar().slice(1)}, then ` : ""}${what}: ${e instanceof Error ? e.message : String(e)} Fix that, then try again.`); };
          for (const a of apps) { if (finished.has(a.id)) continue; try { await post(`/api/apps/${a.id}/archive`); } catch (e) { if (e?.name !== "app_archived") stop(`archiving ${a.name} failed`, e); } done.apps++; finished.add(a.id); } // already archived (another tab, a lost reply) counts as done
          for (const d of domains) {
            if (finished.has(d.id)) continue;
            let res;
            try { res = (await del(`/api/domains/${d.id}`)).data; } catch (e) { stop(`removing ${d.name} failed`, e); }
            if (res && res.removed === false) stop(`${d.name} was not fully removed`, new Error(`${(res.errors || []).join("; ")}.`));
            done.domains++; finished.add(d.id);
          }
        },
      });
      if (ok) location.assign(href); // the dashboard is going away: the uninstall page takes this tab
      else if (done.apps || done.domains) location.reload(); // some steps ran: show where things stand
    }

    const queues = html`<span></span>`;
    u.queues.forEach((qn, i) => queues.append(i ? ", " : "", mono(qn)));
    const byHand = u.installer ? "" : html`<details><summary class="text-2">Or entirely by hand</summary><ol class="inter-steps">
        <li>Archive every app, then remove every domain in Ownsend: ${u.domains_left ? html`<a href="/app/domains">${plural(u.domains_left, "domain")} left</a>` : html`<span class="meta">none left</span>`}. Each removal plan lists what goes and what stays; suppressions belong to the account and stay.</li>
        <li>If you signed in through Cloudflare Access: in Zero Trust, delete the Access application for ${mono(u.host ?? location.host)}.</li>
        <li>Revoke the API tokens: the one Ownsend used${u.token_fingerprint ? html`<span> (fingerprint ${mono(u.token_fingerprint)})</span>` : ""}, and, made with the deploy button, ${mono(`${u.worker_name} build token`)}, which Workers Builds made for deploys. Cloudflare profile › API Tokens.</li>
        <li>Delete the Worker ${mono(u.worker_name)}, the D1 database ${mono(u.d1)}, the KV namespace ${mono(u.kv)}, the R2 bucket ${mono(u.r2)} and the queues ${queues}.</li>
        <li>Made with the deploy button: on GitHub, delete your copy of the Ownsend template that it created (usually ${mono(`github.com/<you>/${u.worker_name}`)}): Settings › Danger Zone › Delete this repository. It holds no secrets, but nothing deploys it any more.</li>
      </ol>
      <span class="help">The names are the template's; if you renamed resources in the deploy form, use your names. Verified destination addresses stay and are harmless.</span></details>`;
    const after = u.installer ? "" : html`<p class="help">Afterwards, by hand: the API tokens${u.token_fingerprint ? html`<span> (Ownsend's has fingerprint ${mono(u.token_fingerprint)})</span>` : ""} in Cloudflare profile › API Tokens. Made with the deploy button, also ${mono(`${u.worker_name} build token`)} and your GitHub copy of the Ownsend template.</p>`;
    const uninstall = panel({ title: "Uninstall", id: "uninstall", body: html`<div class="stack-sm">
      <p class="text-2">Uninstall archives the apps and removes the domains here, so Ownsend deletes exactly what it created at Cloudflare, then opens Ownsend’s uninstall page to delete the Worker and its storage after one sign-in with Cloudflare. It asks before doing anything. Ownsend’s own token cannot delete its Worker or database, by design.</p>
      ${after}
      <div class="row">${go}</div>
      ${byHand}
    </div>` });
    return uninstall;
  };
  const agentsPanel = () => {
    // Owner connections: what lets an agent operate Ownsend through POST /mcp/owner.
    const newTok = html`<button type="button" class="btn">New token</button>`;
    const otT = table({ dense: true, columns: [{ label: "Name" }, { label: "Kind", narrowHide: true }, { label: "Scope" }, { label: "Created", narrowHide: true }, { label: "Last used" }, { label: "" }],
      empty: { text: "No owner connection yet. An agent connects through OAuth (it asks, you approve here) or with a token you create." },
      renderRow: (t) => {
        const revoke = html`<button type="button" class="btn btn-sm" ${t.state === "revoked" ? "disabled" : ""}>Revoke</button>`;
        revoke.addEventListener("click", async () => {
          const ok = await confirm({ title: `Revoke “${t.name}”?`, verb: "Revoke", danger: true, consequences: [html`<span>The agent using it loses access now. ${t.kind === "oauth" ? "It can connect again only by asking you on the consent page." : "The token cannot be restored; create a new one instead."}</span>`],
            onConfirm: async () => { await post(`/api/settings/owner-tokens/${encodeURIComponent(t.id)}/revoke`); } });
          if (ok) loadTokens();
        });
        return html`<tr style="${t.state === "revoked" ? "opacity: .6" : ""}"><td>${t.name}${t.prefix ? html` <span class="mono meta">${t.prefix}…</span>` : ""}${t.state === "revoked" ? html` <span class="chip t-muted"><span>Revoked</span></span>` : ""}</td><td class="narrow-hide">${t.kind === "oauth" ? "OAuth" : "Token"}</td><td>${t.scope === "operate" ? "Read and operate" : "Read-only"}</td><td class="narrow-hide"><span class="meta" title="${absUtc(t.created_at)}">${relTime(t.created_at)}</span></td><td><span class="meta" title="${t.last_used_at ? absUtc(t.last_used_at) : ""}">${t.last_used_at ? relTime(t.last_used_at) : "Never"}</span></td><td style="text-align: right">${revoke}</td></tr>`;
      } });
    const loadTokens = () => { otT.setLoading(2); get("/api/settings/owner-tokens").then(({ data: d }) => otT.setRows(d.tokens)).catch((e) => otT.setError(e)); };
    loadTokens();
    newTok.addEventListener("click", async () => {
      let scope = "read";
      const nf = field({ label: "Name", control: input({ placeholder: "Claude Code on my laptop" }), help: "Who or what holds it." });
      const sf = field({ label: "Scope", block: true, control: select({ options: [{ value: "read", label: "Read-only: the dashboard as an agent sees it" }, { value: "operate", label: "Read and operate: also what the dashboard’s forms do, from pausing an app to adding a domain" }], value: scope, onChange: (v) => { scope = v; }, ariaLabel: "Scope" }) });
      let result = null;
      const { done } = formDialog({ title: "New owner token", submitLabel: "Create", fields: [nf.el, sf.el], hint: "Shown once. Agents send it as Authorization: Bearer to POST /mcp/owner.", onSubmit: async () => {
        const name = nf.control.value.trim(); if (!name) { nf.setError("Give it a name."); throw new Error("Give the token a name."); }
        result = (await post("/api/settings/owner-tokens", { name, scope })).data;
      } });
      if (await done && result) {
        await keyReveal({ title: `Owner token “${result.token.name}”`, label: "Owner token", secret: result.secret, warning: "This token is shown once. Ownsend stores only its hash; it cannot be shown again.", mcp: { origin: location.origin } });
        loadTokens();
      }
    });
    // Connect a client: OAuth first (no secret to handle), the token form under it. One block per client, switchable.
    const origin = location.origin;
    const CLIENTS = [
      ["claude", "Claude Code", `claude mcp add --transport http ownsend-owner ${origin}/mcp/owner`, "Then /mcp in Claude Code, pick ownsend-owner, Authenticate: the consent page opens here.",
        `claude mcp add --transport http ownsend-owner ${origin}/mcp/owner \\\n  --header "Authorization: Bearer <owner token>"`],
      ["codex", "Codex", `codex mcp add ownsend-owner --url ${origin}/mcp/owner\ncodex mcp login ownsend-owner`, "The login opens the consent page here.",
        `# ~/.codex/config.toml\n[mcp_servers.ownsend-owner]\nurl = "${origin}/mcp/owner"\nbearer_token_env_var = "OWNSEND_OWNER_TOKEN"\n\n# then: export OWNSEND_OWNER_TOKEN=<owner token>`],
      ["gemini", "Gemini CLI", `// ~/.gemini/settings.json\n{ "mcpServers": { "ownsend-owner": { "httpUrl": "${origin}/mcp/owner", "oauth": { "enabled": true } } } }`, "Then /mcp auth ownsend-owner in Gemini CLI.",
        `// ~/.gemini/settings.json\n{ "mcpServers": { "ownsend-owner": { "httpUrl": "${origin}/mcp/owner",\n  "headers": { "Authorization": "Bearer ${"${OWNSEND_OWNER_TOKEN}"}" } } } }`],
      ["other", "Any MCP client", `${origin}/mcp/owner`, "Streamable HTTP, stateless. A client that supports OAuth discovers everything from the 401; register as a public client with PKCE S256.",
        `POST ${origin}/mcp/owner\nAuthorization: Bearer <owner token>\nContent-Type: application/json`],
    ];
    let client = "claude";
    const picker = html`<div class="tabs" role="tablist" aria-label="Client" style="margin-bottom: 8px"></div>`;
    const snippets = html`<div class="stack-sm"></div>`;
    const show = () => {
      const [, , oauthCmd, oauthNote, tokenCmd] = CLIENTS.find((c) => c[0] === client);
      for (const b of picker.children) b.setAttribute("aria-selected", String(b.dataset.key === client));
      mount(snippets, [
        html`<span class="l">With OAuth (recommended)</span>`, codeBlock(oauthCmd), html`<span class="help">${oauthNote} You choose read-only or read-and-operate on the consent page.</span>`,
        html`<span class="l" style="margin-top: 6px">With a token</span>`, codeBlock(tokenCmd), html`<span class="help">Create the token with “New token” above; it is shown once.</span>`,
      ]);
    };
    for (const [key, label] of CLIENTS) { const b = html`<button type="button" role="tab" data-key="${key}">${label}</button>`; b.addEventListener("click", () => { client = key; show(); }); picker.append(b); }
    show();
    const agents = panel({ title: "Agents (MCP)", id: "agents", right: [newTok], body: html`<div class="stack"><p class="text-2">An agent operates Ownsend through <span class="mono">POST ${origin}/mcp/owner</span>: the dashboard as tools (overview, log, messages, apps, domains, suppressions, alerts) and, with the operate scope, what its forms do (pause/resume, suppressions, replays, alerts and their settings, domains and their onboarding, rules, apps, keys, webhooks, archive, templates). It never gets the Cloudflare token, an app key or the dashboard itself; every operate action is audited to you.</p><p class="help">This server does not send mail. An agent that should send uses an app's key on the app server, <span class="mono">POST ${origin}/mcp</span>, scoped to that app: see the Keys tab of the app.</p>${otT.el}<div class="stack-sm"><span class="l" style="font-weight: 600">Connect a client</span>${picker}${snippets}</div></div>` });
    return agents;
  };
  const activityPanel = () => {
    // Activity: the audit log, read-only. Sign-ins, agents and every change, newest first.
    const GROUPS = [{ value: "", label: "All" }, { value: "signin", label: "Sign-ins" }, { value: "agents", label: "Agents" }, { value: "apps", label: "Apps and keys" }, { value: "domains", label: "Domains" }, { value: "settings", label: "Settings" }];
    let group = "", cursor = null, loaded = 0, gen = 0; // gen: a reply for an older filter is dropped
    const t = table({ dense: true, columns: [{ label: "When", width: "120px" }, { label: "What" }, { label: "Who", narrowHide: true }, { label: "IP", narrowHide: true }], caption: "Activity",
      empty: { text: "Nothing recorded yet." }, emptyFiltered: { onClear: () => seg.querySelector("button")?.click() }, // "All", through the control's own change
      renderRow: (e) => {
        const facts = summary(e.detail);
        const tr = html`<tr><td><span class="meta" title="${absUtc(e.at)}">${relTime(e.at)}</span></td><td class="audit-what"><div class="col" style="gap: 2px; min-width: 0"><span>${e.label}${subject(e.detail) || e.target_name ? html`<b>${" " + (subject(e.detail) || e.target_name)}</b>` : ""}</span>${facts ? html`<span class="meta">${facts}</span>` : ""}<span class="meta narrow-only">${e.actor_name}${e.ip ? ` · ${e.ip}` : ""}</span>${hasDetail(e) ? html`<details class="audit-detail"><summary class="meta">Details</summary><pre class="mono">${JSON.stringify({ action: e.action, target: e.target ?? undefined, actor: e.actor, detail: e.detail ?? undefined }, null, 2)}</pre></details>` : ""}</div></td><td class="narrow-hide">${e.actor_name}</td><td class="narrow-hide"><span class="meta mono">${e.ip ?? "—"}</span></td></tr>`;
        return tr;
      } });
    const seg = segmented({ ariaLabel: "Show", radio: false, value: group, options: GROUPS, onChange: (v) => { group = v; load(); } });
    const qs = () => { const p = new URLSearchParams({ limit: "50" }); if (group) p.set("group", group); if (cursor) p.set("cursor", cursor); return p.toString(); };
    const foot = () => t.setFooter({ loaded, more: !!cursor, label: cursor ? `${loaded} shown` : `${loaded} total`, onMore: more });
    async function load() {
      const my = ++gen;
      cursor = null; loaded = 0; t.setLoading(5);
      try {
        const { data: d } = await get(`/api/audit?${qs()}`);
        if (my !== gen) return;
        loaded = d.entries.length; cursor = d.next_cursor; t.setRows(d.entries, { filtered: !!group }); if (loaded) foot();
      } catch (e) { if (my === gen) t.setError(e, load); }
    }
    async function more() {
      const my = gen;
      t.setFooter({ loaded, loadingMore: true });
      try {
        const { data: d } = await get(`/api/audit?${qs()}`);
        if (my !== gen) return;
        loaded += d.entries.length; cursor = d.next_cursor; t.appendRows(d.entries); foot();
      } catch (e) { if (my === gen) { foot(); errorDialog(e); } }
    }
    load();
    return panel({ title: "Activity", id: "activity", body: html`<div class="stack"><p class="help">What happened on this Ownsend, newest first: sign-ins, agents and what they did, and every change to apps, keys, domains and settings. Kept for a year.</p><div class="audit-groups">${seg}</div>${t.el}</div>` });
  };
  const TABS = [["account", "Account"], ["data", "Data"], ["agents", "Agents"], ["activity", "Activity"], ["system", "System"]];
  // A link to a panel (/app/settings#about, as banners write it) opens the tab that holds it.
  const HASH_TAB = { owner: "account", passkeys: "account", token: "account", "kill-switch": "account", retention: "data", alerts: "data", agents: "agents", activity: "activity", diagnostics: "system", about: "system", uninstall: "system" };
  const tab = TABS.some((t) => t[0] === ctx.params.tab) ? ctx.params.tab : HASH_TAB[location.hash.slice(1)] ?? "account";
  const sections = { account: [ownerPanel, passkeysPanel, tokenPanel, killPanel], data: [retentionPanel, alertsPanel], agents: [agentsPanel], activity: [activityPanel], system: [diagPanel, aboutPanel, uninstallPanel] };
  const content = html`<div class="stack"></div>`;
  page.append(tabs(TABS.map(([k, l]) => ({ key: k, label: l, href: `/app/settings${k === "account" ? "" : "/" + k}` })), tab, "Settings sections", content), content);
  // Only the shown tab is built, so the other tabs' requests (alerts, jobs, tokens) are not made.
  content.append(...sections[tab].map((build) => build()));
  if (location.hash) setTimeout(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "start" }), 0);
  return page;
}

/** What an audit entry is about, by name: the app, domain or passkey the detail names. */
const SUBJECT_KEYS = ["name", "app", "domain", "address", "client"];
function subject(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return "";
  for (const k of SUBJECT_KEYS) if (typeof d[k] === "string" && d[k] && d[k].length <= 80) return d[k];
  return "";
}
const hasDetail = (e) => !!e.target || (e.detail && typeof e.detail === "object" && Object.keys(e.detail).length > 0);

/** The other facts of an audit detail worth a line: short scalar values, at most four. */
function summary(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return "";
  const parts = [];
  const shown = subject(d);
  for (const [k, v] of Object.entries(d)) {
    if (SUBJECT_KEYS.includes(k) && v === shown) continue;
    if (v === null || v === undefined || typeof v === "object") continue;
    const s = String(v);
    if (s.length > 60) continue;
    parts.push(`${readable(k)}: ${s}`);
    if (parts.length === 4) break;
  }
  return parts.join(" · ");
}

function tokenBody(t) {
  if (!t.connected) return html`<div class="stack-sm"><span class="meta">No Cloudflare API token is connected.</span><a href="/app/setup">Connect one in the setup wizard</a></div>`;
  const perms = html`<div class="col" style="gap: 0"></div>`;
  if (!t.permissions) perms.append(html`<span class="meta">Not tested on this token yet. Re-test runs the permission checks.</span>`);
  for (const p of t.permissions ?? []) {
    // pending: refused on a token connected within the hour. Cloudflare may not have accepted it there yet; Ownsend asks again by itself.
    const quiet = p.ok || p.pending;
    const why = p.ok ? "passed" : p.pending ? "not confirmed yet on this new token; Ownsend asks again within 15 minutes" : `failed: ${p.effect ?? (p.required ? "required; adding domains and sending will fail" : "some features are unavailable")}`;
    perms.append(html`<div class="perm"><span title="${p.detail ?? ""}">${p.name}${p.required ? "" : html`<span class="meta"> · optional</span>`}</span><span class="row">${toneGlyph(p.ok ? "good" : p.pending ? "waiting" : "warning")}<span class="${quiet ? "meta" : ""}" style="${quiet ? "" : "color: var(--tone-warning-fg); font-size: 12px"}" title="${p.detail ?? ""}">${why}</span></span></div>`);
  }
  return html`<div class="stack">${dl([{ label: "Fingerprint", id: t.fingerprint, keep: 10 }, { label: "Account", value: html`<span class="mono" style="font-size: 12px">${t.account_id ?? "—"}</span>` }, { label: "Last tested", value: t.last_tested_at ? html`<span title="${absUtc(t.last_tested_at)}">${relTime(t.last_tested_at)}</span>` : html`<span class="meta">never</span>` }])}<div class="col" style="gap: 4px"><span class="lbl">Permissions</span>${perms}</div></div>`;
}
