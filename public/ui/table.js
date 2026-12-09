// Table (05 §5): toolbar, header, rows, footer with Load more; states loading (8 skeleton rows), loading more
// (skeleton bar in the footer), empty (no filter / with filter), error (inline bar, rows stay), partial.
import { html, q, mount, append } from "./html.js";
import { icon } from "./icons.js";
import { ApiError } from "../api.js";

/**
 * Build a table.
 * columns: [{ key, label, num, cls, narrowHide, width }]
 * opts: { dense, fixed, caption, toolbar: {title, count, right: Node[]}, empty: {text, action: Node}, emptyFiltered: {onClear} }
 * Returns { el, setRows(rows, {arrive}), appendRows(rows), setLoading(), setError(err, retry), setFooter({loaded, more, onMore, loadingMore}), tbody }.
 * Each row is produced by `renderRow(item) → <tr>`.
 */
export function table({ columns, renderRow, dense = false, fixed = false, toolbar, caption, empty, emptyFiltered }) {
  const panel = html`<div class="panel"></div>`;
  let tb = null;
  if (toolbar) {
    tb = html`<div class="toolbar"><div class="toolbar-l"><span class="h2">${toolbar.title}</span><span class="meta tab count"></span></div><div class="toolbar-r"></div></div>`;
    if (toolbar.count !== undefined) q(tb, ".count").textContent = toolbar.count;
    append(q(tb, ".toolbar-r"), toolbar.right ?? []);
    if (toolbar.left) append(q(tb, ".toolbar-l"), toolbar.left);
    panel.append(tb);
  }
  const errSlot = html`<div class="hidden"></div>`;
  panel.append(errSlot);
  const tableEl = html`<table class="tbl ${dense ? "dense" : ""} ${fixed ? "fixed" : ""}"><thead><tr></tr></thead><tbody></tbody></table>`;
  if (caption) tableEl.prepend(html`<caption class="sr-only">${caption}</caption>`);
  const hr = q(tableEl, "thead tr");
  if (fixed) {
    const cg = html`<colgroup></colgroup>`;
    for (const c of columns) cg.append(html`<col class="${c.narrowHide ? "narrow-hide" : ""}" style="${c.width ? `width: ${c.width}` : ""}">`);
    tableEl.prepend(cg);
  }
  for (const c of columns) hr.append(html`<th scope="col" class="${c.num ? "num" : ""} ${c.narrowHide ? "narrow-hide" : ""} ${c.cls ?? ""}">${c.label ?? ""}</th>`);
  const scroll = html`<div class="tbl-scroll"></div>`;
  scroll.append(tableEl);
  panel.append(scroll);
  const tbody = q(tableEl, "tbody");
  const stateSlot = html`<div class="hidden"></div>`;
  panel.append(stateSlot);
  const foot = html`<div class="tbl-foot hidden"><span class="meta tab loaded"></span><span class="row"></span></div>`;
  panel.append(foot);

  const api = {
    el: panel, tbody, toolbar: tb,
    setCount(text) { if (tb) q(tb, ".count").textContent = text; },
    setLoading(n = 8) {
      errSlot.classList.add("hidden");
      stateSlot.classList.add("hidden");
      tbody.replaceChildren();
      for (let i = 0; i < n; i++) {
        const tr = html`<tr aria-hidden="true"><td colspan="${columns.length}" style="padding: 0"><div class="skel-row" style="border-bottom: 0"><span class="skel" style="width: 80px"></span><span class="skel" style="width: ${120 + ((i * 37) % 80)}px"></span><span class="skel" style="width: 200px"></span><span class="skel" style="width: 120px"></span></div></td></tr>`;
        tbody.append(tr);
      }
      panel.setAttribute("aria-busy", "true");
    },
    setRows(rows, { arrive = false, filtered = false } = {}) {
      panel.removeAttribute("aria-busy");
      errSlot.classList.add("hidden");
      tbody.replaceChildren();
      if (!rows.length) {
        const box = filtered && emptyFiltered
          ? html`<div class="tbl-empty"><span>Nothing matches these filters.</span><button type="button" class="btn">Clear filters</button></div>`
          : html`<div class="tbl-empty"><span>${empty?.text ?? "Nothing here yet."}</span></div>`;
        if (filtered && emptyFiltered) q(box, "button").addEventListener("click", emptyFiltered.onClear);
        else if (empty?.action) box.append(empty.action);
        mount(stateSlot, box);
        stateSlot.classList.remove("hidden");
        foot.classList.add("hidden");
        return;
      }
      stateSlot.classList.add("hidden");
      api.appendRows(rows, { arrive });
    },
    appendRows(rows, { arrive = true } = {}) {
      for (const r of rows) {
        const tr = renderRow(r);
        if (arrive) tr.classList.add("arrive");
        rowChips(tr);
        tbody.append(tr);
      }
    },
    setError(err, retry) {
      panel.removeAttribute("aria-busy");
      const rid = err instanceof ApiError ? err.requestId : null;
      const bar = html`<div role="alert" class="tbl-error"><span class="glyph g-bad">${icon("bad")}</span><span class="grow">${err?.message ?? "Could not load."} ${rid ? html`<span class="meta text-2">Request id <span class="mono">${rid}</span></span>` : ""}</span>${retry ? html`<button type="button" class="btn btn-sm">Retry</button>` : ""}</div>`;
      bar.querySelector("button")?.addEventListener("click", retry);
      mount(errSlot, bar);
      errSlot.classList.remove("hidden");
      // Skeleton rows must not stay under an error.
      if (tbody.querySelector("[aria-hidden]")) tbody.replaceChildren();
    },
    setFooter({ loaded, more, onMore, loadingMore = false, label }) {
      foot.classList.remove("hidden");
      q(foot, ".loaded").textContent = label ?? (more ? `${loaded} of more` : `${loaded} total`);
      const right = q(foot, ".row");
      right.replaceChildren();
      if (loadingMore) right.append(html`<span class="skel" style="width: 96px"></span>`, html`<span class="meta">Loading more…</span>`);
      else if (more) { const b = html`<button type="button" class="btn">Load more</button>`; b.addEventListener("click", onMore); right.append(b); }
    },
    hideFooter() { foot.classList.add("hidden"); },
  };
  return api;
}

/**
 * Glossary chips in a row are not tab stops of their own (a 50-row Log would add 50 stops). They become focusable
 * while focus is inside the row (its link or action), so the keyboard still reaches the definition.
 */
function rowChips(tr) {
  const chips = Array.from(tr.querySelectorAll('.chip[tabindex="0"]'));
  if (!chips.length) return;
  const set = (v) => { for (const c of chips) c.setAttribute("tabindex", v); };
  set("-1");
  tr.addEventListener("focusin", () => set("0"));
  tr.addEventListener("focusout", (e) => { if (!tr.contains(e.relatedTarget)) set("-1"); });
}

/** Panel-level error (05 §5 partial state): one panel fails while others render. */
export function panelError(err, retry) {
  const rid = err instanceof ApiError ? err.requestId : null;
  const el = html`<div role="alert" class="panel-error"><span class="row"><span class="glyph g-bad">${icon("bad")}</span>This panel could not load.</span>${err?.message ? html`<span class="meta text-2">${err.message}</span>` : ""}${rid ? html`<span class="meta">Request id <span class="mono">${rid}</span></span>` : ""}${retry ? html`<button type="button" class="btn btn-sm">Retry</button>` : ""}</div>`;
  el.querySelector("button")?.addEventListener("click", retry);
  return el;
}

/** Skeleton lines for a panel body. */
export function skeleton(lines = 3) {
  const el = html`<div class="stack-sm" aria-busy="true" style="padding: 16px"></div>`;
  for (let i = 0; i < lines; i++) el.append(html`<span class="skel" style="width: ${40 + ((i * 23) % 50)}%"></span>`);
  return el;
}

/** Kebab button for a row's action menu. */
export function kebab(label, onOpen, size = 32) {
  const b = html`<button type="button" class="btn btn-ghost btn-icon ${size === 28 ? "btn-28" : ""}" aria-label="${label}" aria-haspopup="menu" aria-expanded="false">${icon("kebab")}</button>`;
  b.addEventListener("click", () => onOpen(b));
  return b;
}
