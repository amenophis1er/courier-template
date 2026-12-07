// Filter bar (05 §6): direction segmented control, multi-select dropdowns with search, date range with presets and
// UTC bounds, typed search, removable chips echoing the parsed query, Export CSV, Clear all. Compact variant for
// Deliveries, Suppressions and Alerts: one dropdown per facet. URL sync is the screen's job (it owns the state).
import { html, q, mount } from "./html.js";
import { icon, toneGlyph } from "./icons.js";
import { toneOf, filterChip } from "./chip.js";
import { readable, absUtc } from "./format.js";
import { popover } from "./popover.js";
import { segmented } from "./forms.js";

/**
 * Dropdown filter button with a multi-select listbox.
 * { label, options: [{value, label, meta, tone?: [vocab]}], values, onChange, disabled, disabledReason, search }
 */
export function filterDropdown({ label, options, values = [], onChange, disabled = false, disabledReason, search = true, vocab, single = false }) {
  const btn = html`<button type="button" class="btn filterbtn" aria-haspopup="listbox" aria-expanded="false" disabled=${disabled}><span>${label}</span><span class="val"></span>${icon("down")}</button>`;
  if (disabled && disabledReason) btn.title = disabledReason;
  const val = q(btn, ".val");
  const renderVal = () => {
    if (!values.length) { val.textContent = ""; val.classList.add("hidden"); return; }
    val.classList.remove("hidden");
    val.textContent = values.length === 1 ? (options.find((o) => o.value === values[0])?.label ?? values[0]) : String(values.length);
  };
  renderVal();
  btn.addEventListener("click", () => {
    const panel = html`<div role="listbox" aria-multiselectable="${!single}" aria-label="${label}" class="listbox" tabindex="-1"></div>`;
    let needle = "";
    const list = html`<div></div>`;
    if (search && options.length > 6) {
      const f = html`<label class="field" style="margin-bottom: 6px">${icon("search")}<input type="text" aria-label="Filter ${label.toLowerCase()}" placeholder="Filter"></label>`;
      q(f, "input").addEventListener("input", (e) => { needle = e.target.value.toLowerCase(); renderList(); });
      panel.append(f);
    }
    panel.append(list);
    const renderList = () => {
      list.replaceChildren();
      for (const o of options) {
        if (needle && !o.label.toLowerCase().includes(needle)) continue;
        const on = values.includes(o.value);
        const opt = html`<button type="button" role="option" class="option" aria-selected="${on}"><span class="box">${icon("check", 10)}</span>${vocab && toneOf(vocab, o.value) && !o.noGlyph ? toneGlyph(toneOf(vocab, o.value)) : ""}<span>${o.label}</span>${o.meta ? html`<span class="mono meta key">${o.meta}</span>` : ""}</button>`;
        opt.addEventListener("click", () => {
          if (single) { values = on ? [] : [o.value]; close(); }
          else values = on ? values.filter((v) => v !== o.value) : [...values, o.value];
          renderVal(); renderList(); onChange(values);
        });
        list.append(opt);
      }
    };
    renderList();
    const close = popover(btn, panel);
  });
  btn.setValues = (v) => { values = v; renderVal(); };
  return btn;
}

export const RANGE_PRESETS = [["1h", "Last 1 h", 3600e3], ["24h", "Last 24 h", 86400e3], ["7d", "Last 7 d", 7 * 86400e3], ["30d", "Last 30 d", 30 * 86400e3], ["90d", "Last 90 d", 90 * 86400e3]];

/** Resolve a range {preset|from,to} into UTC bounds. */
export function rangeBounds(range, now = Date.now()) {
  if (range.preset && range.preset !== "custom") {
    const p = RANGE_PRESETS.find((x) => x[0] === range.preset) ?? RANGE_PRESETS[1];
    return { from: new Date(now - p[2]).toISOString(), to: new Date(now).toISOString(), label: p[1] };
  }
  return { from: range.from, to: range.to, label: "Custom" };
}

/** Date range control: button with the preset label + the UTC bounds beside it; popover with presets and a custom range. */
export function dateRange({ range, onChange }) {
  const wrap = html`<div class="row" style="display: inline-flex"><button type="button" class="btn" aria-haspopup="dialog" aria-expanded="false" style="font-weight: 400">${icon("calendar")}<span class="lbl-r"></span>${icon("down")}</button><span class="meta mono tab bounds"></span></div>`;
  const btn = q(wrap, "button");
  const render = () => {
    const b = rangeBounds(range);
    q(wrap, ".lbl-r").textContent = b.label;
    q(wrap, ".bounds").textContent = `${absUtc(b.from, { seconds: false }).replace(" UTC", "")} → ${absUtc(b.to, { seconds: false })}`;
  };
  render();
  btn.addEventListener("click", () => {
    const b = rangeBounds(range);
    const panel = html`<div role="dialog" aria-label="Date range" class="daterange"><div class="presets"></div><div class="col" style="gap: 10px"><span class="lbl">Custom range, UTC</span><label class="col" style="gap: 4px"><span class="meta">From</span><input class="inp mono from" style="font-size: 12px" placeholder="YYYY-MM-DD HH:MM"></label><label class="col" style="gap: 4px"><span class="meta">To</span><input class="inp mono to" style="font-size: 12px" placeholder="YYYY-MM-DD HH:MM"></label><span class="err hidden">${icon("bad")}<span>Use YYYY-MM-DD HH:MM, with From before To.</span></span><button type="button" class="btn apply" style="align-self: flex-start">Apply custom range</button></div></div>`;
    const presets = q(panel, ".presets");
    for (const [key, label] of [...RANGE_PRESETS.map((p) => [p[0], p[1]]), ["custom", "Custom"]]) {
      const on = (range.preset ?? "24h") === key;
      const pb = html`<button type="button" aria-pressed="${on}" class="btn ${on ? "" : "btn-ghost"}" style="${on ? "" : "color: var(--c-text)"}">${label}</button>`;
      pb.addEventListener("click", () => { if (key === "custom") { q(panel, ".from").focus(); return; } range = { preset: key }; render(); close(); onChange(range); });
      presets.append(pb);
    }
    q(panel, ".from").value = absUtc(b.from, { seconds: false }).replace(" UTC", "");
    q(panel, ".to").value = absUtc(b.to, { seconds: false }).replace(" UTC", "");
    q(panel, ".apply").addEventListener("click", () => {
      const parse = (s) => { const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(s.trim()); return m ? new Date(`${m[1]}T${m[2]}:00Z`) : null; };
      const f = parse(q(panel, ".from").value), t = parse(q(panel, ".to").value);
      if (!f || !t || f >= t) { q(panel, ".err").classList.remove("hidden"); return; }
      range = { preset: "custom", from: f.toISOString(), to: t.toISOString() };
      render(); close(); onChange(range);
    });
    const close = popover(btn, panel);
  });
  wrap.setRange = (r) => { range = r; render(); };
  return wrap;
}

export const SEARCH_TYPES = [
  ["recipient", "Recipient address", "Exact address", "Recipient = "],
  ["sender", "Sender", "Exact address", "Sender = "],
  ["courier_id", "Courier id", "em_, in_ or rj_ id", "Courier id = "],
  ["message_id", "Message id", "Cloudflare or RFC Message-ID", "Message id = "],
  ["subject", "Subject", "Starts with", "Subject starts with "],
];

/** Typed search: type selector button + input. onSubmit({type, value}). */
export function typedSearch({ type = "recipient", value = "", onSubmit }) {
  const def = () => SEARCH_TYPES.find((t) => t[0] === type) ?? SEARCH_TYPES[0];
  const wrap = html`<div style="display: inline-flex; height: 32px; flex: 1 1 260px; min-width: 260px"><button type="button" class="btn joined filterbtn" aria-haspopup="menu" aria-expanded="false"><span class="t"></span>${icon("down")}</button><label class="field search joined"><span class="glyph" style="color: var(--c-text-meta)">${icon("search")}</span><span class="sr-only">Search value</span><input type="search" autocomplete="off"></label></div>`;
  const tbtn = q(wrap, "button"), inp = q(wrap, "input");
  const render = () => { q(tbtn, ".t").textContent = def()[1]; inp.placeholder = def()[2]; };
  render();
  inp.value = value;
  tbtn.addEventListener("click", () => {
    const panel = html`<div role="menu" style="width: 240px"></div>`;
    for (const t of SEARCH_TYPES) {
      const b = html`<button type="button" role="menuitem" class="btn btn-ghost menuitem">${t[1]}</button>`;
      b.addEventListener("click", () => { type = t[0]; render(); close(); inp.focus(); });
      panel.append(b);
    }
    const close = popover(tbtn, panel);
  });
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); onSubmit({ type, value: inp.value.trim() }); } });
  wrap.focus = () => inp.focus();
  wrap.input = inp;
  wrap.set = (t, v) => { type = t ?? type; inp.value = v ?? ""; render(); };
  return wrap;
}

export { segmented, filterChip, readable };
