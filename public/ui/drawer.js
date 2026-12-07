// Drawer (05 §15): quick inspection beside a list. On narrow widths the caller navigates to the full page
// instead (see app.js isNarrow); here the drawer is always the side panel.
// History: a drawer opened with an `id` puts `?open=<id>` in the URL (pushState), so Back closes it and a deep link
// reopens it. The router handles the popstate: when only `open` changed it closes or reopens the drawer instead of
// re-rendering the screen (app.js route()).
import { html, q, append } from "./html.js";
import { icon } from "./icons.js";

let current = null;

const OPEN = "open";
function urlWithOpen(id) {
  const u = new URL(location.href);
  if (id) u.searchParams.set(OPEN, id); else u.searchParams.delete(OPEN);
  return u.pathname + u.search + u.hash;
}
export const openParam = () => new URL(location.href).searchParams.get(OPEN);

/**
 * Open a drawer. opts: { id?, title, chip?: Node, subtitle?, body: Node|Node[], footer?: Node[], onClose }.
 * Returns { el, body, close }.
 */
export function openDrawer({ id, title, chip, subtitle, body, footer = [], onClose, label }) {
  closeDrawer(true);
  const layer = html`<div class="drawer-layer"></div>`;
  const aside = html`<aside role="dialog" aria-label="${label ?? title}" class="drawer">
    <div class="drawer-h"><div class="col min0" style="gap: 6px"><h2></h2></div><button type="button" class="btn btn-ghost btn-icon close" aria-label="Close">${icon("close")}</button></div>
    <div class="drawer-b"></div>
    <div class="drawer-f"></div>
  </aside>`;
  q(aside, "h2").textContent = title;
  const head = q(aside, ".drawer-h .col");
  if (chip) head.append(chip);
  if (subtitle) head.append(html`<span class="meta">${subtitle}</span>`);
  append(q(aside, ".drawer-b"), body);
  append(q(aside, ".drawer-f"), footer);
  if (!footer.length) q(aside, ".drawer-f").remove();
  layer.append(aside);
  const previous = document.activeElement;
  document.body.append(layer);
  // History entry for the open item, unless the URL already names it (deep link or Forward).
  let pushed = false;
  if (id && openParam() !== id) {
    // One history entry for "a drawer is open": a drawer opened over another replaces it, so Close (Back) returns to
    // the list instead of unstacking every drawer opened before.
    history[openParam() ? "replaceState" : "pushState"]({ open: id }, "", urlWithOpen(id));
    pushed = true;
  }
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey);
  /** silent: called by the router after the URL already changed (Back); do not touch history again. */
  const close = (silent = false) => {
    if (current !== state) return;
    document.removeEventListener("keydown", onKey);
    layer.remove();
    current = null;
    previous?.focus?.();
    if (id && silent !== true && openParam() === id) {
      if (pushed) history.back(); else history.replaceState(null, "", urlWithOpen(null));
    }
    onClose?.();
  };
  const state = { el: aside, body: q(aside, ".drawer-b"), close, layer, id };
  current = state;
  q(aside, ".close").addEventListener("click", () => close());
  q(aside, ".close").focus();
  return state;
}
export function closeDrawer(silent = false) { current?.close(silent); }
export const drawerOpen = () => !!current;
export const drawerId = () => current?.id ?? null;
