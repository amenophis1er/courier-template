// Log (04 §3): filter bar, dense table, drawer per row (message, inbound, rejection), keyset Load more, CSV export.
// Fixture: GET /api/log, GET /api/rejections/:id. Filters live in the URL so a link reproduces the view.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get } from "../api.js";
import { chip, filterChip, partlyChip } from "../ui/chip.js";
import { table } from "../ui/table.js";
import { openDrawer } from "../ui/drawer.js";
import { dl, panel } from "../ui/bits.js";
import { relTime, absUtc, middle, readable, qs } from "../ui/format.js";
import { filterDropdown, dateRange, rangeBounds, typedSearch, SEARCH_TYPES } from "../ui/filter.js";
import { segmented } from "../ui/forms.js";
import { outcomeStack } from "../ui/outcome.js";

export const title = (ctx) => (ctx.variant === "rejection" ? "Rejected request" : "Log");
export const crumbs = (ctx) => (ctx.variant === "rejection" ? [{ label: "Log", href: "/app/log" }, { label: "Rejected request" }] : [{ label: "Log" }]);

const ATTEMPT = ["accepted", "sent", "partial", "failed", "unknown", "rejected", "canceled"];
const RECIPIENT = ["delivered", "deferred", "bounced_soft", "bounced_hard", "complained", "suppressed", "failed", "unknown", "sent", "accepted"];
const INBOUND = ["forwarded", "stored", "webhook_queued", "webhook_delivered", "webhook_dead", "dropped", "loop_dropped", "forward_failed", "rejected", "unknown"];

export async function render(ctx) {
  if (ctx.variant === "rejection") return rejectionPage(ctx);
  const f = parse(ctx.query);
  let cursor = null, loaded = 0;
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Log</h1><span class="meta" role="status"></span></div></div></div>`;
  const stamp = q(page, ".page-head .meta");

  // Filter bar
  let apps = [], domains = [];
  try { const [{ data: a }, { data: d }] = await Promise.all([get("/api/apps?archived=1"), get("/api/domains")]); apps = a.apps; domains = d.domains.filter((x) => !x.removed_at); } catch { /* dropdowns stay empty */ }
  const bar = html`<div class="panel" style="padding: 12px; display: flex; flex-direction: column; gap: 10px"><div class="row" style="flex-wrap: wrap; gap: 8px"></div><div class="row" style="flex-wrap: wrap; gap: 8px"></div><div class="row chips hidden" style="flex-wrap: wrap; gap: 6px"></div></div>`;
  const [row1, row2, chipsRow] = bar.children;
  const apply = () => { history.replaceState(null, "", `/app/log${qs(serialize(f))}`); load(true); };
  const dir = segmented({ ariaLabel: "Direction", radio: false, value: f.direction, options: [{ value: "all", label: "All" }, { value: "out", label: "Out" }, { value: "in", label: "In" }, { value: "rejected", label: "Rejected" }], onChange: (v) => { f.direction = v; if (v === "in" || v === "rejected") { f.app = []; f.attempt = []; f.recipient_outcome = []; } if (v === "out" || v === "rejected") f.inbound_outcome = []; if (v === "rejected") f.domain = []; apply(); } });
  const dis = (cond, why) => ({ disabled: cond, disabledReason: cond ? why : undefined });
  const appDd = filterDropdown({ label: "App", options: apps.map((a) => ({ value: a.id, label: a.name })), values: f.app, onChange: (v) => { f.app = v; apply(); }, ...dis(f.direction === "in" || f.direction === "rejected", "Inbound messages and rejected requests have no app.") });
  const domDd = filterDropdown({ label: "Domain", options: domains.map((d) => ({ value: d.id, label: d.name })), values: f.domain, onChange: (v) => { f.domain = v; apply(); }, ...dis(f.direction === "rejected", "Rejected requests have no domain.") });
  const attDd = filterDropdown({ label: "Send attempt", vocab: "attempt", options: ATTEMPT.map((s) => ({ value: s, label: readable(s), meta: s })), values: f.attempt, onChange: (v) => { f.attempt = v; apply(); }, ...dis(f.direction === "in" || f.direction === "rejected", "Only outbound sends have an attempt state.") });
  const recDd = filterDropdown({ label: "Recipient outcome", vocab: "recipient", options: RECIPIENT.map((s) => ({ value: s, label: readable(s), meta: s })), values: f.recipient_outcome, onChange: (v) => { f.recipient_outcome = v; apply(); }, ...dis(f.direction === "in" || f.direction === "rejected", "Only outbound sends have recipient outcomes.") });
  const inDd = filterDropdown({ label: "Inbound outcome", vocab: "inbound", options: INBOUND.map((s) => ({ value: s, label: readable(s), meta: s })), values: f.inbound_outcome, onChange: (v) => { f.inbound_outcome = v; apply(); }, ...dis(f.direction === "out" || f.direction === "rejected", "Only inbound messages have an inbound outcome.") });
  // emails sent with test keys, shown only or hidden (one choice: the last one picked wins).
  const sbDd = filterDropdown({ label: "Sandbox", options: [{ value: "only", label: "Only sandbox emails" }, { value: "hide", label: "Hide sandbox emails" }], values: f.sandbox ? [f.sandbox] : [], onChange: (v) => { f.sandbox = v.find((x) => x !== f.sandbox) ?? (v.length ? f.sandbox : null); sbDd.setValues(f.sandbox ? [f.sandbox] : []); apply(); } });
  // Phones fold everything but direction and search behind "Filters (n)" (CSS: .logbar.open).
  const nActive = () => f.app.length + f.domain.length + f.attempt.length + f.recipient_outcome.length + f.inbound_outcome.length + (f.sandbox ? 1 : 0) + (f.range.preset !== "24h" ? 1 : 0);
  const moreBtn = html`<button type="button" class="btn log-more-btn" aria-expanded="false">${icon("filter")}<span></span></button>`;
  const setMoreLabel = () => { q(moreBtn, "span").textContent = nActive() ? `Filters (${nActive()})` : "Filters"; };
  setMoreLabel();
  moreBtn.addEventListener("click", () => { const open = bar.classList.toggle("open"); moreBtn.setAttribute("aria-expanded", String(open)); });
  for (const el of [appDd, domDd, attDd, recDd, inDd, sbDd]) el.classList.add("log-more");
  row1.append(dir, moreBtn, appDd, domDd, attDd, recDd, inDd, sbDd);
  const range = dateRange({ range: f.range, onChange: (r) => { f.range = r; apply(); } });
  const search = typedSearch({ type: f.q_type, value: f.q, onSubmit: ({ type, value }) => { f.q_type = type; f.q = value; apply(); } });
  search.classList.add("log-search");
  const exportBtn = html`<button type="button" class="btn">${icon("download")}Export CSV</button>`;
  const exportMeta = html`<span class="meta" role="status"></span>`;
  exportBtn.addEventListener("click", () => downloadCsv(toCsv(rows)));
  const clear = html`<button type="button" class="btn btn-ghost">Clear all</button>`;
  clear.addEventListener("click", () => { Object.assign(f, parse({})); ctx.navigate("/log", { replace: true }); });
  clear.style.marginLeft = "auto";
  range.classList.add("log-more"); clear.classList.add("log-more");
  row2.append(range, search, html`<span class="row log-more" style="gap: 6px">${exportBtn}${exportMeta}</span>`, clear);
  bar.classList.add("logbar");
  page.append(bar);

  const t = table({
    dense: true, fixed: true, caption: "Log entries",
    columns: [{ label: "Time", width: "128px" }, { label: "Direction · App or domain", width: "168px" }, { label: "Recipient", width: "200px", narrowHide: true }, { label: "Sender", width: "200px", narrowHide: true }, { label: "Subject" }, { label: "State", width: "236px", cls: "state-cell" }, { label: "Id", width: "104px", narrowHide: true }],
    empty: { text: "Nothing in the Log yet. Sends and inbound messages appear here as they happen." },
    emptyFiltered: { onClear: () => clear.click() },
    renderRow: (r) => logRow(r, ctx),
  });
  t.el.classList.add("log-tbl", "log-screen-tbl");
  page.append(t.el);
  let rows = [];

  async function load(reset) {
    if (reset) { cursor = null; loaded = 0; rows = []; t.setLoading(8); t.hideFooter(); }
    else t.setFooter({ loaded, more: true, loadingMore: true });
    renderChips(); setMoreLabel();
    try {
      const b = rangeBounds(f.range);
      const { data } = await get(`/api/log${qs({ ...serialize(f, true), from: b.from, to: b.to, cursor, limit: 50 })}`);
      stamp.textContent = `as of ${relTime(data.as_of, Math.max(Date.now(), Date.parse(data.as_of) || 0))}`; /* a server clock ahead of ours reads "0 s ago" */ stamp.title = absUtc(data.as_of);
      if (reset) t.setRows(data.rows, { filtered: isFiltered(f) }); else t.appendRows(data.rows, { arrive: true });
      rows = rows.concat(data.rows);
      loaded += data.rows.length; cursor = data.next_cursor;
      if (data.rows.length || !reset) t.setFooter({ loaded, more: !!cursor, onMore: () => load(false), label: cursor ? `${loaded} of more` : `${loaded} total` });
      // The export covers what is on the page, not the whole filtered result (the streamed server export is not built).
      exportMeta.textContent = `${loaded} ${loaded === 1 ? "row" : "rows"}`; exportMeta.title = "Exports the rows loaded so far";
      exportBtn.disabled = !loaded;
    } catch (e) { t.setError(e, () => load(reset)); if (!reset) t.setFooter({ loaded, more: true, onMore: () => load(false) }); }
  }
  /** Drawer by id (deep link `?open=`, Forward): from the loaded rows, else a minimal row the drawer fetches. */
  const openById = (id) => {
    const r = rows.find((x) => x.id === id) ?? { id, kind: id.startsWith("in_") ? "inbound" : id.startsWith("rj_") ? "rejection" : "email", subject: null, state: null };
    const tr = Array.from(t.tbody.children).find((x) => x.dataset.id === id);
    if (ctx.isNarrow()) ctx.navigate(hrefFor(r), { replace: true }); else openLogRow(r, ctx, tr);
  };
  ctx.onOpen?.(openById);
  function renderChips() {
    chipsRow.replaceChildren();
    const items = [];
    const name = (list, id) => list.find((x) => x.id === id)?.name ?? middle(id);
    for (const id of f.app) items.push([`App = ${name(apps, id)}`, () => { f.app = f.app.filter((x) => x !== id); appDd.setValues(f.app); }]);
    for (const id of f.domain) items.push([`Domain = ${name(domains, id)}`, () => { f.domain = f.domain.filter((x) => x !== id); domDd.setValues(f.domain); }]);
    for (const s of f.attempt) items.push([`Send attempt = ${readable(s)}`, () => { f.attempt = f.attempt.filter((x) => x !== s); attDd.setValues(f.attempt); }]);
    for (const s of f.recipient_outcome) items.push([`Recipient outcome = ${readable(s)}`, () => { f.recipient_outcome = f.recipient_outcome.filter((x) => x !== s); recDd.setValues(f.recipient_outcome); }]);
    for (const s of f.inbound_outcome) items.push([`Inbound outcome = ${readable(s)}`, () => { f.inbound_outcome = f.inbound_outcome.filter((x) => x !== s); inDd.setValues(f.inbound_outcome); }]);
    if (f.sandbox) items.push([f.sandbox === "only" ? "Sandbox emails only" : "Sandbox emails hidden", () => { f.sandbox = null; sbDd.setValues([]); }]);
    if (f.q) items.push([`${SEARCH_TYPES.find((x) => x[0] === f.q_type)?.[3] ?? ""}${f.q}`, () => { f.q = ""; search.set(f.q_type, ""); }]);
    for (const [label, remove] of items) chipsRow.append(filterChip(label, () => { remove(); apply(); }));
    chipsRow.classList.toggle("hidden", !items.length);
  }
  await load(true);
  if (ctx.query.focus === "search") setTimeout(() => search.focus(), 0);
  return page;
}

function parse(qy) {
  const list = (s) => (s ? String(s).split(",").filter(Boolean) : []);
  const range = qy.from && qy.to ? { preset: "custom", from: qy.from, to: qy.to } : { preset: qy.range ?? "24h" };
  return { direction: qy.direction ?? "all", app: list(qy.app), domain: list(qy.domain), attempt: list(qy.attempt), recipient_outcome: list(qy.recipient_outcome), inbound_outcome: list(qy.inbound_outcome), sandbox: qy.sandbox === "only" || qy.sandbox === "hide" ? qy.sandbox : null, range, q_type: qy.q_type ?? "recipient", q: qy.q ?? "" };
}
function serialize(f, forApi = false) {
  const out = { direction: f.direction === "all" ? undefined : f.direction, app: f.app, domain: f.domain, attempt: f.attempt, recipient_outcome: f.recipient_outcome, inbound_outcome: f.inbound_outcome, sandbox: f.sandbox || undefined, q_type: f.q ? f.q_type : undefined, q: f.q || undefined };
  if (!forApi) { if (f.range.preset === "custom") { out.from = f.range.from; out.to = f.range.to; } else if (f.range.preset !== "24h") out.range = f.range.preset; }
  return out;
}
const isFiltered = (f) => f.direction !== "all" || f.app.length || f.domain.length || f.attempt.length || f.recipient_outcome.length || f.inbound_outcome.length || !!f.sandbox || !!f.q;

/** The state cell's line: a rejection code becomes its sentence, with the code kept as a tooltip. */
/** Out and rejected rows name the app; inbound rows have none, so they name the receiving domain. */
/** A row's chip: its state, or "Partly delivered n of m" when some recipients got it and the rest failed. */
export function stateChip(r) {
  return (r.state[0] === "recipient" && partlyChip(r.delivered, r.failed_final, r.recipients)) || chip(r.state[0], r.state[1]);
}

export function whoFor(r) { return r.direction === "in" ? (r.domain ?? "unknown domain") : (r.app ?? "unknown app"); }

export function rowSummary(r) {
  if (!r.summary) return "";
  if (r.direction === "rejected") return html`<span class="meta" title="${r.summary}">${explain(r.summary, r.summary)}</span>`;
  return html`<span class="meta">${r.summary}</span>`;
}

function logRow(r, ctx) {
  const href = hrefFor(r);
  const dirWord = r.direction === "out" ? "Out" : r.direction === "in" ? "In" : "Rejected";
  const tr = html`<tr data-id="${r.id}">
    <td><a class="timelink" href="${href}" title="${absUtc(r.at)}"><span>${relTime(r.at)}</span><span class="meta narrow-only" style="display: none"> · ${dirWord}</span></a></td>
    <td><span class="dir">${dirWord}</span> · ${whoFor(r)}</td>
    <td class="mono narrow-hide ellipsis" title="${r.recipient ?? ""}">${r.recipient ? (r.recipients > 1 ? `${r.recipient} +${r.recipients - 1}` : r.recipient) : "—"}</td>
    <td class="mono narrow-hide ellipsis" title="${r.sender ?? ""}">${r.sender ?? "—"}</td>
    <td class="subject" title="${r.subject ?? ""}">${r.subject ?? html`<span class="meta">—</span>`}</td>
    <td class="state-cell"><span>${stateChip(r)}${r.sandbox ? html`<span class="tag" title="Sent with a test key: checked and logged, never sent">Sandbox</span>` : ""}${rowSummary(r)}</span></td>
    <td class="mono narrow-hide" style="color: var(--c-text-meta)" title="${r.id}">${middle(r.id, 6)}</td>
  </tr>`;
  tr.classList.add("clickable");
  tr.addEventListener("click", (e) => {
    const link = e.target.closest("a, button");
    if (link && link !== q(tr, "a.timelink")) return; // other links in the row keep their own behaviour
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (ctx.isNarrow()) { if (!link) ctx.navigate(href); return; }
    e.preventDefault(); openLogRow(r, ctx, tr);
  });
  return tr;
}
export function hrefFor(r) {
  return r.kind === "inbound" ? `/app/log/inbound/${r.id}` : r.kind === "rejection" ? `/app/log/rejections/${r.id}` : `/app/log/emails/${r.id}`;
}

/** Drawer for a Log row: message summary, inbound summary, or rejection detail. */
export async function openLogRow(r, ctx, tr) {
  tr?.classList.add("open"); tr?.querySelector("a")?.setAttribute("aria-current", "true");
  const onClose = () => { tr?.classList.remove("open"); tr?.querySelector("a")?.removeAttribute("aria-current"); };
  const loadingBody = () => html`<div class="row">Loading <span class="skel" style="width: 80px"></span></div>`;
  if (r.kind === "rejection") {
    const drawer = openDrawer({ id: r.id, title: "Rejected request", chip: chip("attempt", "rejected"), body: loadingBody(), footer: [closeBtn()], onClose });
    try { const { data } = await get(`/api/rejections/${r.id}`); mount(drawer.body, rejectionBody(data.rejection)); } catch (e) { mount(drawer.body, html`<div class="errbox">${icon("bad")}<span>${e.message}</span></div>`); }
    return;
  }
  if (r.kind === "inbound") {
    const drawer = openDrawer({ id: r.id, title: r.subject ?? "(no subject)", chip: r.state ? chip("inbound", r.state[1]) : null, body: loadingBody(), footer: [html`<a class="btn btn-primary" href="${hrefFor(r)}">Open full page</a>`], onClose });
    try {
      const { data } = await get(`/api/inbound/${r.id}`);
      const i = data.inbound;
      if (!r.subject) { q(drawer.el, "h2").textContent = i.subject ?? "(no subject)"; drawer.el.setAttribute("aria-label", i.subject ?? "(no subject)"); }
      mount(drawer.body, [dl([{ label: "Received", value: html`<span title="${absUtc(i.received_at)}">${relTime(i.received_at)} · ${absUtc(i.received_at)}</span>` }, { label: "From", value: html`<span class="mono" style="font-size: 12px">${i.from}</span>` }, { label: "To", value: html`<span class="mono" style="font-size: 12px">${i.to}</span>` }, { label: "Domain", value: i.domain.name }, { label: "Action", value: i.action.kind === "webhook" ? `Webhook to ${i.action.app.name}` : readable(i.action.kind) }, { label: "Rule", value: i.rule ? html`<a href="/app/domains/${i.rule.domain_id}/rules">${i.rule.name}</a>` : html`<span class="meta">domain default</span>` }, { label: "Ownsend id", id: i.id }]), html`<div class="note">${icon("info")}<span>${i.outcome_detail}</span></div>`]);
    } catch (e) { mount(drawer.body, html`<div class="errbox">${icon("bad")}<span>${e.message}</span></div>`); }
    return;
  }
  const drawer = openDrawer({ id: r.id, title: r.subject ?? "(no subject)", chip: r.state ? stateChip(r) : null, body: loadingBody(), footer: [html`<a class="btn btn-primary" href="${hrefFor(r)}">Open full page</a>`], onClose });
  try {
    const { data } = await get(`/api/emails/${r.id}`);
    const e = data.email;
    if (!r.subject) { q(drawer.el, "h2").textContent = e.subject ?? "(no subject)"; drawer.el.setAttribute("aria-label", e.subject ?? "(no subject)"); }
    const outcomes = html`<div></div>`;
    for (const rc of data.recipients) outcomes.append(outcomeStack(rc));
    mount(drawer.body, [
      dl([{ label: "Sent", value: html`<span title="${absUtc(e.created_at)}">${relTime(e.created_at)} · ${absUtc(e.created_at)}</span>` }, { label: "App", value: html`<a href="/app/apps/${e.app.id}">${e.app.name}</a>` }, { label: "From", value: html`<span class="mono" style="font-size: 12px">${e.from}</span>` }, { label: "Ownsend id", id: e.id }, { label: "Message id", id: e.cf_message_id }]),
      html`<div class="col" style="gap: 4px"><span class="lbl">Recipients</span>${outcomes}</div>`,
      contentNote(data.body, e.app),
    ]);
  } catch (err) { mount(drawer.body, html`<div class="errbox">${icon("bad")}<span>${err.message}</span></div>`); }
}
/** Whether the message's content can be read, and where: the drawer has no viewer, the full page does. */
function contentNote(body, app) {
  const st = body?.state ?? "not_retained";
  const until = body?.expires_at ? absUtc(body.expires_at, { seconds: false }) : null;
  const text = st === "retained" ? html`<span>Content kept${until ? ` until ${until}` : ""}: open the full page to read it.</span>`
    : st === "not_retained" && !app.body_retention ? html`<span>Content not kept: ${app.name ?? "this app"} does not keep bodies. <a href="/app/apps/${app.id}/sending">Turn it on in App › Sending</a> to keep new ones for up to 7 days.</span>`
    : st === "not_retained" ? html`<span>Content not kept for this message: sent before ${app.name ?? "this app"} kept bodies, or while the account's bodies retention was 0 days or storage was full.</span>`
    : st === "unavailable" ? html`<span>Content could not be read from storage just now: open the full page to try again.</span>`
    : st === "expired" ? html`<span>Content expired${until ? ` at ${until}` : ""}: bodies are kept for 7 days at most.</span>`
    : html`<span>Content not available here: the full page says why.</span>`;
  return html`<div class="note">${icon("info")}${text}</div>`;
}

const closeBtn = () => { const b = html`<button type="button" class="btn">Close</button>`; b.addEventListener("click", () => (document.querySelector(".drawer .close"))?.click()); return b; };

function rejectionBody(rj) {
  return [
    dl([
      { label: "Time", value: html`<span title="${absUtc(rj.at)}">${relTime(rj.at)} · ${absUtc(rj.at)}</span>` },
      { label: "Reason", value: html`<span class="col" style="gap: 2px"><span class="mono" style="font-size: 12px">${rj.summary}</span><span class="meta">${explain(rj.reason)}</span></span>` },
      { label: "Detail", value: rj.detail },
      { label: "App", value: rj.app ?? html`<span class="meta">Unknown app</span>` },
      { label: "Key prefix", value: rj.key_prefix ? html`<span class="mono" style="font-size: 12px">${rj.key_prefix}…</span>` : html`<span class="meta">none sent</span>` },
      { label: "IP", value: html`<span class="mono" style="font-size: 12px">${rj.ip}</span>` },
      { label: "Request id", id: rj.request_id, full: true },
    ]),
    html`<div class="note">${icon("info")}<span>Nothing was sent and no recipients were recorded.</span></div>`,
  ];
}
/** A rejection code as a sentence; the rows show it, the drawer shows both. */
export function explain(reason, fallback = "The request was refused before any send.") {
  const killSwitch = "The kill switch is on; sends are refused with 503 sending_disabled.";
  return { invalid_api_key: "No active key matched the Authorization header.", missing_api_key: "The request carried no Authorization header.", recipient_not_allowed: "A recipient is outside the app’s allow list.", domain_not_granted: "The from address is on a domain this app may not send from.", forbidden_sender: "The from address is on a domain this app may not use, or one that cannot send yet.", app_paused: "The app is paused.", sending_disabled: killSwitch, kill_switch: killSwitch, budget_exceeded: "The app’s daily budget is used up.", daily_quota_exceeded: "The app’s daily budget is used up.", rate_limited: "More requests per minute than the app’s burst allows.", rate_limit_exceeded: "More requests per minute than the app’s burst allows.", validation: "The request body did not validate.", invalid_parameter: "A parameter was not valid.", storage_full: "Ownsend’s database is full; sends wait until retention frees space.", all_recipients_suppressed: "Every recipient is on the suppression list.", invalid_idempotency_key: "The Idempotency-Key was not valid.", invalid_idempotent_request: "The Idempotency-Key was already used with a different body.", concurrent_idempotent_requests: "Another request with the same Idempotency-Key was running.", idempotent_request_rejected: "The earlier request with this Idempotency-Key was refused.", validation_error: "The request body did not validate." }[reason] ?? fallback;
}

async function rejectionPage(ctx) {
  const { data } = await get(`/api/rejections/${ctx.params.id}`);
  const rj = data.rejection;
  return html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Rejected request</h1><span class="row">${chip("attempt", "rejected")}<span class="meta tab">${relTime(rj.at)} · ${absUtc(rj.at)}</span></span></div></div>${panel({ title: "Request", body: rejectionBody(rj) })}</div>`;
}

/* ---------- CSV export (04 §3 columns, 03 §8 formula-prefix escaping). Pure, so it is unit-tested. ---------- */

export const CSV_COLUMNS = ["time", "direction", "id", "app", "domain", "from", "recipients", "subject", "state", "recipient_summary", "cloudflare_message_id"];

/**
 * One CSV field. A leading = + - @ tab or CR would make a spreadsheet evaluate the cell, so it is prefixed with an
 * apostrophe; a field holding a quote, comma or line break is quoted with doubled quotes. Arrays join with ":".
 */
export function csvField(v) {
  let s = v === null || v === undefined ? "" : Array.isArray(v) ? v.join(":") : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /["\n\r,]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A Log row as the export's column values. The domain is the inbound row's domain, or the from address's. */
export function csvRow(r) {
  const from = r.sender ?? r.from ?? null;
  const domain = r.domain ?? (r.direction === "in" ? r.app : from ? String(from).split("@")[1] ?? null : null);
  const recipients = r.recipient ? (r.recipients > 1 ? `${r.recipient} +${r.recipients - 1}` : r.recipient) : null;
  return [r.at, r.direction, r.id, r.direction === "in" ? null : r.app, domain, from, recipients, r.subject, Array.isArray(r.state) ? r.state[1] : r.state, r.summary, r.cf_message_id ?? null];
}

/** Whole document: header line, CRLF rows, UTF-8 text. */
export function toCsv(rows) {
  return [CSV_COLUMNS.join(","), ...rows.map((r) => csvRow(r).map(csvField).join(","))].join("\r\n") + "\r\n";
}

function downloadCsv(csv) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `courier-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
