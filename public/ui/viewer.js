// Sandboxed HTML viewer (05 §12): tab bar HTML / Text / Raw headers, iframe with sandbox and the CSP from the spec
// (default-src 'none'; img-src data:), "remote images blocked" notice, and the body availability states.
import { html, q, mount } from "./html.js";
import { icon } from "./icons.js";
import { absUtc, bytes, safeHref } from "./format.js";

const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";
// The CSP meta inside srcdoc enforces the policy in browsers that ignore the csp attribute.
const srcdoc = (h) => `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><base target="_blank"></head><body>${h}</body></html>`;
let viewerCount = 0;

/**
 * body: { state: "retained"|"not_retained"|"expired"|"removed_guard"|"missing"|"too_large"|"raw_only"|"not_stored",
 *         html?, text?, headers?, expires_at?, size_bytes?, app?: {name, href}, download_href?, request_id? }
 * kind: "outbound" | "inbound"
 */
export function viewer(initialBody, { kind = "outbound", onRetry, initial } = {}) {
  let body = initialBody;
  let hasHtml = !!body.html, hasText = !!body.text;
  let frame = null; // the HTML pane's iframe while it is shown
  let tab = initial ?? (hasHtml ? "html" : hasText ? "text" : "html");
  const base = `viewer-${++viewerCount}`;
  const el = html`<div class="panel"><div role="tablist" aria-label="Body" class="tabs" style="padding: 0 4px"></div><div class="vbody" role="tabpanel" id="${base}-panel"></div></div>`;
  const list = q(el, "[role=tablist]");
  const content = q(el, ".vbody");
  const tabsDef = [["html", "HTML"], ["text", "Text"], ["headers", "Raw headers"]];
  const render = () => {
    list.replaceChildren();
    for (const [k, label] of tabsDef) {
      const b = html`<button type="button" role="tab" id="${base}-${k}" aria-selected="${k === tab}" aria-controls="${base}-panel">${label}</button>`;
      b.addEventListener("click", () => { tab = k; render(); });
      list.append(b);
    }
    content.setAttribute("aria-labelledby", `${base}-${tab}`);
    frame = null;
    mount(content, renderBody());
  };
  const renderBody = () => {
    if (tab === "headers") {
      return body.headers ? html`<pre class="code" style="border: 0; border-radius: 0">${body.headers}</pre>` : state("No raw headers stored", kind === "inbound" ? "Headers are kept with the stored message." : "Ownsend stores the submitted headers, not the wire headers; see the Message panel.");
    }
    if (body.state && body.state !== "retained") return availability();
    if (tab === "html") {
      if (!hasHtml) return state("No HTML part", hasText ? "This message has a text body only." : "This message has no body.");
      frame = html`<iframe class="viewer-frame" sandbox="" csp="${CSP}" referrerpolicy="no-referrer" title="Message body, sandboxed"></iframe>`;
      frame.srcdoc = srcdoc(body.html);
      return html`<div><div class="viewer-notice"><span class="glyph" style="color: var(--c-text-meta)">${icon("info")}</span><span class="meta text-2">Remote images blocked. Shown in a sandboxed frame.</span></div>${frame}</div>`;
    }
    if (!hasText) return state("No text part", "This message has an HTML body only.");
    return html`<div class="viewer-text">${body.text}</div>`;
  };
  const availability = () => {
    switch (body.state) {
      case "not_retained": return state("Body not retained", html`<span>${body.app?.name ?? "This app"} does not keep bodies. Turn on body retention in App detail › Sending to keep new ones for up to 7 days.</span>`, body.app?.href ? html`<div><a href="${safeHref(body.app.href)}">App detail › Sending</a></div>` : null);
      case "expired": return state(`Body expired at ${absUtc(body.expires_at, { seconds: false })}`, "Bodies are kept for at most 7 days.");
      case "removed_guard": return state("Body removed by the storage guard", "The database passed 8 GB, so Ownsend stopped keeping bodies until retention freed space.");
      case "missing": {
        const s = html`<div role="alert" class="viewer-state"><span class="row" style="font-weight: 500"><span class="glyph g-bad">${icon("bad")}</span>Body should exist but was not found in storage</span>${body.request_id ? html`<span class="meta">Request id <span class="mono">${body.request_id}</span></span>` : ""}${onRetry ? html`<button type="button" class="btn btn-sm" style="align-self: flex-start">Retry</button>` : ""}</div>`;
        s.querySelector("button")?.addEventListener("click", onRetry);
        return s;
      }
      case "too_large": return state(`Body too large to show here (${bytes(body.size_bytes)})`, "Download it to read it.", body.download_href ? html`<div><a class="btn btn-sm" href="${safeHref(body.download_href)}">${icon("download")}Download .html</a></div>` : null);
      case "raw_only": return state("Raw message only, no parsed content", "The raw message is stored; Ownsend could not parse its body.", body.download_href ? html`<div><a class="btn btn-sm" href="${safeHref(body.download_href)}">${icon("download")}Download raw .eml</a></div>` : null);
      case "not_stored": return state("Not stored", body.reason ?? "This message was not stored, so Ownsend kept only its metadata.");
      default: return state("No body", "");
    }
  };
  const state = (title, meta, extra) => {
    const s = html`<div class="viewer-state"><span style="font-weight: 500">${title}</span><span class="meta text-2"></span></div>`;
    mount(q(s, ".meta"), meta);
    if (extra) s.append(extra);
    return s;
  };
  render();
  /** New content, same viewer: the tab stays, and a shown HTML frame only swaps its document (no rebuild, no jump). */
  el.update = (next) => {
    const sameShape = frame && tab === "html" && !!next.html && (next.state ?? "retained") === "retained" && (body.state ?? "retained") === "retained";
    body = next; hasHtml = !!next.html; hasText = !!next.text;
    // A new frame node, not a new srcdoc on the same one: Chrome and Safari add a history entry per srcdoc change,
    // so Back would step through every refresh before leaving the page.
    if (sameShape) { const f = frame.cloneNode(); f.srcdoc = srcdoc(next.html); frame.replaceWith(f); frame = f; } else render();
  };
  return el;
}
