// Code block and copyable id (05 §19). Copy feedback for 2 s; the icon becomes a check.
import { html, q } from "./html.js";
import { icon } from "./icons.js";
import { middle } from "./format.js";
import { tooltip } from "./popover.js";

/** Write to the clipboard; resolves false when the clipboard is unavailable (the caller shows the select-all hint). */
export async function copyText(value) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true; }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = value; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.append(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

/** Swap a copy button into its "copied" state for 2 s. Returns whether the copy succeeded. */
export async function copyWithFeedback(button, value, status) {
  const ok = await copyText(value);
  if (!ok) return false;
  const before = button.innerHTML;
  button.classList.add("is-copied");
  button.replaceChildren(html`<span class="glyph">${icon("check")}</span>`);
  if (status) { status.textContent = "Copied"; status.classList.remove("hidden"); }
  setTimeout(() => { button.classList.remove("is-copied"); button.innerHTML = before; if (status) status.classList.add("hidden"); }, 2000);
  return true;
}

/** Inline copyable id, truncated in the middle with the full value on hover. */
export function copyId(value, { keep = 6, full = false, label } = {}) {
  if (value === null || value === undefined || value === "") return html`<span class="meta">—</span>`;
  const shown = full ? value : middle(value, keep);
  const el = html`<span class="id"><span class="mono" title="${value}">${shown}</span><button type="button" class="btn btn-ghost btn-icon btn-xs" aria-label="Copy ${label ?? value}">${icon("copy")}</button><span class="meta copied hidden" role="status"></span></span>`;
  const b = q(el, "button");
  if (!full) tooltip(q(el, ".mono"), value);
  b.addEventListener("click", () => copyWithFeedback(b, value, q(el, ".copied")));
  return el;
}

/** Code block with a copy button and an optional language label. Wraps, never scrolls sideways. */
export function codeBlock(code, { lang } = {}) {
  const el = html`<div class="codewrap ${lang ? "labelled" : ""}">${lang ? html`<span class="meta lang">${lang}</span>` : ""}<pre class="code">${code}</pre><span class="meta copied hidden" role="status"></span><button type="button" class="btn btn-ghost btn-icon copy" aria-label="Copy">${icon("copy")}</button></div>`;
  const b = q(el, ".copy");
  b.addEventListener("click", () => copyWithFeedback(b, code, q(el, ".copied")));
  return el;
}
