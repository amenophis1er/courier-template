// Small shared pieces: panel, definition list, page tabs, as-of stamp (05 §8), totals block (05 §7), stage rail
// (05 §10), banners (05 §16), interstitials (05 §17), empty sentence.
import { html, q, mount, append } from "./html.js";
import { icon } from "./icons.js";
import { absUtc, relTime, num, isStale, safeHref } from "./format.js";
import { define } from "./glossary.js";
import { tooltip, term } from "./popover.js";
import { copyId, codeBlock } from "./copy.js";

/** Panel with a header row (title, right-side actions) and a body. */
export function panel({ title, right = [], body, id, visible = false, bodyPadding = true }) {
  const el = html`<section class="panel ${visible ? "visible" : ""}"><div class="panel-h"><h2 class="h2">${title}</h2><div class="row"></div></div></section>`;
  if (id) { el.id = id; q(el, "h2").id = `${id}-title`; el.setAttribute("aria-labelledby", `${id}-title`); }
  append(q(el, ".panel-h .row"), right);
  const b = bodyPadding ? html`<div class="panel-b"></div>` : html`<div></div>`;
  append(b, body);
  el.append(b);
  el.body = b;
  el.setBody = (c) => mount(b, c);
  return el;
}

/** Definition list: items [{label, value: Node|string, id?: value → copyId}] */
export function dl(items) {
  const el = html`<dl class="dl"></dl>`;
  for (const it of items) {
    if (it === null || it === undefined) continue;
    el.append(html`<dt>${it.label}</dt>`);
    const dd = html`<dd></dd>`;
    append(dd, it.id ? copyId(it.id, { full: it.full, keep: it.keep }) : (it.value ?? "—"));
    el.append(dd);
  }
  return el;
}

/**
 * Page tabs: [{key, label, href}], selected key. Rendered as links with role=tab (stable sub-routes).
 * `panel` is the element the tabs control: it gets role=tabpanel, an id, and aria-labelledby the selected tab.
 */
let tabsCount = 0;
export function tabs(items, selected, ariaLabel = "Sections", panel = null) {
  const base = `tabs-${++tabsCount}`;
  const el = html`<div role="tablist" class="tabs" aria-label="${ariaLabel}"></div>`;
  for (const t of items) el.append(html`<a href="${t.href}" role="tab" id="${base}-${t.key}" aria-selected="${t.key === selected}" aria-controls="${base}-panel">${t.label}</a>`);
  if (panel) { panel.setAttribute("role", "tabpanel"); panel.id = `${base}-panel`; panel.setAttribute("aria-labelledby", `${base}-${selected}`); }
  return el;
}

/** Key facts strip (ids): [{label, id|value}] */
export function idStrip(items) {
  const el = html`<div class="ids"></div>`;
  for (const it of items) {
    const d = html`<div><span class="meta">${it.label}</span></div>`;
    append(d, it.id ? copyId(it.id, { full: it.full, keep: it.keep ?? 6 }) : it.value);
    el.append(d);
  }
  return el;
}

/**
 * "As of" stamp with refresh. opts: { at (iso|null), onRefresh: async () => void, labels: {refresh: "Refresh"} }
 * States: fresh (< 1 h plain), stale (> 1 h: warning glyph and the word Stale), never fetched, refreshing, failed.
 */
export function asOf({ at, onRefresh, refreshLabel = "Refresh" }) {
  const el = html`<span class="row" role="status"></span>`;
  let busy = false, error = null;
  const render = () => {
    el.replaceChildren();
    const stale = at && isStale(at);
    if (!at) el.append(html`<span class="meta">not fetched yet</span>`);
    else if (stale) el.append(html`<span class="glyph g-warning">${icon("warning")}</span>`, tooltip(html`<span style="color: var(--tone-warning-fg); font-size: 12px; line-height: 16px; font-weight: 500" tabindex="0">Stale · as of ${relTime(at)}</span>`, `${absUtc(at)}. ${define("stale") ? define("as_of") : ""}`));
    else el.append(tooltip(html`<span class="meta" tabindex="0">as of ${relTime(at)}</span>`, `${absUtc(at)}. ${define("as_of")}`));
    if (busy) el.append(html`<span class="skel" style="width: 32px"></span>`, html`<span class="meta">Refreshing…</span>`);
    if (onRefresh) {
      const b = html`<button type="button" class="btn btn-sm ${!at || stale || error ? "" : "btn-ghost"}" disabled=${busy}>${icon("refresh")}${error ? "Retry" : at ? refreshLabel : "Fetch now"}</button>`;
      b.addEventListener("click", async () => {
        busy = true; error = null; render();
        try { await onRefresh(); at = new Date().toISOString(); }
        catch (e) { error = e; }
        busy = false; render();
      });
      el.append(b);
    }
    // The stamp and Retry stay in place; the failure reads beside them.
    if (error) el.append(html`<span class="err">${icon("bad")}<span>Refresh failed. ${error.message ?? ""}</span></span>`);
  };
  render();
  el.setAt = (iso) => { at = iso; render(); };
  return el;
}

/**
 * Totals block (05 §7): two windows (24 h, 30 d). rows: [{label, a, b, hrefA, hrefB, tooltip}]
 */
export function totals(rows, { windows = ["24 h", "30 d"], loading = false } = {}) {
  const el = html`<div></div>`;
  el.append(html`<div class="totals-row meta"><span></span><span class="num">${windows[0]}</span><span class="num">${windows[1]}</span></div>`);
  for (const r of rows) {
    const row = html`<div class="totals-row"><span></span><span class="num"></span><span class="num"></span></div>`;
    const [l, a, b] = row.children;
    l.textContent = r.label;
    if (r.help) tooltip(l, r.help);
    const cell = (c, v, href, failed) => {
      if (loading) { c.append(html`<span class="skel" style="width: 40px; display: inline-block"></span>`); return; }
      if (failed) { c.append(tooltip(html`<span class="meta" tabindex="0">—</span>`, failed)); return; }
      const t = v === null || v === undefined ? "—" : typeof v === "number" ? num(v) : v;
      c.append(href ? html`<a href="${href}" class="tab">${t}</a>` : html`<span class="tab">${t}</span>`);
    };
    cell(a, r.a, r.hrefA, r.failed); cell(b, r.b, r.hrefB, r.failed);
    el.append(row);
  }
  return el;
}

/**
 * Stage rail (05 §10). stages: [{key, name}], state: {current, done:[...], failed: {key, error}}, onResume.
 * horizontal → narrow variant. The failed stage shows the error excerpt and Resume.
 */
export function stageRail(stages, { current, failed, onResume, horizontal = false, label = "Stages" }) {
  const el = html`<ol aria-label="${label}" class="rail panel ${horizontal ? "horizontal" : ""}"></ol>`;
  const idx = current === "end" ? stages.length : stages.findIndex((s) => s.key === current);
  stages.forEach((s, i) => {
    const isFailed = failed && failed.key === s.key;
    const state = isFailed ? "failed" : i < idx ? "done" : i === idx ? "cur" : "later";
    const dot = state === "done" ? html`<span class="dot done">${icon("check", 12)}</span>`
      : state === "failed" ? html`<span class="dot failed">${icon("bad")}</span>`
      : html`<span class="dot ${state === "cur" ? "cur" : ""}">${i + 1}</span>`;
    const li = html`<li><span>${dot}</span><div class="col" style="gap: 2px"><span class="name ${state}"><span>${s.name}</span>${state === "done" ? html`<span class="meta">done</span>` : state === "cur" ? html`<span class="meta">current</span>` : state === "failed" ? html`<span class="meta" style="color: var(--tone-bad-fg)">failed</span>` : ""}</span></div></li>`;
    if (state === "cur" || state === "failed") li.setAttribute("aria-current", "step");
    if (isFailed) {
      const col = q(li, ".col");
      if (failed.error) col.append(html`<span class="err-x">${failed.error}</span>`);
      if (onResume) { const b = html`<button type="button" class="btn btn-sm btn-primary" style="align-self: flex-start">Resume</button>`; b.addEventListener("click", onResume); col.append(b); }
    }
    el.append(li);
    if (horizontal && i < stages.length - 1) el.append(html`<span aria-hidden="true" class="line"></span>`);
  });
  return el;
}

/** Banner (05 §16). kind: "alert"|"kill"|"storage". */
export function banner({ tone, text, link, action, acked, ariaLabel }) {
  const el = html`<div role="status" class="banner banner-${tone} ${acked ? "acked" : ""}"><span class="glyph g-${tone}">${icon(tone)}</span><span class="text"></span></div>`;
  append(q(el, ".text"), text);
  const side = html`<span class="banner-acts"></span>`;
  if (acked) side.append(html`<span class="meta text-2">${acked}</span>`);
  else if (action) side.append(action);
  if (link) side.append(link.external ? html`<a href="${safeHref(link.href)}" target="_blank" rel="noopener noreferrer">${link.label}</a>` : html`<a href="${safeHref(link.href)}">${link.label}</a>`);
  if (side.childNodes.length) el.append(side);
  return el;
}

/** Interstitial frame (05 §17): no navigation; title, lead, then content. */
export function interstitial({ title, lead, body, requestId }) {
  const el = html`<div class="inter"><div class="inter-body"><div class="col" style="gap: 6px"><span class="meta" style="font-weight: 600">Ownsend</span><h2></h2><p class="text-2"></p></div></div></div>`;
  q(el, "h2").textContent = title;
  if (lead) append(q(el, "p"), lead); else q(el, "p").remove();
  append(q(el, ".inter-body"), body);
  if (requestId) q(el, ".inter-body").append(html`<span class="meta">Request id <span class="mono">${requestId}</span></span>`);
  return el;
}

/** Empty state: one sentence and the action that creates it. */
export function emptyState(text, action) {
  const el = html`<div class="tbl-empty"><span>${text}</span></div>`;
  if (action) el.append(action);
  return el;
}

export { term, codeBlock, copyId };
