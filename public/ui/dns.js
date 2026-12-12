// Comparison table for DNS records (05 §9): policy line, Record · Required · Existing · Action (· Verification),
// per-row notes (MX bounce-subdomain note, differing SPF/DMARC note, DMARC p=reject explanation with the p=none
// radio when no _dmarc exists), footer "Add N records". Values wrap and are never truncated.
import { html, q, append } from "./html.js";
import { icon, toneGlyph } from "./icons.js";
import { chip } from "./chip.js";
import { absUtc } from "./format.js";
import { copyWithFeedback } from "./copy.js";
import { radioGroup } from "./forms.js";
import { explainDnsReason } from "./reasons.js";

const ACTION = {
  add: { tone: "progress", label: "Add" },
  identical: { tone: "good", label: "Leave unchanged, identical" },
  differs: { tone: "warning", label: "Leave unchanged, differs" },
  added: { tone: "good", label: "Added by Ownsend" },
  failed: { tone: "bad", label: "Failed to add" },
};

/**
 * records: [{ type, name, value, priority?, existing: string|null, action: "add"|"identical"|"differs"|"added"|"failed",
 *             error?, verification?: {status: "ready"|"pending"|"failed", reason?, drift_since?} }]
 * opts: { domain, postAdd, dmarcChoice: "reject"|"none"|null (null hides the radio), onDmarcChange, onAdd, onResume }
 */
export function dnsTable(records, opts) {
  const { domain, postAdd = false } = opts;
  const el = html`<div class="panel"></div>`;
  el.append(html`<div class="policy">Ownsend adds records only under <span class="mono">cf-bounce.${domain}</span>, <span class="mono">cf-bounce._domainkey</span> and <span class="mono">_dmarc</span>; it never changes existing SPF, DMARC or MX records, except the DMARC record Cloudflare adds with the sending domain, which it sets to <span class="mono">p=none</span> when you choose that.</div>`);
  const t = html`<table class="dns"><colgroup><col style="width: 170px"><col><col><col style="width: 170px">${postAdd ? html`<col style="width: 190px">` : ""}</colgroup><thead><tr><th scope="col">Record</th><th scope="col">Required</th><th scope="col">Existing</th><th scope="col">Action</th>${postAdd ? html`<th scope="col">Verification</th>` : ""}</tr></thead><tbody></tbody></table>`;
  const tb = q(t, "tbody");
  const mx = records.filter((r) => r.type === "MX");
  let mxNoteDone = false;
  const noDmarc = records.find((r) => r.name.startsWith("_dmarc.") && !r.existing);
  records.forEach((r) => {
    const a = ACTION[r.action] ?? ACTION.add;
    const notes = [];
    if (r.type === "MX" && !mxNoteDone && mx.indexOf(r) === mx.length - 1) {
      mxNoteDone = true;
      notes.push(note("info", html`<span>${mx.length === 1 ? "The MX record applies" : `The ${COUNT[mx.length] ?? mx.length} MX records apply`} only to the bounce subdomain <span class="mono">cf-bounce.${domain}</span>. Mail sent to <span class="mono">${domain}</span> itself keeps its current routing.</span>`));
    }
    if (r.action === "differs") notes.push(note("warning", html`<span>The existing ${r.name.startsWith("_dmarc") ? "DMARC" : "SPF"} record differs from the required one, so this record may fail verification and the domain stays Pending. Ownsend leaves it unchanged; edit it in Cloudflare DNS.</span>`));
    if (r === noDmarc && opts.dmarcChoice !== undefined && !postAdd) {
      const rg = radioGroup({ name: "dmarc", legend: `DMARC policy for ${domain}`, value: opts.dmarcChoice ?? "reject", onChange: opts.onDmarcChange, options: [
        { value: "reject", label: html`<span><span class="mono">p=reject</span>, as Cloudflare suggests</span>` },
        { value: "none", label: html`<span>Add with <span class="mono">p=none</span> instead</span>` },
      ] });
      notes.push(note("info", [html`<span>No <span class="mono">_dmarc</span> record exists. With <span class="mono">p=reject</span>, receivers reject all unauthenticated mail that claims to be from <span class="mono">${domain}</span>, not only Ownsend’s.</span>`, rg]));
    }
    if (r.action === "failed" && r.error) notes.push(note("bad", html`<span>Could not add this record. Cloudflare: <span class="mono">${r.error}</span></span>`));
    const tr = html`<tr class="rec ${notes.length ? "has-note" : ""}">
      <td data-label="Record"><div class="col" style="gap: 2px"><span class="rec-type">${r.type}</span><span class="rec-name">${breakAtDots(r.name)}</span></div></td>
      <td data-label="Required">${valueCell(r)}</td>
      <td data-label="Existing" class="${sameValue(r) ? "same" : ""}">${!r.existing ? html`<span class="meta">none</span>` : sameValue(r) ? html`<span class="meta">same as required</span>` : html`<div class="row" style="align-items: flex-start; gap: 6px"><span class="val">${r.existing}</span></div>`}</td>
      <td data-label="Action"><span class="action">${toneGlyph(a.tone, { top: true })}<span>${a.label}</span></span></td>
    </tr>`;
    if (postAdd) {
      const v = r.verification;
      const cell = html`<td data-label="Verification"><div class="col" style="gap: 4px; align-items: flex-start"></div></td>`;
      const col = q(cell, "div");
      if (v) {
        col.append(chip("dns", v.status));
        if (v.reason) col.append(html`<span class="meta wrap">${explainDnsReason(v.reason)}</span>`);
        if (v.drift_since) col.append(html`<span class="meta wrap">Verified until ${absUtc(v.drift_since, { seconds: false })}</span>`);
      } else col.append(html`<span class="meta">—</span>`);
      tr.append(cell);
    }
    tb.append(tr);
    for (const n of notes) tb.append(html`<tr class="note-row"><td></td><td colspan="${postAdd ? 4 : 3}">${n}</td></tr>`);
  });
  // Phones show this table as cards (display: block), which some screen readers take as "not a table": say it is one.
  t.setAttribute("role", "table");
  for (const g of t.querySelectorAll("thead, tbody")) g.setAttribute("role", "rowgroup");
  for (const tr of t.querySelectorAll("tr")) tr.setAttribute("role", "row");
  for (const th of t.querySelectorAll("th")) th.setAttribute("role", "columnheader");
  for (const td of t.querySelectorAll("td")) td.setAttribute("role", "cell");
  el.append(t);
  const toAdd = records.filter((r) => r.action === "add").length;
  const failed = records.filter((r) => r.action === "failed").length;
  const unchanged = records.filter((r) => r.action === "identical" || r.action === "differs").length;
  if (!postAdd) {
    const foot = html`<div class="row-between" style="padding: 12px 16px"><span class="meta">${toAdd} ${toAdd === 1 ? "record" : "records"} to add${unchanged ? ` · ${unchanged} left unchanged` : ""}${failed ? ` · ${failed} failed` : ""}</span></div>`;
    if (failed && opts.onResume) { const b = html`<button type="button" class="btn btn-primary">Resume: retry ${failed} ${failed === 1 ? "record" : "records"}</button>`; b.addEventListener("click", opts.onResume); foot.append(b); }
    else if (toAdd && opts.onAdd) { const b = html`<button type="button" class="btn btn-primary">Add ${toAdd} ${toAdd === 1 ? "record" : "records"}</button>`; b.addEventListener("click", () => opts.onAdd(b)); foot.append(b); }
    el.append(foot);
  }
  return el;
}

const COUNT = { 2: "two", 3: "three", 4: "four", 5: "five" };

/** Host names break after a dot, never inside a label (exa / mple.net). */
function breakAtDots(name) {
  const parts = String(name).split(".");
  return parts.map((p, i) => (i < parts.length - 1 ? [p + ".", html`<wbr>`] : p)).flat();
}

/** Existing repeats Required word for word when the record matches (the server compared them): say so instead. */
const sameValue = (r) => (r.action === "identical" || r.action === "added") && String(r.existing ?? "").replace(/\s+/g, " ").trim() === String(r.value ?? "").replace(/\s+/g, " ").trim();

function valueCell(r) {
  const copy = html`<button type="button" class="btn btn-ghost btn-icon btn-xs" aria-label="Copy value">${icon("copy")}</button>`;
  copy.addEventListener("click", () => copyWithFeedback(copy, r.value));
  const v = html`<div class="row" style="align-items: flex-start; gap: 6px"><span class="val">${r.value}</span>${copy}</div>`;
  if (r.priority === undefined || r.priority === null) return v;
  // Narrow column: the value wraps below the priority instead of being squeezed to a character per line.
  v.style.flex = "1 1 16ch"; v.style.minWidth = "min(16ch, 100%)";
  return html`<div class="row" style="align-items: baseline; flex-wrap: wrap; row-gap: 2px"><span class="meta tab" style="white-space: nowrap">priority ${r.priority}</span>${v}</div>`;
}

function note(tone, content) {
  const glyph = tone === "info" ? html`<span class="glyph-top" style="color: var(--c-text-meta)">${icon("info")}</span>` : toneGlyph(tone, { top: true });
  const el = html`<div class="note">${glyph}<div class="col" style="gap: 8px"></div></div>`;
  append(q(el, ".col"), content);
  return el;
}
