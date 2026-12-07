// Settings (04 §10): Owner · Cloudflare token · Kill switch · Retention · Alerts · Diagnostics · About.
// Live: About (GET /api/whoami version), Owner identity (whoami), recovery steps (GET /api/recovery).
// Fixture: GET|PATCH /api/settings, token test, alerts, jobs, dead letters.
import { html, q, mount } from "../ui/html.js";
import { icon, toneGlyph } from "../ui/icons.js";
import { get, post, patch } from "../api.js";
import { chip } from "../ui/chip.js";
import { panel, dl, codeBlock, copyId } from "../ui/bits.js";
import { table, panelError, skeleton } from "../ui/table.js";
import { relTime, absUtc, bytes, num, readable, safeHref } from "../ui/format.js";
import { field, numberWithUnit, input, toggle } from "../ui/forms.js";
import { confirm, formDialog, errorBox, openDialog, errorDialog } from "../ui/dialog.js";
import { refreshBanners } from "../app.js";

export const title = () => "Settings";

export async function render(ctx) {
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Settings</h1><span class="meta">Account-wide controls. App-level policy lives on each app.</span></div></div></div>`;
  const { data } = await get("/api/settings");
  const s = data.settings;
  let recovery = null;
  try { recovery = (await get("/api/recovery")).data; } catch { /* shown as unavailable */ }

  // Owner
  const rec = html`<details><summary style="color: var(--c-accent); cursor: pointer">Recovery procedure</summary><div class="stack" style="padding-top: 12px"></div></details>`;
  const recBody = q(rec, "div");
  if (recovery) { recBody.append(html`<p class="text-2">${recovery.message}</p>`); const ol = html`<ol class="inter-steps"></ol>`; for (const st of recovery.steps) ol.append(html`<li>${/^wrangler/.test(st) ? codeBlock(st) : st}</li>`); recBody.append(ol); }
  else recBody.append(html`<span class="meta">The recovery steps could not be loaded; they are in the README under “Lost owner identity”.</span>`);
  const owner = panel({ title: "Owner", id: "owner", body: html`<div class="stack">${dl([{ label: "Identity", value: ctx.whoami?.email ?? s.owner.email }, { label: "Subject", id: ctx.whoami?.sub ?? s.owner.sub, keep: 8 }, { label: "Team", value: html`<span class="mono" style="font-size: 12px">${s.owner.team}</span>` }, { label: "Set at", value: html`<span title="${absUtc(s.owner.set_at)}">${absUtc(s.owner.set_at, { seconds: false })}</span>` }])}${rec}</div>` });

  // Token
  const retest = html`<button type="button" class="btn">Re-test</button>`;
  const rotate = html`<button type="button" class="btn">Rotate token</button>`;
  const token = panel({ title: "Cloudflare token", id: "token", right: [retest, rotate], body: tokenBody(s.token) });
  retest.addEventListener("click", async () => { retest.disabled = true; retest.setAttribute("aria-busy", "true"); retest.textContent = "Testing…"; try { const { data: r } = await post("/api/settings/token/test"); token.setBody(tokenBody(r.token)); } catch (e) { token.setBody([errorBox(e), tokenBody(s.token)]); } retest.disabled = false; retest.removeAttribute("aria-busy"); retest.textContent = "Re-test"; });
  rotate.addEventListener("click", async () => {
    const tf = field({ label: "New token", control: input({ type: "password", mono: true, autocomplete: "off" }), help: "Pasted once and tested; Courier stores it encrypted and shows only its fingerprint." });
    const { done } = formDialog({ title: "Rotate the Cloudflare token", submitLabel: "Test and save", fields: [tf.el], onSubmit: async () => { if (tf.control.value.trim().length < 20) { tf.setError("Paste the whole token; it is longer than this."); throw new Error("Fix the token."); } await patch("/api/settings", { token: { value: tf.control.value.trim() } }); } });
    if (await done) ctx.refresh();
  });

  // Kill switch
  const ks = toggle({ label: "Kill switch", checked: s.kill_switch.on, help: "On: new sends from every app except courier are refused with 503 sending_disabled. Alerts still go out; queues, inbound and the dashboard keep working.", onChange: (next) => { toggleKill(next); return false; } });
  const ksMeta = html`<span class="meta">${s.kill_switch.on ? `On since ${absUtc(s.kill_switch.set_at, { seconds: false })}${s.kill_switch.reason ? ` · ${s.kill_switch.reason}` : ""}` : "Off"}</span>`;
  const kill = panel({ title: "Kill switch", id: "kill-switch", body: html`<div class="stack-sm">${ks}${ksMeta}</div>` });
  async function toggleKill(next) {
    const ok = await confirm({ title: next ? "Turn the kill switch on?" : "Turn the kill switch off?", verb: next ? "Turn on" : "Turn off", danger: next,
      consequences: next ? [html`<span>New sends from every app except <span class="mono">courier</span> are refused with <span class="mono">503 sending_disabled</span> from now; alerts still go out; queued webhook deliveries and inbound routing continue.</span>`, "A banner stays on every page until it is turned off.", "The reason is recorded and shown in the banner."] : ["Apps send again from the next request. Paused apps stay paused.", "Nothing refused while the switch was on is retried."],
      reason: next ? { label: "Reason", required: true, help: "Shown in the banner." } : undefined,
      onConfirm: async ({ reason }) => { await patch("/api/settings", { kill_switch: { on: next, reason: reason ?? null } }); } });
    if (ok) { ks.setChecked(next); ksMeta.textContent = next ? `On since ${absUtc(new Date().toISOString(), { seconds: false })}` : "Off"; refreshBanners(); }
  }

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
    <div class="fieldgrid">${field({ label: "Metadata", control: meta, block: true, help: "Log rows, recipients, evidence." }).el}${field({ label: "Bodies", control: bodies, block: true, help: "At most 7." }).el}${field({ label: "Inbound store", control: inbound, block: true, help: "Raw and parsed inbound messages." }).el}${field({ label: "Global inbound size cap", control: cap, block: true, help: "Larger messages are rejected at the edge." }).el}</div>
    <span class="meta">Database size ${gb.toFixed(1)} GB · alert at 7 · bodies stop at 8 · sends stop at 9 GB · limit 10 GB</span>
    <div class="row">${saveRet}${retStatus}</div></div>` });
  saveRet.addEventListener("click", async () => {
    const next = { metadata_days: Number(meta.control.value), bodies_days: Number(bodies.control.value), inbound_days: Number(inbound.control.value), inbound_size_cap_mb: Number(cap.control.value) };
    if (next.bodies_days > 7) { retStatus.textContent = "Bodies are kept for at most 7 days."; return; }
    const shorter = ["metadata_days", "bodies_days", "inbound_days"].filter((k) => next[k] < r[k]);
    if (shorter.length) {
      const ok = await confirm({ title: "Shorten retention?", verb: "Shorten", consequences: [...shorter.map((k) => html`<span>${readable(k.replace("_days", ""))} older than ${next[k]} ${next[k] === 1 ? "day" : "days"} is deleted at the next retention run (within the hour).</span>`), "Deleted rows and bodies cannot be recovered."], onConfirm: async () => { await patch("/api/settings", { retention: next }); } });
      if (ok) { Object.assign(r, next); retStatus.textContent = "Saved."; }
      return;
    }
    saveRet.disabled = true; retStatus.textContent = "Saving…";
    try { await patch("/api/settings", { retention: next }); Object.assign(r, next); retStatus.textContent = "Saved."; } catch (e) { retStatus.textContent = e.message; }
    saveRet.disabled = false;
  });

  // Alerts
  const a = s.alerts;
  const br = numberWithUnit({ value: a.bounce_rate_pct, unit: "%", min: 1, max: 50 });
  const minR = numberWithUnit({ value: a.min_recipients_per_hour, unit: "recipients / h", min: 1 });
  const cool = numberWithUnit({ value: a.cooldown_hours, unit: "h", min: 1, max: 72 });
  const quota = numberWithUnit({ value: a.quota_pct, unit: "%", min: 50, max: 100 });
  const to = input({ value: a.send_to, placeholder: "owner@example.com" });
  const saveAl = html`<button type="button" class="btn btn-primary">Save</button>`;
  const alStatus = html`<span class="meta" role="status"></span>`;
  saveAl.addEventListener("click", async () => {
    saveAl.disabled = true; alStatus.textContent = "Saving…";
    try { await patch("/api/settings", { alerts: { bounce_rate_pct: Number(br.control.value), min_recipients_per_hour: Number(minR.control.value), cooldown_hours: Number(cool.control.value), quota_pct: Number(quota.control.value), send_to: to.value.trim() } }); alStatus.textContent = "Saved."; } catch (e) { alStatus.textContent = e.message; }
    saveAl.disabled = false;
  });
  const alertsTable = table({ dense: true, columns: [{ label: "Alert" }, { label: "Scope", narrowHide: true }, { label: "Opened" }, { label: "State" }, { label: "Acknowledged", narrowHide: true }, { label: "Resolved", narrowHide: true }], toolbar: { title: "Alert history" }, empty: { text: "No alert has opened yet." },
    renderRow: (al) => html`<tr><td>${al.link ? html`<a class="rowlink" href="${safeHref(al.link)}">${al.text}</a>` : al.text}</td><td class="narrow-hide">${al.scope}</td><td><span class="meta" title="${absUtc(al.opened_at)}">${relTime(al.opened_at)}</span></td><td>${chip("alert", al.state)}</td><td class="narrow-hide"><span class="meta">${al.acknowledged_at ? relTime(al.acknowledged_at) : "—"}</span></td><td class="narrow-hide"><span class="meta">${al.resolved_at ? relTime(al.resolved_at) : "—"}</span></td></tr>` });
  alertsTable.setLoading(3);
  get("/api/alerts").then(({ data: d }) => alertsTable.setRows(d.alerts)).catch((e) => alertsTable.setError(e));
  const alerts = panel({ title: "Alerts", id: "alerts", body: html`<div class="stack"><div class="fieldgrid five">${field({ label: "Bounce rate", control: br, block: true, help: "Over the last hour." }).el}${field({ label: "Minimum recipients", control: minR, block: true, help: "Below this the rate is not judged." }).el}${field({ label: "Cooldown", control: cool, block: true }).el}${field({ label: "Quota", control: quota, block: true, help: "Of the daily quota." }).el}${field({ label: "Send alerts to", control: to, help: "Through the courier system app." }).el}</div><div class="row">${saveAl}${alStatus}</div>${alertsTable.el}</div>` });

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
      const dlg = openDialog({ title: "Queue dead letters", width: "wide", body: [html`<span class="meta">Queue messages Courier could not process after retries. These are not webhook deliveries; those are on each app’s Webhook tab.</span>`, list], footer: [close] });
      close.addEventListener("click", () => dlg.close());
    });
    mount(queue, [
      panel({ title: "Queue dead letters", body: html`<div class="col" style="gap: 6px"><span style="font: var(--text-display)">${num(d.queue.dead_letters)}</span><span class="meta">queue messages, not webhook deliveries</span>${d.queue.dead_letters ? showDl : ""}</div>` }),
      panel({ title: "Orphan events", body: html`<div class="col" style="gap: 6px"><span style="font: var(--text-display)">${num(d.queue.orphan_events)}</span><span class="meta">events whose message Courier does not know</span></div>` }),
      panel({ title: "Outbox backlog", body: html`<div class="col" style="gap: 6px"><span style="font: var(--text-display)">${num(d.queue.outbox_backlog)}</span><span class="meta">webhook deliveries waiting to be posted</span></div>` }),
    ]);
  }).catch((e) => { jobsT.setError(e); mount(queue, panelError(e)); });
  const diag = panel({ title: "Diagnostics", id: "diagnostics", right: [dlBtn], body: html`<div class="stack">${jobsT.el}${queue}</div>` });

  // About (live from whoami)
  const about = panel({ title: "About", id: "about", body: html`<div class="stack-sm">${dl([{ label: "Installed version", value: html`<span class="mono">v${ctx.whoami?.version ?? s.about.version}</span>` }, { label: "Releases", value: html`<a href="${safeHref(s.about.releases_url)}" data-ext target="_blank" rel="noreferrer">${String(s.about.releases_url ?? "").replace(/^https?:\/\//, "")}</a>` }, { label: "Contract", value: html`<a href="${safeHref(s.about.contract_url)}" data-ext>Compatibility contract</a>` }])}<span class="help">No automatic upgrade check in v1. Deploy a new version with wrangler; migrations run on first request.</span></div>` });

  page.append(owner, token, kill, retention, alerts, diag, about);
  if (location.hash) setTimeout(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "start" }), 0);
  return page;
}

function tokenBody(t) {
  const perms = html`<div class="col" style="gap: 0"></div>`;
  for (const p of t.permissions) perms.append(html`<div class="perm"><span>${p.name}</span><span class="row">${toneGlyph(p.ok ? "good" : "warning")}<span class="${p.ok ? "meta" : ""}" style="${p.ok ? "" : "color: var(--tone-warning-fg); font-size: 12px"}">${p.ok ? "passed" : `failed: ${p.effect ?? "some features are unavailable"}`}</span></span></div>`);
  return html`<div class="stack">${dl([{ label: "Fingerprint", id: t.fingerprint, keep: 10 }, { label: "Last tested", value: t.last_tested_at ? html`<span title="${absUtc(t.last_tested_at)}">${relTime(t.last_tested_at)}</span>` : html`<span class="meta">never</span>` }])}<div class="col" style="gap: 4px"><span class="lbl">Permissions</span>${perms}</div></div>`;
}
