// Add domain (04 §8.2): resumable staged flow with the stage rail and the DNS comparison table.
// Fixture: POST /api/domains (preview + create), GET /api/domains/:id/records, POST /api/domains/:id/stage.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { stageRail, panel } from "../ui/bits.js";
import { dnsTable } from "../ui/dns.js";
import { field, input, select } from "../ui/forms.js";
import { errorBox } from "../ui/dialog.js";
import { absUtc } from "../ui/format.js";

export const STAGES = [
  { key: "created", name: "Create domain" }, { key: "records_added", name: "Add DNS records" }, { key: "dns_ready", name: "Verify DNS" },
  { key: "drop_set", name: "Drop suppressed recipients" }, { key: "drop_confirmed", name: "Confirm drop" }, { key: "subscribed", name: "Subscribe to events" }, { key: "done", name: "Done" },
];
export const STAGE_NAMES = Object.fromEntries(STAGES.map((s) => [s.key, s.name]));

export const title = () => "Add domain";
export const crumbs = () => [{ label: "Domains", href: "/app/domains" }, { label: "Add domain" }];

export async function render(ctx) {
  const page = html`<div class="stack"></div>`;
  if (ctx.params.id) { await resume(ctx, page, ctx.params.id); return page; }
  // A fresh start not sent here by the add-app wizard (?return=1) forgets any return path it left behind.
  if (!ctx.query.return) { try { sessionStorage.removeItem("courier:return-to"); } catch { /* private mode */ } }
  // Stage 0: name the domain, preview the records. With the account's zones known, a subdomain field in front of a zone
  // list (nothing to mistype); without them (zones not readable), one free-text field.
  let zones = [];
  try { ({ data: { zones } } = await get("/api/zones")); } catch { /* free text below */ }
  const SUB_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
  let nameF, nameOf;
  if (zones.length) {
    const sub = input({ placeholder: "mail", mono: true });
    sub.setAttribute("aria-label", "Subdomain"); sub.style.flex = "1 1 12ch"; sub.style.minWidth = "8ch";
    const zoneSel = select({ options: zones.map((z) => ({ value: z.name, label: z.name })), value: zones.length === 1 ? zones[0].name : "", mono: true, ariaLabel: "Zone", placeholder: "Choose a zone", onChange: () => show() });
    zoneSel.style.flex = "1 1 18ch";
    const shown = html`<span class="mono"></span>`;
    // "@" is the zone itself (as in DNS). A full host typed into the subdomain field loses the zone it repeats.
    const subOf = () => { const z = zoneSel.value; let s = sub.value.trim().toLowerCase().replace(/\.$/, ""); if (z && (s === z || s.endsWith(`.${z}`))) s = s === z ? "@" : s.slice(0, -(z.length + 1)); return s; };
    nameOf = () => { const s = subOf(); return zoneSel.value && s ? (s === "@" ? zoneSel.value : `${s}.${zoneSel.value}`) : ""; };
    const show = () => { shown.textContent = nameOf() || (zoneSel.value ? `…${zoneSel.value}` : "…"); };
    sub.addEventListener("input", show);
    nameF = field({ label: "Domain", block: true, control: html`<div class="row" style="gap: 6px; flex-wrap: wrap; align-items: center">${sub}<span class="mono meta">.</span>${zoneSel}</div>`, help: html`<span>Ownsend sends from ${shown}. A subdomain keeps the zone’s own mail untouched; type <span class="mono">@</span> to send from the zone itself.</span>` });
    nameF.validate = () => {
      const s = subOf();
      if (!zoneSel.value) return "Choose a zone.";
      if (!s) return "Enter a subdomain, such as mail or updates (or @ for the zone itself).";
      if (s !== "@" && (!SUB_RE.test(s) || s.split(".").some((l) => l.length > 63))) return "A subdomain is letters, digits and hyphens (up to 63 per label), such as mail or updates.";
      return null;
    };
    show();
  } else {
    nameF = field({ label: "Domain", control: input({ placeholder: "mail.example.com", mono: true }), help: "A host in a zone of this Cloudflare account. A subdomain keeps your root domain’s mail untouched." });
    nameOf = () => nameF.control.value.trim().toLowerCase();
    nameF.validate = () => (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(nameOf()) ? null : "Enter a host name such as mail.example.com.");
  }
  const preview = html`<button type="submit" class="btn btn-primary">Check records</button>`;
  const errSlot = html`<div class="hidden"></div>`;
  const form = html`<form class="stack" novalidate><div class="page-head"><div class="col"><h1 class="page">Add domain</h1><span class="meta">Ownsend adds the records Cloudflare requires, verifies them, and has Cloudflare drop mail to suppressed addresses. Leaving keeps the stage reached.</span></div></div>${panel({ title: "Domain", body: html`<div class="stack">${nameF.el}${errSlot}<div class="row">${preview}</div></div>` })}</form>`;
  const result = html`<div></div>`;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    nameF.setError(null); errSlot.classList.add("hidden");
    const bad = nameF.validate();
    if (bad) { nameF.setError(bad); return; }
    const name = nameOf();
    preview.disabled = true; preview.setAttribute("aria-busy", "true"); preview.textContent = "Checking…";
    try {
      const { data } = await post("/api/domains", { name, preview: true });
      let dmarc = "reject";
      const render = () => mount(result, [
        html`<div class="row-between"><span class="meta"><span class="mono">${data.name}</span> in zone <span class="mono">${data.zone}</span>${data.zone_found ? "" : " · zone not found in this account"}</span></div>`,
        dnsTable(data.records, { domain: data.name, dmarcChoice: dmarc, onDmarcChange: (v) => { dmarc = v; }, onAdd: async (btn) => {
          btn.disabled = true; btn.setAttribute("aria-busy", "true"); btn.textContent = "Adding…";
          try { const { data: created } = await post("/api/domains", { name, dmarc }); ctx.navigate(`/domains/${created.domain.id}/add`, { replace: true }); }
          catch (err) { btn.disabled = false; btn.removeAttribute("aria-busy"); btn.textContent = "Try again"; mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); }
        } }),
      ]);
      render();
    } catch (err) { mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); }
    preview.disabled = false; preview.removeAttribute("aria-busy"); preview.textContent = "Check records";
  });
  page.append(form, result);
  return page;
}

/** Where Done leads back to: the first run while it is open, else the page that linked here (the add-app wizard), read once. */
function returnTo(ctx) {
  if (ctx.whoami?.setup_step) return "/app/setup/3";
  try { const v = sessionStorage.getItem("courier:return-to"); if (v && v.startsWith("/app/")) { return v; } } catch { /* private mode */ }
  return null;
}

async function resume(ctx, page, id) {
  const { data } = await get(`/api/domains/${id}`);
  const d = data.domain;
  ctx.setCrumbs([{ label: "Domains", href: "/app/domains" }, { label: d.name, href: `/app/domains/${id}` }, { label: "Add domain" }]);
  const head = html`<div class="page-head"><div class="col"><h1 class="page">Add domain</h1><span class="meta"><span class="mono">${d.name}</span> in zone <span class="mono">${d.zone}</span> · resumable: leaving keeps this stage</span></div><div class="page-actions"></div></div>`;
  const body = html`<div class="flow"></div>`;
  page.append(head, body);
  let current = d.stage, failed = data.failed, pending = data.pending ?? null;
  // After "Confirm drop" the probe runs from the queue (Cloudflare takes up to a minute to honour the drop flag; Ownsend
  // retries every 30 s) and a confirmed probe finishes the remaining stages on its own: follow it here instead of asking
  // for a reload. The poll stops when the route changes (ctx.signal) or the stage leaves drop_set.
  let poll = null, tick = null;
  // When the current try was first seen: the countdown to the next one runs from there (the queue retries every
  // pending.retry_in_s seconds).
  let triesSeen = { tries: pending?.tries ?? 0, at: Date.now() };
  ctx.signal?.addEventListener("abort", () => { clearTimeout(poll); clearInterval(tick); });
  const follow = () => {
    clearTimeout(poll);
    if (current !== "drop_set" || failed || ctx.signal?.aborted) return;
    poll = setTimeout(async () => {
      if (ctx.signal?.aborted) return;
      try {
        const { data: r } = await get(`/api/domains/${id}`);
        if (r.domain.stage !== current || r.failed || (r.pending?.tries ?? 0) !== (pending?.tries ?? 0)) {
          if ((r.pending?.tries ?? 0) !== triesSeen.tries) triesSeen = { tries: r.pending?.tries ?? 0, at: Date.now() };
          current = r.domain.stage; failed = r.failed ?? null; pending = r.pending ?? null; await rerender(); return; }
      } catch { /* next tick */ }
      follow();
    }, 5000);
  };
  // A render that fails after the state moved on (records fetch down) is retried, so the page never strands on the old view.
  const rerender = async () => { try { await render(); } catch { if (!ctx.signal?.aborted) poll = setTimeout(rerender, 5000); } };
  const render = async () => {
    clearInterval(tick);
    const { data: rec } = await get(`/api/domains/${id}/records`);
    if (ctx.signal?.aborted) return;
    const content = html`<div class="stack grow"></div>`;
    const next = html`<button type="button" class="btn btn-primary"></button>`;
    const stageIdx = STAGES.findIndex((s) => s.key === current);
    const labels = { created: "Add records", records_added: "Verify DNS", dns_ready: "Drop suppressed recipients", drop_set: "Confirm drop", drop_confirmed: "Subscribe to events", subscribed: "Finish" };
    // Cloudflare adds the records itself when the zone is on Cloudflare: nothing to add means the stage only checks them.
    const nothingToAdd = current === "created" && !(rec.records ?? []).some((x) => x.action === "add");
    next.textContent = failed ? "Resume" : nothingToAdd ? "Records are in place: continue" : labels[current] ?? "Finish";
    const errSlot = html`<div class="hidden"></div>`;
    const run = async () => {
      next.disabled = true; next.setAttribute("aria-busy", "true"); next.textContent = `${next.textContent.replace(/…$/, "")}…`;
      try { const { data: r } = await post(`/api/domains/${id}/stage`); current = r.domain.stage; failed = r.failed ?? null; pending = r.pending ?? null; await render(); }
      catch (err) { next.disabled = false; next.removeAttribute("aria-busy"); next.textContent = "Try again"; mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); }
    };
    next.addEventListener("click", run);
    if (current === "done") {
      content.append(html`<div class="note plain">${icon("good")}<span><span class="mono">${d.name}</span> ${d.sendable ? "is verified and ready to send. Grant it to an app to start sending." : "finished setup but cannot send right now; the domain page says why."}${d.receiving === "off" ? html`<span> Receiving is off; turn it on in the domain’s <a href="/app/domains/${id}/receiving">Receiving</a> tab.</span>` : ""}</span></div>`, returnTo(ctx) ? html`<div class="row"><a class="btn btn-primary" href="${returnTo(ctx)}?domain=${encodeURIComponent(id)}">${ctx.whoami?.setup_step ? "Back to setup" : "Back to Add an app"}</a><a class="btn" href="/app/domains/${id}">Open domain</a></div>` : html`<div class="row"><a class="btn btn-primary" href="/app/domains/${id}">Open domain</a><a class="btn" href="/app/apps">Apps</a></div>`);
    } else {
      content.append(dnsTable(rec.records, { domain: d.name, postAdd: current !== "created" }));
      if (current === "records_added" || current === "dns_ready") content.append(html`<span class="help">Cloudflare checks the records on its own schedule; verification can take a few minutes after the records resolve. Checked ${absUtc(rec.checked_at)}.</span>`);
      // Probe retrying from the queue: show where it is and keep the button off, so nobody re-runs what is already running.
      const waiting = current === "drop_set" && !failed && pending;
      clearInterval(tick);
      if (waiting) {
        if (pending.tries !== triesSeen.tries) triesSeen = { tries: pending.tries, at: Date.now() };
        // When the try ran (server time) when known, else when this page first saw it.
        const ranAt = pending.last_at ? Math.min(Date.parse(pending.last_at), Date.now()) : triesSeen.at;
        next.disabled = true; next.setAttribute("aria-busy", "true");
        const left = html`<span></span>`;
        const paint = () => {
          const s = Math.max(0, Math.ceil((ranAt + pending.retry_in_s * 1000 - Date.now()) / 1000));
          next.textContent = s ? `Next try in ${s} s` : "Checking…";
          left.textContent = s ? `The next try is in ${s} s.` : "Checking now.";
        };
        paint(); tick = setInterval(paint, 1000);
        // The live region says what changed once per try; the ticking seconds stay out of it.
        content.append(html`<div class="note plain">${icon("progress")}<span><span role="status">Try ${pending.tries} of ${pending.max_tries}: Cloudflare hasn’t applied the drop setting yet; it usually takes one or two minutes.</span> <span aria-hidden="true">${left}</span> This page moves on by itself.</span></div>`);
      }
      if (current === "drop_set" && !waiting) content.append(html`<span class="help">Ownsend sends a probe to you and to a suppressed address and waits for Cloudflare to drop the second one. Cloudflare honours the setting up to a minute after it is turned on, so Ownsend keeps probing every 30 s (up to 10 tries); this page follows along, and once confirmed the remaining stages run on their own.</span>`);
      if (current === "dns_ready") content.append(html`<span class="help">Turns on Cloudflare’s “drop suppressed recipients” for this sending domain, so mail to an address on the suppression list is dropped instead of bounced, then sends a check message to confirm it. Email Routing and receiving are not touched.</span>`);
      content.append(errSlot, html`<div class="row" style="justify-content: flex-end">${next}</div>`);
    }
    mount(body, [stageRail(STAGES, { current: failed ? failed.key : current, failed, onResume: run, horizontal: ctx.isNarrow() }), content]);
    follow();
  };
  await render();
}
