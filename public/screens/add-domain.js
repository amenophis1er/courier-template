// Add domain (04 §8.2): resumable staged flow with the stage rail and the DNS comparison table.
// Fixture: POST /api/domains (preview + create), GET /api/domains/:id/records, POST /api/domains/:id/stage.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { stageRail, panel } from "../ui/bits.js";
import { dnsTable } from "../ui/dns.js";
import { field, input } from "../ui/forms.js";
import { errorBox } from "../ui/dialog.js";
import { absUtc } from "../ui/format.js";

export const STAGES = [
  { key: "created", name: "Create domain" }, { key: "records_added", name: "Add DNS records" }, { key: "dns_ready", name: "Verify DNS" },
  { key: "drop_set", name: "Set catch-all" }, { key: "drop_confirmed", name: "Confirm drop" }, { key: "subscribed", name: "Subscribe to events" }, { key: "done", name: "Done" },
];
export const STAGE_NAMES = Object.fromEntries(STAGES.map((s) => [s.key, s.name]));

export const title = () => "Add domain";
export const crumbs = () => [{ label: "Domains", href: "/app/domains" }, { label: "Add domain" }];

export async function render(ctx) {
  const page = html`<div class="stack"></div>`;
  if (ctx.params.id) { await resume(ctx, page, ctx.params.id); return page; }
  // A fresh start not sent here by the add-app wizard (?return=1) forgets any return path it left behind.
  if (!ctx.query.return) { try { sessionStorage.removeItem("courier:return-to"); } catch { /* private mode */ } }
  // Stage 0: name the domain, preview the records.
  const nameF = field({ label: "Domain", control: input({ placeholder: "mail.example.com", mono: true }), help: "A host in a zone of this Cloudflare account. A subdomain keeps your root domain’s mail untouched." });
  const preview = html`<button type="submit" class="btn btn-primary">Check records</button>`;
  const errSlot = html`<div class="hidden"></div>`;
  const form = html`<form class="stack" novalidate><div class="page-head"><div class="col"><h1 class="page">Add domain</h1><span class="meta">Courier adds the records Cloudflare requires, verifies them, and sets the catch-all. Leaving keeps the stage reached.</span></div></div>${panel({ title: "Domain", body: html`<div class="stack">${nameF.el}${errSlot}<div class="row">${preview}</div></div>` })}</form>`;
  const result = html`<div></div>`;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    nameF.setError(null); errSlot.classList.add("hidden");
    const name = nameF.control.value.trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(name)) { nameF.setError("Enter a host name such as mail.example.com."); return; }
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
  let current = d.stage, failed = data.failed;
  // After "Confirm drop" the probe runs from the queue (Cloudflare takes up to a minute to honour the drop flag; Courier
  // retries every 30 s) and a confirmed probe finishes the remaining stages on its own: follow it here instead of asking
  // for a reload. The poll stops when the route changes (ctx.signal) or the stage leaves drop_set.
  let poll = null;
  ctx.signal?.addEventListener("abort", () => clearTimeout(poll));
  const follow = () => {
    clearTimeout(poll);
    if (current !== "drop_set" || failed || ctx.signal?.aborted) return;
    poll = setTimeout(async () => {
      if (ctx.signal?.aborted) return;
      try {
        const { data: r } = await get(`/api/domains/${id}`);
        if (r.domain.stage !== current || r.failed) { current = r.domain.stage; failed = r.failed ?? null; await render(); return; }
      } catch { /* next tick */ }
      follow();
    }, 5000);
  };
  const render = async () => {
    const { data: rec } = await get(`/api/domains/${id}/records`);
    const content = html`<div class="stack grow"></div>`;
    const next = html`<button type="button" class="btn btn-primary"></button>`;
    const stageIdx = STAGES.findIndex((s) => s.key === current);
    const labels = { created: "Add records", records_added: "Verify DNS", dns_ready: "Set catch-all", drop_set: "Confirm drop", drop_confirmed: "Subscribe to events", subscribed: "Finish" };
    // Cloudflare adds the records itself when the zone is on Cloudflare: nothing to add means the stage only checks them.
    const nothingToAdd = current === "created" && !(rec.records ?? []).some((x) => x.action === "add");
    next.textContent = failed ? "Resume" : nothingToAdd ? "Records are in place: continue" : labels[current] ?? "Finish";
    const errSlot = html`<div class="hidden"></div>`;
    const run = async () => {
      next.disabled = true; next.setAttribute("aria-busy", "true"); next.textContent = `${next.textContent.replace(/…$/, "")}…`;
      try { const { data: r } = await post(`/api/domains/${id}/stage`); current = r.domain.stage; failed = r.failed ?? null; await render(); }
      catch (err) { next.disabled = false; next.removeAttribute("aria-busy"); next.textContent = "Try again"; mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); }
    };
    next.addEventListener("click", run);
    if (current === "done") {
      content.append(html`<div class="note plain">${icon("good")}<span><span class="mono">${d.name}</span> is verified and receiving is enabled. Grant it to an app to start sending.</span></div>`, returnTo(ctx) ? html`<div class="row"><a class="btn btn-primary" href="${returnTo(ctx)}?domain=${encodeURIComponent(id)}">${ctx.whoami?.setup_step ? "Back to setup" : "Back to Add an app"}</a><a class="btn" href="/app/domains/${id}">Open domain</a></div>` : html`<div class="row"><a class="btn btn-primary" href="/app/domains/${id}">Open domain</a><a class="btn" href="/app/apps">Apps</a></div>`);
    } else {
      content.append(dnsTable(rec.records, { domain: d.name, postAdd: current !== "created" }));
      if (current === "records_added" || current === "dns_ready") content.append(html`<span class="help">Cloudflare checks the records on its own schedule; verification can take a few minutes after the records resolve. Checked ${absUtc(rec.checked_at)}.</span>`);
      if (current === "drop_set") content.append(html`<span class="help">Courier sends a probe to you and to a suppressed address and waits for Cloudflare to drop the second one. Cloudflare honours the setting up to a minute after it is turned on, so Courier keeps probing every 30 s (up to 10 tries); this page follows along, and once confirmed the remaining stages run on their own.</span>`);
      if (current === "dns_ready") content.append(html`<span class="help">Set catch-all makes Courier own the domain’s catch-all rule in Email Routing (action: drop) so inbound rules can be added later. Existing routing rules are kept.</span>`);
      content.append(errSlot, html`<div class="row" style="justify-content: flex-end">${next}</div>`);
    }
    mount(body, [stageRail(STAGES, { current: failed ? failed.key : current, failed, onResume: run, horizontal: ctx.isNarrow() }), content]);
    follow();
  };
  await render();
}
