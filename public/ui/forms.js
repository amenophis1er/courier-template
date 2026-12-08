// Forms (05 §18): text, password, number with unit, select (listbox popover), multi-select with search,
// segmented control, toggle with effect sentence, checkbox, radio group, textarea. Labels are nouns; help is one
// sentence; validation messages say what to change and the field is named.
import { html, q, mount } from "./html.js";
import { icon } from "./icons.js";
import { popover } from "./popover.js";

let fid = 0;
const nextId = () => `f${++fid}`;

/** Wrap a control in a label with optional help and an error slot. Returns { el, control, setError(msg|null) }. */
export function field({ label, control, help, id = nextId(), block = false, required = false }) {
  const wrap = block ? html`<div class="lab"></div>` : html`<label class="lab" for="${id}"></label>`;
  const l = html`<span class="l">${label}${required ? "" : ""}</span>`;
  wrap.append(l, control);
  if (!block && !control.id) control.id = id;
  if (help) wrap.append(html`<span class="help">${help}</span>`);
  const err = html`<span class="err hidden">${icon("bad")}<span></span></span>`;
  wrap.append(err);
  return {
    el: wrap, control,
    setError(msg) {
      const target = control.matches("input, textarea, select") ? control : control.querySelector("input, textarea");
      if (msg) { q(err, "span").textContent = msg; err.classList.remove("hidden"); target?.classList.add("invalid"); target?.setAttribute("aria-invalid", "true"); }
      else { err.classList.add("hidden"); target?.classList.remove("invalid"); target?.removeAttribute("aria-invalid"); }
    },
  };
}

export function input({ type = "text", value = "", placeholder = "", mono = false, readonly = false, disabled = false, name, autocomplete = "off", width } = {}) {
  const el = html`<input class="inp ${mono ? "mono" : ""}" type="${type}" placeholder="${placeholder}" autocomplete="${autocomplete}" readonly=${readonly} disabled=${disabled}>`;
  if (mono) el.style.fontSize = "12px";
  if (name) el.name = name;
  if (width) el.style.width = width;
  el.value = value ?? "";
  return el;
}

/** Number input with a unit beside it. Returns the wrapper; .control is the input. */
export function numberWithUnit({ value, unit, min, max, placeholder = "", width = "96px" }) {
  const inp = html`<input class="inp tab" type="number" inputmode="numeric" placeholder="${placeholder}">`;
  if (min !== undefined) inp.min = String(min);
  if (max !== undefined) inp.max = String(max);
  inp.style.width = width;
  inp.value = value ?? "";
  const el = html`<span class="unit">${inp}<span class="meta">${unit}</span></span>`;
  el.control = inp;
  return el;
}

export function textarea({ value = "", mono = false, rows = 3, placeholder = "" } = {}) {
  const el = html`<textarea class="inp ${mono ? "mono" : ""}" rows="${rows}" placeholder="${placeholder}"></textarea>`;
  if (mono) el.style.fontSize = "12px";
  el.value = value;
  return el;
}

/**
 * Select rendered as a button opening a listbox. options: [{value, label, meta, disabled}]. Returns the button with
 * .value and an onchange callback through opts.onChange.
 */
export function select({ options, value, placeholder = "Choose…", onChange, mono = false, ariaLabel }) {
  const btn = html`<button type="button" class="inp select" aria-haspopup="listbox" aria-expanded="false"><span class="${mono ? "mono" : ""}" style="${mono ? "font-size: 12px" : ""}"></span>${icon("down")}</button>`;
  if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
  const label = q(btn, "span");
  const render = () => {
    const o = options.find((x) => x.value === btn.value);
    label.textContent = o ? o.label : placeholder;
    label.classList.toggle("meta", !o);
  };
  btn.value = value ?? "";
  render();
  btn.addEventListener("rerender", render);
  btn.addEventListener("click", () => {
    const panel = html`<div role="listbox" class="listbox" tabindex="-1"></div>`;
    panel.style.setProperty("--anchor-w", `${btn.getBoundingClientRect().width}px`);
    for (const o of options) {
      const opt = html`<button type="button" role="option" class="option" aria-selected="${o.value === btn.value}" disabled=${!!o.disabled}><span>${o.label}</span>${o.meta ? html`<span class="mono meta key">${o.meta}</span>` : ""}</button>`;
      opt.addEventListener("click", () => { btn.value = o.value; render(); close(); onChange?.(o.value); btn.focus(); });
      panel.append(opt);
    }
    const close = popover(btn, panel);
  });
  btn.setOptions = (next) => { options = next; render(); };
  return btn;
}

/**
 * Multi-select with search (sender grants). options: [{value, label}]; values: string[]. Returns wrapper with
 * .values and opts.onChange(values).
 */
export function multiSelect({ options, values = [], placeholder = "Search", onChange, ariaLabel }) {
  const wrap = html`<div class="inp multi" role="group" aria-label="${ariaLabel ?? placeholder}"><input type="text" placeholder="${placeholder}" aria-label="${placeholder}" autocomplete="off"></div>`;
  const search = q(wrap, "input");
  wrap.values = [...values];
  const render = () => {
    for (const c of wrap.querySelectorAll(".chip")) c.remove();
    for (const v of wrap.values) {
      const o = options.find((x) => x.value === v);
      const c = html`<button type="button" class="chip chip-filter" aria-label="Remove ${o?.label ?? v}"><span>${o?.label ?? v}</span>${icon("close", 12)}</button>`;
      c.addEventListener("click", () => { wrap.values = wrap.values.filter((x) => x !== v); render(); onChange?.(wrap.values); });
      wrap.insertBefore(c, search);
    }
  };
  render();
  const open = () => {
    const needle = search.value.trim().toLowerCase();
    const avail = options.filter((o) => !wrap.values.includes(o.value) && (!needle || o.label.toLowerCase().includes(needle)));
    const panel = html`<div role="listbox" class="listbox" tabindex="-1"></div>`;
    if (!avail.length) panel.append(html`<div class="meta" style="padding: 6px 8px">${needle ? "No match." : "Nothing left to add."}</div>`);
    for (const o of avail) {
      const opt = html`<button type="button" role="option" class="option" aria-selected="false" disabled=${!!o.disabled}><span>${o.label}</span>${o.meta ? html`<span class="mono meta key">${o.meta}</span>` : ""}</button>`;
      opt.addEventListener("click", () => { wrap.values.push(o.value); search.value = ""; render(); close(); onChange?.(wrap.values); search.focus(); });
      panel.append(opt);
    }
    const close = popover(search, panel, { onClose: () => {} });
    search.focus();
  };
  search.addEventListener("focus", open);
  search.addEventListener("input", open);
  search.addEventListener("keydown", (e) => {
    if (e.key === "Backspace" && !search.value && wrap.values.length) { wrap.values.pop(); render(); onChange?.(wrap.values); }
  });
  return wrap;
}

/** Segmented control: options [{value, label, disabled, title}], role radiogroup or group with aria-pressed. */
export function segmented({ options, value, onChange, ariaLabel, radio = true, large = false }) {
  const el = html`<div role="${radio ? "radiogroup" : "group"}" class="seg ${large ? "lg" : ""}" aria-label="${ariaLabel ?? ""}"></div>`;
  el.value = value;
  const render = () => {
    el.replaceChildren();
    for (const o of options) {
      const b = radio
        ? html`<button type="button" role="radio" aria-checked="${o.value === el.value}" disabled=${!!o.disabled}>${o.label}</button>`
        : html`<button type="button" aria-pressed="${o.value === el.value}" disabled=${!!o.disabled}>${o.label}</button>`;
      if (o.title) b.title = o.title;
      b.addEventListener("click", () => { if (el.value === o.value) return; el.value = o.value; render(); onChange?.(o.value); });
      el.append(b);
    }
  };
  render();
  el.setValue = (v) => { el.value = v; render(); };
  return el;
}

/** Toggle (role=switch) with its state word and an effect sentence. Returns wrapper; .control is the button. */
export function toggle({ label, checked = false, help, onChange, disabled = false, ariaLabel }) {
  const btn = html`<button type="button" role="switch" class="switch" aria-checked="${checked}" aria-label="${ariaLabel ?? label}" disabled=${disabled}></button>`;
  const word = html`<span class="meta">${checked ? "On" : "Off"}</span>`;
  const el = html`<div class="lab"><span class="row">${btn}<span>${label}</span>${word}</span>${help ? html`<span class="help">${help}</span>` : ""}</div>`;
  btn.addEventListener("click", () => {
    const next = btn.getAttribute("aria-checked") !== "true";
    const r = onChange?.(next);
    // onChange may veto by returning false (e.g. the kill switch asks for a reason first).
    if (r === false) return;
    el.setChecked(next);
  });
  el.setChecked = (v) => { btn.setAttribute("aria-checked", String(v)); word.textContent = v ? "On" : "Off"; };
  el.control = btn;
  return el;
}

export function checkbox({ label, checked = false, disabled = false, onChange, help }) {
  const el = html`<label class="check"><input type="checkbox" checked=${checked} disabled=${disabled}><span class="box" aria-hidden="true">${icon("check", 12)}</span><span>${label}</span></label>`;
  const inp = q(el, "input");
  inp.addEventListener("change", () => onChange?.(inp.checked));
  el.input = inp;
  if (help) {
    const wrap = html`<div class="col" style="gap: 2px">${el}<span class="help" style="padding-left: 24px">${help}</span></div>`;
    wrap.input = inp;
    wrap.setHelp = (t) => { q(wrap, ".help").textContent = t; };
    return wrap;
  }
  return el;
}

export function radioGroup({ name, legend, options, value, onChange }) {
  const fs = html`<fieldset style="border: 0; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px"><legend class="lbl" style="padding: 0; margin-bottom: 6px; color: var(--c-text)">${legend}</legend></fieldset>`;
  fs.value = value;
  for (const o of options) {
    const lab = html`<label class="radio"><input type="radio" name="${name}" checked=${o.value === value}><span>${o.label}</span></label>`;
    q(lab, "input").addEventListener("change", () => { fs.value = o.value; onChange?.(o.value); });
    fs.append(lab);
  }
  return fs;
}

/** Validation helpers shared by forms. */
export const isEmail = (s) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(String(s).trim());
export const isHttpsUrl = (s) => { try { const u = new URL(s); return u.protocol === "https:" && !u.username && !u.password && !/^(\d+\.){3}\d+$/.test(u.hostname) && u.hostname !== "localhost"; } catch { return false; } };
