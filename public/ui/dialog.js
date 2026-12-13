// Dialogs (05 §13 confirmation, §11 key reveal, and plain form dialogs).
// role=dialog, aria-modal, labelled by its heading, focus trapped, Escape closes, focus restored on close.
import { html, q, mount, append } from "./html.js";
import { icon } from "./icons.js";
import { copyText, copyWithFeedback, codeBlock } from "./copy.js";
import { chip } from "./chip.js";
import { absUtc } from "./format.js";
import { ApiError } from "../api.js";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let dialogCount = 0;
// Open dialogs, bottom to top. Only the topmost one reacts to Escape and traps Tab: every dialog listens on
// `document`, and stopPropagation does not stop other listeners on the same node.
const stack = [];

/**
 * Open a modal. opts: { title, width: "narrow"|"wide", body: Node|Node[], footer: Node[], onClose, closable=true }.
 * Returns { el, close(result), body, footer, setBusy(bool) } and a promise `done` that resolves with the close result.
 */
export function openDialog({ title, width = "", body, footer = [], onClose, closable = true, label }) {
  const id = `dlg-${++dialogCount}`;
  const layer = html`<div class="scrim-layer"></div>`;
  const dlg = html`<div role="dialog" aria-modal="true" aria-labelledby="${id}-t" class="dlg ${width}">
    <div class="dlg-h"><h2 id="${id}-t"></h2>${closable ? html`<button type="button" class="btn btn-ghost btn-icon close" aria-label="Close">${icon("close")}</button>` : ""}</div>
    <div class="dlg-b"></div>
    <div class="dlg-f"></div>
  </div>`;
  q(dlg, "h2").textContent = title;
  if (label) dlg.setAttribute("aria-label", label);
  const bodyEl = q(dlg, ".dlg-b"), footEl = q(dlg, ".dlg-f");
  append(bodyEl, body);
  append(footEl, footer);
  if (!footer.length) footEl.remove();
  layer.append(dlg);
  const previous = document.activeElement;
  document.body.append(layer);
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  let closed = false;
  let busyNow = false; // while an action runs, Esc, the backdrop and × do not close: the action would carry on unseen
  const close = (result) => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    const at = stack.indexOf(api);
    if (at >= 0) stack.splice(at, 1);
    layer.remove();
    previous?.focus?.();
    onClose?.(result);
    resolve(result);
  };
  // Handlers go through `api.close` so a caller (key reveal) can wrap the close with a confirmation.
  const api = { close };
  const onKey = (e) => {
    if (stack[stack.length - 1] !== api) return; // a dialog above this one owns the keyboard
    if (e.key === "Escape") { e.stopPropagation(); if (closable && !busyNow) api.close(undefined); return; }
    if (e.key === "Tab") {
      const items = Array.from(dlg.querySelectorAll(FOCUSABLE));
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };
  document.addEventListener("keydown", onKey, true);
  layer.addEventListener("pointerdown", (e) => { if (e.target === layer && closable && !busyNow) api.close(undefined); });
  dlg.querySelector(".close")?.addEventListener("click", () => { if (!busyNow) api.close(undefined); });
  // Initial focus: the first field, else the first non-destructive button, else the dialog.
  const firstField = dlg.querySelector("input:not([type=hidden]):not([readonly]), textarea, select");
  const target = firstField ?? dlg.querySelector(".dlg-f .btn:not(.btn-danger):not(.btn-primary)") ?? dlg.querySelector(FOCUSABLE) ?? dlg;
  if (!firstField) dlg.setAttribute("tabindex", "-1");
  target.focus();
  const setBusy = (busy, label) => {
    busyNow = busy;
    const x = dlg.querySelector(".dlg-h .close"); if (x) x.disabled = busy;
    for (const b of dlg.querySelectorAll(".dlg-f .btn")) b.disabled = busy || b.dataset.keepDisabled === "1";
    const primary = dlg.querySelector(".dlg-f .btn-danger, .dlg-f .btn-primary");
    if (primary) {
      if (busy) { primary.dataset.label = primary.textContent; primary.textContent = label ?? `${primary.textContent}…`; primary.setAttribute("aria-busy", "true"); }
      else { if (primary.dataset.label) primary.textContent = primary.dataset.label; primary.removeAttribute("aria-busy"); }
    }
  };
  Object.assign(api, { el: dlg, layer, body: bodyEl, footer: footEl, done, setBusy });
  stack.push(api);
  return api;
}

/** One-button error dialog for actions that have no panel of their own to show the failure in (menu items, links). */
export function errorDialog(err, title = "That did not work") {
  const close = html`<button type="button" class="btn">Close</button>`;
  const d = openDialog({ title, body: errorBox(err), footer: [close] });
  close.addEventListener("click", () => d.close());
  return d.done;
}

/** Inline error block for dialogs that stay open on failure (shows the request id when present). */
export function errorBox(err) {
  const msg = err instanceof ApiError ? err.message : (err?.message ?? String(err));
  const rid = err instanceof ApiError && err.requestId ? err.requestId : null;
  return html`<div role="alert" class="errbox">${icon("bad")}<span>${msg}${rid ? html`<span> Request id <span class="mono">${rid}</span></span>` : ""}</span></div>`;
}

/**
 * Confirmation dialog (05 §13), parameterised:
 * { title, consequences: (string|Node)[], verb, danger=true, compare: {columns:[a,b], rows:[{label,a,b,differs}], note},
 *   phrase: "the recipient has re-consented", reason: {label, help, required, value}, loading: Promise<consequences>,
 *   onConfirm: async ({reason}) => void }   // throw to stay open with the error
 * Resolves true when confirmed and the action succeeded, false otherwise.
 */
export function confirm(opts) {
  const list = html`<ul class="list"></ul>`;
  const fill = (items) => mount(list, items.map((c) => html`<li>${c}</li>`));
  if (opts.consequences) fill(opts.consequences);
  const body = [list];
  if (opts.compare) body.push(compareTable(opts.compare), opts.compare.note ? html`<span class="meta">${opts.compare.note}</span>` : null);
  let phraseInput = null, reasonInput = null;
  if (opts.phrase) {
    const lab = html`<label class="lab"><span class="l">Type “${opts.phrase}”</span><input class="inp" autocomplete="off"><span class="err hidden">${icon("bad")}<span>The phrase does not match. Type it exactly.</span></span></label>`;
    phraseInput = q(lab, "input");
    body.push(lab);
  }
  if (opts.reason) {
    const lab = html`<label class="lab"><span class="l">${opts.reason.label ?? "Reason"}</span><textarea class="inp"></textarea>${opts.reason.help ? html`<span class="help">${opts.reason.help}</span>` : ""}</label>`;
    reasonInput = q(lab, "textarea");
    if (opts.reason.value) reasonInput.value = opts.reason.value;
    body.push(lab);
  }
  const errSlot = html`<div class="hidden"></div>`;
  body.push(errSlot);
  const cancel = html`<button type="button" class="btn">${opts.cancelLabel ?? "Cancel"}</button>`;
  const go = html`<button type="button" class="btn ${opts.danger === false ? "btn-primary" : "btn-danger"}">${opts.verb}</button>`;
  const d = openDialog({ title: opts.title, width: opts.compare ? "wide" : "", body, footer: [cancel, go] });
  cancel.addEventListener("click", () => d.close(false));
  const validate = () => {
    let ok = true;
    if (phraseInput) {
      const match = phraseInput.value.trim() === opts.phrase;
      ok = ok && match;
      const err = phraseInput.parentElement.querySelector(".err");
      const touched = phraseInput.value.length > 0;
      err.classList.toggle("hidden", match || !touched);
      phraseInput.classList.toggle("invalid", !match && touched);
      phraseInput.setAttribute("aria-invalid", String(!match && touched));
    }
    if (reasonInput && opts.reason.required !== false) ok = ok && reasonInput.value.trim().length > 0;
    if (loading || running) ok = false;
    go.disabled = !ok;
    go.dataset.keepDisabled = ok ? "0" : "1";
  };
  let loading = !!opts.loading, running = false; // running: onConfirm in flight, so the action cannot start twice
  if (loading) {
    fill(opts.loadingConsequences ?? [html`<span class="row">Loading what this affects <span class="skel" style="width: 64px"></span></span>`]);
    opts.loading.then((items) => { loading = false; fill(items); validate(); }, (e) => { loading = false; mount(errSlot, errorBox(e)); errSlot.classList.remove("hidden"); validate(); });
  }
  phraseInput?.addEventListener("input", validate);
  reasonInput?.addEventListener("input", validate);
  validate();
  go.addEventListener("click", async () => {
    if (running) return;
    running = true;
    errSlot.classList.add("hidden");
    d.setBusy(true, opts.busyLabel);
    try {
      await opts.onConfirm?.({ reason: reasonInput?.value.trim() });
      d.close(true);
    } catch (e) {
      running = false;
      d.setBusy(false);
      go.disabled = false;
      mount(errSlot, errorBox(e));
      errSlot.classList.remove("hidden");
      go.textContent = opts.retryLabel ?? "Try again";
    }
  });
  return d.done.then((r) => r === true);
}

export function compareTable({ columns, rows }) {
  const t = html`<table class="cmp"><thead><tr><th scope="col"></th><th scope="col">${columns[0]}</th><th scope="col">${columns[1]}</th><th style="width: 64px"></th></tr></thead><tbody></tbody></table>`;
  const tb = q(t, "tbody");
  for (const r of rows) {
    tb.append(html`<tr><td>${r.label}</td><td class="mono">${r.a}</td><td class="mono">${r.b}</td><td>${r.differs ? html`<span class="tag">differs</span>` : ""}</td></tr>`);
  }
  return t;
}

/**
 * Key reveal (04 §4.4, 05 §11). opts: { title, warning, label, secret, curl?: {origin, from, to}, mcp?: {origin}, retiring?: {retire_at}, appName }.
 * Done is enabled after Copy or the checkbox; closing otherwise asks "Close without storing the key?".
 */
export function keyReveal(opts) {
  const input = html`<input class="inp mono" readonly aria-label="${opts.label}" style="font-size: 12px; border-style: solid">`;
  input.value = opts.secret;
  const copyBtn = html`<button type="button" class="btn" style="height: 36px">${icon("copy")}Copy</button>`;
  const status = html`<span class="meta hidden" role="status" style="color: var(--tone-good-fg)">Copied to the clipboard.</span>`;
  const clipErr = html`<span class="err hidden">${icon("warning")}<span>The clipboard is not available here. The key is selected: press Ctrl+C or ⌘C.</span></span>`;
  const check = html`<label class="check"><input type="checkbox"><span class="box" aria-hidden="true">${icon("check", 12)}</span><span>I have stored it</span></label>`;
  const done = html`<button type="button" class="btn btn-primary" disabled>Done</button>`;
  let copied = false;
  const update = () => { done.disabled = !(copied || q(check, "input").checked); };
  copyBtn.addEventListener("click", async () => {
    const ok = await copyText(opts.secret);
    if (ok) {
      copied = true;
      copyBtn.replaceChildren(html`<span class="glyph">${icon("check")}</span>`, document.createTextNode("Copied"));
      status.classList.remove("hidden");
      clipErr.classList.add("hidden");
    } else {
      input.focus(); input.select();
      input.style.background = "var(--c-accent-bg)";
      copyBtn.disabled = true;
      clipErr.classList.remove("hidden");
    }
    update();
  });
  check.addEventListener("change", update);
  const body = [
    html`<div class="warnbox">${icon("warning")}<span>${opts.warning}</span></div>`,
    html`<label class="lab"><span class="l">${opts.label}</span><span class="row">${input}${copyBtn}</span>${status}${clipErr}</label>`,
  ];
  if (opts.retiring) {
    body.push(html`<div class="row-between" style="padding: 8px 10px; border-radius: 4px; background: var(--c-surface-2)"><span>Previous secret</span><span class="row">${chip("key", "grace", { label: "Retiring", noGlossary: true })}<span class="meta tab">retires ${absUtc(opts.retiring.retire_at, { seconds: false })}</span></span></div>`);
  }
  body.push(check);
  if (opts.mcp) {
    const cmd = `claude mcp add --transport http ownsend-owner ${opts.mcp.origin}/mcp/owner \\\n  --header "Authorization: Bearer ${opts.secret}"`;
    body.push(html`<div class="lab"><span class="l">Connect Claude Code</span>${codeBlock(cmd)}<span class="help">Any MCP client that sends a bearer header works the same way.</span></div>`);
  }
  if (opts.curl) {
    const c = opts.curl;
    const cmd = `curl ${c.origin}/api/emails \\\n  -H "Authorization: Bearer ${opts.secret}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"from": "${c.from}", "to": "${c.to}", "subject": "Ownsend test", "text": "It works."}'`;
    body.push(html`<div class="lab"><span class="l">Try it</span>${codeBlock(cmd)}<span class="help">There are SDKs for <a href="https://ownsend.dev/docs/sdks/typescript/" target="_blank" rel="noopener" data-ext>TypeScript</a> and <a href="https://ownsend.dev/docs/sdks/go/" target="_blank" rel="noopener" data-ext>Go</a>, and every field is in the <a href="https://ownsend.dev/docs/api/send/" target="_blank" rel="noopener" data-ext>API reference</a>. Lost a key? Create a new one; this one cannot be recovered.</span></div>`);
  }
  const d = openDialog({ title: opts.title, width: "wide", body, footer: [done] });
  done.addEventListener("click", () => d.close(true));
  // Intercept closes that happen without copy or check. The promise resolves true (Done) or false (closed anyway),
  // never undefined: while the confirmation is open, Escape, the scrim and the close button only reach the
  // confirmation, which returns to the key.
  const origClose = d.close;
  let confirming = null;
  d.close = (result) => {
    if (result === true || copied || q(check, "input").checked) return origClose(result === true);
    if (confirming) return; // the confirmation dialog is on top; it decides
    const back = html`<button type="button" class="btn">Back to the key</button>`;
    const anyway = html`<button type="button" class="btn btn-danger">Close anyway</button>`;
    const c = openDialog({ title: "Close without storing the key?", width: "narrow", footer: [back, anyway],
      body: html`<p>You have not copied the key or confirmed that you stored it. Once closed, <span class="mono">${opts.secret.slice(0, 16)}…</span> cannot be shown again${opts.appName ? html`<span>; to send from ${opts.appName} you would create a new key</span>` : ""}.</p>`,
      onClose: (r) => { confirming = null; if (r === true) origClose(false); else input.focus(); } });
    confirming = c;
    back.addEventListener("click", () => c.close(false));
    anyway.addEventListener("click", () => c.close(true));
  };
  input.addEventListener("focus", () => input.select());
  return d.done.then((r) => r === true);
}

/** Simple form dialog: returns { dialog, form } with a submit button wired to onSubmit (throw to stay open). */
export function formDialog({ title, width, fields, submitLabel, onSubmit, hint }) {
  const form = html`<form class="stack" novalidate></form>`;
  append(form, fields);
  if (hint) form.append(html`<span class="help">${hint}</span>`);
  const errSlot = html`<div class="hidden"></div>`;
  form.append(errSlot);
  const cancel = html`<button type="button" class="btn">Cancel</button>`;
  const go = html`<button type="submit" class="btn btn-primary" form="">${submitLabel}</button>`;
  const d = openDialog({ title, width, body: form, footer: [cancel, go] });
  form.id = `${d.el.id || "f"}-${Date.now()}`;
  go.setAttribute("form", form.id);
  cancel.addEventListener("click", () => d.close(false));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errSlot.classList.add("hidden");
    d.setBusy(true);
    try { const r = await onSubmit(form); d.close(r ?? true); }
    catch (err) { d.setBusy(false); mount(errSlot, errorBox(err)); errSlot.classList.remove("hidden"); }
  });
  return { dialog: d, form, done: d.done };
}
