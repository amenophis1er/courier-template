// Tooltips (glossary style, 05 §20), menus and anchored popovers.
// Tooltip: `title` for native hover plus a visible .tip popover on hover and keyboard focus; Escape closes.
import { html, on } from "./html.js";

let tipEl = null;
let tipFor = null;

function showTip(anchor, textValue) {
  hideTip();
  tipEl = html`<div role="tooltip" class="tip tip-float"></div>`;
  tipEl.textContent = textValue;
  document.body.append(tipEl);
  const r = anchor.getBoundingClientRect();
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  let top = r.bottom + 6, left = r.left;
  if (top + h > window.innerHeight - 8) top = r.top - h - 6;
  if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
  tipEl.style.top = `${top}px`;
  tipEl.style.left = `${left}px`;
  tipFor = anchor;
  anchor.setAttribute("aria-describedby", "tip-live");
  tipEl.id = "tip-live";
}
export function hideTip() {
  if (tipEl) tipEl.remove();
  if (tipFor) tipFor.removeAttribute("aria-describedby");
  tipEl = null; tipFor = null;
}

/** Attach a glossary tooltip to an element: visible on hover and focus, native title as fallback. */
export function tooltip(el, textValue) {
  if (!textValue) return el;
  el.setAttribute("title", textValue);
  // Suppress the native title while the visible tip shows, so the two do not stack.
  const show = () => { el.dataset.title = el.getAttribute("title") ?? textValue; el.removeAttribute("title"); showTip(el, textValue); };
  const hide = () => { if (el.dataset.title !== undefined) { el.setAttribute("title", el.dataset.title); delete el.dataset.title; } if (tipFor === el) hideTip(); };
  on(el, "mouseenter", show);
  on(el, "mouseleave", hide);
  on(el, "focus", show);
  on(el, "blur", hide);
  on(el, "keydown", (e) => { if (e.key === "Escape") hide(); });
  if (!el.hasAttribute("tabindex") && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) el.setAttribute("tabindex", "0");
  return el;
}

/** A focusable term with a dotted underline and a glossary tooltip (Final, Awaiting evidence, as of…). */
export function term(label, definition, cls = "") {
  const el = html`<span class="help-term ${cls}" tabindex="0">${label}</span>`;
  return tooltip(el, definition);
}

let openPop = null;
/**
 * Open a .pop panel anchored under `anchor`. Closes on Escape, outside click, or a second call.
 * `panel` is an Element already carrying its role (menu, listbox, dialog). Returns a close function.
 */
export function popover(anchor, panel, { align = "left", onClose } = {}) {
  closePopover();
  // The panel lives on <body> with fixed coordinates: inside a table cell or a panel with overflow hidden it would be
  // clipped and would stretch the row. Scrolling the page closes it rather than letting it drift.
  panel.classList.add("pop");
  panel.style.visibility = "hidden";
  document.body.append(panel);
  const place = () => {
    const ar = anchor.getBoundingClientRect();
    const w = panel.offsetWidth, h = panel.offsetHeight;
    let top = ar.bottom + 4;
    if (top + h > window.innerHeight - 8 && ar.top - h - 4 >= 8) top = ar.top - h - 4;
    let left = align === "right" ? ar.right - w : ar.left;
    left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - w - 8));
    panel.style.top = `${Math.max(8, top)}px`; panel.style.left = `${left}px`; panel.style.right = "";
    panel.style.visibility = "";
  };
  place();
  anchor.setAttribute("aria-expanded", "true");
  const first = panel.querySelector("input, [tabindex], button, [role=option], [role=menuitem]");
  (first ?? panel).focus?.();
  const dispose = [];
  const close = () => {
    if (openPop !== state) return;
    dispose.forEach((d) => d());
    panel.remove();
    anchor.setAttribute("aria-expanded", "false");
    openPop = null;
    onClose?.();
  };
  const state = { close };
  openPop = state;
  dispose.push(on(document, "keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); anchor.focus(); } }, true));
  dispose.push(on(document, "pointerdown", (e) => { if (!panel.contains(e.target) && !anchor.contains(e.target)) close(); }, true));
  dispose.push(on(window, "resize", place));
  dispose.push(on(document, "scroll", (e) => { if (!panel.contains(e.target)) close(); }, true));
  dispose.push(on(panel, "keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = Array.from(panel.querySelectorAll("[role=option], [role=menuitem], button:not([disabled])"));
    const i = items.indexOf(document.activeElement);
    const n = e.key === "ArrowDown" ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
    items[n]?.focus(); e.preventDefault();
  }));
  return close;
}
export function closePopover() { openPop?.close(); }

/** Row action menu (kebab): items = [{label, onSelect, danger, disabled}]. */
export function menu(anchor, items) {
  const panel = html`<div role="menu" style="width: 220px"></div>`;
  for (const it of items) {
    const b = html`<button type="button" role="menuitem" class="btn btn-ghost menuitem ${it.danger ? "danger" : ""}" disabled=${!!it.disabled}>${it.label}</button>`;
    if (it.title) b.title = it.title;
    b.addEventListener("click", () => { close(); it.onSelect?.(); });
    panel.append(b);
  }
  const close = popover(anchor, panel, { align: "right" });
  return close;
}
