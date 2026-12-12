// Overview (04 §2): totals (24 h / 30 d), the account panel with as-of, needs attention, last failures.
// Live: GET /api/overview, GET /api/account, POST /api/account/refresh.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post } from "../api.js";
import { chip } from "../ui/chip.js";
import { panel, totals, asOf, term } from "../ui/bits.js";
import { table, panelError, skeleton } from "../ui/table.js";
import { relTime, absUtc, num, rate, addrShort, safeHref } from "../ui/format.js";
import { define } from "../ui/glossary.js";
import { openLogRow, rowSummary, whoFor, stateChip } from "./log.js";

export const title = () => "Overview";

export async function render(ctx) {
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Overview</h1><span class="meta" role="status"></span></div><div class="page-actions"><a class="btn" href="/app/log">${icon("log")}Open the Log</a><a class="btn btn-primary" href="/app/apps/new">${icon("plus")}Add an app</a></div></div></div>`;
  const stamp = q(page, ".page-head .meta");
  const totalsPanel = panel({ title: "Totals", body: totals(rowsFor(null), { loading: true }), bodyPadding: false });
  const accountPanel = panel({ title: "Cloudflare account", body: skeleton(4) });
  const attention = panel({ title: "Needs attention", body: skeleton(3), bodyPadding: false });
  const failures = table({
    dense: true, fixed: true,
    columns: [{ label: "Time", width: "128px" }, { label: "Direction · App or domain", width: "168px" }, { label: "Recipient", width: "220px", narrowHide: true }, { label: "Subject", narrowHide: true }, { label: "State", width: "300px", cls: "state-cell" }],
    toolbar: { title: "Last failures", right: [html`<a class="btn btn-ghost btn-sm" href="/app/log?direction=out&recipient_outcome=bounced_hard,complained,failed,unknown">All in the Log</a>`] },
    empty: { text: "No failed send or inbound message in the last 24 hours." },
    renderRow: (r) => failureRow(r, ctx),
  });
  failures.el.classList.add("log-tbl"); // the State cell clips its reason like the Log's
  failures.setLoading(4);
  page.append(html`<div class="two-col">${totalsPanel}${accountPanel}</div>`, attention, failures.el);

  // Panels fetch independently: one failing panel does not block the others (05 §5 partial state).
  get("/api/overview").then(({ data }) => {
    stamp.textContent = `Last event ${relTime(data.last_event_at)}`;
    stamp.title = absUtc(data.last_event_at);
    totalsPanel.setBody(totals(rowsFor(data.totals)));
    const list = html`<div></div>`;
    if (!data.needs_attention.length) list.append(html`<div class="tbl-empty"><span>Nothing needs attention.</span></div>`);
    for (const n of data.needs_attention) {
      list.append(html`<div class="attn">${chip(n.chip[0], n.chip[1])}<span class="wrap">${n.text}</span><a class="meta" href="${safeHref(n.href)}">${n.destination} ›</a></div>`);
    }
    attention.setBody(list);
    failures.setRows(data.recent_failures);
  }).catch((e) => { totalsPanel.setBody(panelError(e, () => ctx.refresh())); attention.setBody(panelError(e, () => ctx.refresh())); failures.setError(e, () => ctx.refresh()); });

  const show = (data) => accountPanel.setBody(accountBody(data, async () => { const { data: d2 } = await post("/api/account/refresh"); show(d2); }));
  const loadAccount = async () => {
    try { show((await get("/api/account")).data); }
    catch (e) { accountPanel.setBody(panelError(e, loadAccount)); }
  };
  loadAccount();
  return page;
}

function rowsFor(t) {
  const a = t?.["24h"] ?? {}, b = t?.["30d"] ?? {};
  const lg = (dir, extra = "") => `/app/log?direction=${dir}${extra}${dir === "out" ? "&sandbox=hide" : ""}`; // the totals leave sandbox emails out
  return [
    { label: "Attempts", a: a.attempts, b: b.attempts, hrefA: lg("out", "&range=24h"), hrefB: lg("out", "&range=30d") },
    { label: "Recipients charged", a: a.recipients_charged, b: b.recipients_charged, help: define("charged") },
    { label: "Delivered", a: a.delivered, b: b.delivered, hrefA: lg("out", "&range=24h&recipient_outcome=delivered"), hrefB: lg("out", "&range=30d&recipient_outcome=delivered"), help: define("delivered") },
    { label: "Bounced", a: a.bounced, b: b.bounced, hrefA: lg("out", "&range=24h&recipient_outcome=bounced_hard,bounced_soft"), hrefB: lg("out", "&range=30d&recipient_outcome=bounced_hard,bounced_soft") },
    { label: "Complained", a: a.complained, b: b.complained, hrefA: lg("out", "&range=24h&recipient_outcome=complained"), hrefB: lg("out", "&range=30d&recipient_outcome=complained") },
    { label: "Failed or unknown", a: a.failed_or_unknown, b: b.failed_or_unknown, hrefA: lg("out", "&range=24h&attempt=failed,unknown"), hrefB: lg("out", "&range=30d&attempt=failed,unknown"), help: define("unknown") },
    { label: "Inbound", a: a.inbound, b: b.inbound, hrefA: lg("in", "&range=24h"), hrefB: lg("in", "&range=30d") },
  ];
}

// Cloudflare exposes no quota, allowance or reputation for Email Sending: the panel shows what Ownsend can read (token,
// domains, the suppression list) and the rates it counts itself against Cloudflare's published guidance.
function accountBody(acc, onRefresh) {
  const kv = (label, value) => html`<div class="kv"><span class="meta">${label}</span><span class="v tab">${value}</span></div>`;
  const r = acc.rates, rep = acc.reputation;
  const pct = (x, digits = 2) => `${(x * 100).toFixed(digits)} %`;
  const t = acc.token;
  const tokenCell = !t.connected
    ? html`<span class="row">${chip("alert", "open", { label: "Not connected", noGlossary: true })}<a href="/app/setup">Connect</a></span>`
    : t.ok
      ? html`<span class="row"><span class="mono" style="font-size: 12px" title="Token fingerprint">${t.fingerprint}</span><span class="meta">· checked ${t.checked_at ? relTime(t.checked_at) : "never"}</span></span>`
      : html`<span class="row">${chip("alert", "open", { label: "Failing", noGlossary: true })}<span class="meta" title="${t.error ?? ""}">since ${relTime(t.failing_since)}</span><a href="/app/settings#token">Settings</a></span>`;
  const judged = r.recipients >= r.min_recipients;
  return html`<div class="col" style="gap: 0">
    <div class="row-between" style="padding-bottom: 8px">${asOf({ at: acc.as_of, onRefresh })}</div>
    ${kv("Account", html`<span class="mono" style="font-size: 12px">${acc.account_id ?? "—"}</span>`)}
    ${kv("API token", tokenCell)}
    ${kv("Domains", html`<span><a href="/app/domains">${num(acc.domains.sendable)} sendable of ${num(acc.domains.total)}</a>${acc.domains.receiving ? html`<span class="meta"> · ${num(acc.domains.receiving)} receiving</span>` : ""}</span>`)}
    ${kv("Suppressions", html`<a href="/app/suppressions">${num(acc.suppressions.count)}</a>`)}
    <details style="border-top: 1px solid var(--c-border); padding: 8px 0"><summary class="row-between" style="cursor: pointer; list-style: none"><span class="meta">Sender health</span><span class="row">${chip("reputation", rep.status, { label: rep.status === "unknown" ? "Too few sends" : undefined, noGlossary: true })}<span class="meta">Show rates</span></span></summary>
      <div class="col" style="padding-top: 8px; gap: 4px">
        <span class="meta">Hard bounces ${pct(r.bounce_rate)} (${num(r.bounced_hard)} of ${num(r.recipients)} recipients in ${r.window_days} d) · guidance under ${pct(r.thresholds.bounce_rate, 0)}</span>
        <span class="meta">Complaints ${pct(r.complaint_rate)} (${num(r.complained)}) · guidance under ${pct(r.thresholds.complaint_rate, 1)}</span>
        <span class="help">Counted by Ownsend over the last ${r.window_days} days, against Cloudflare's published guidance for a healthy sender. Cloudflare does not expose its own reputation score or a quota through the API.${judged ? "" : ` Under ${num(r.min_recipients)} recipients the rates are not judged.`}</span>
      </div></details>
  </div>`;
}

function failureRow(r, ctx) {
  const tr = html`<tr>
    <td><a class="timelink" href="${hrefFor(r)}" title="${absUtc(r.at)}">${relTime(r.at)}</a></td>
    <td><span class="dir">${r.direction === "out" ? "Out" : r.direction === "in" ? "In" : "Rejected"}</span> · ${whoFor(r)}</td>
    <td class="mono narrow-hide" title="${r.recipient ?? ""}">${r.recipient ?? "—"}</td>
    <td class="subject narrow-hide" title="${r.subject ?? ""}">${r.subject ?? "—"}</td>
    <td class="state-cell"><span>${stateChip(r)}${rowSummary(r)}</span></td>
  </tr>`;
  q(tr, "a").addEventListener("click", (e) => { if (!ctx.isNarrow()) { e.preventDefault(); openLogRow(r, ctx); } });
  return tr;
}
export function hrefFor(r) {
  return r.kind === "inbound" ? `/app/log/inbound/${r.id}` : r.kind === "rejection" ? `/app/log/rejections/${r.id}` : `/app/log/emails/${r.id}`;
}
