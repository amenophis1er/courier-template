// Tiny templating: a tagged template that escapes every interpolated value by default.
// Values may be: string/number (escaped text), null/undefined/false (nothing), Node (inserted as-is),
// arrays of those, or Raw (trusted markup from this codebase only, never from data).
//
//   const el = html`<div class="x">${userText}</div>`;   // returns the first Element
//   const frag = frag`<li>${a}</li><li>${b}</li>`;        // returns a DocumentFragment
//
// Never put a Node or Raw inside an attribute value; only strings go there.
// Boolean attributes: write the attribute unquoted with a boolean value, `disabled=${cond}`; true renders
// `disabled=""`, false/null/undefined drops the attribute. Never interpolate attribute fragments (`${cond ? "disabled" : ""}`).

export class Raw { constructor(s) { this.s = String(s); } }
export const raw = (s) => new Raw(s);

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

function build(strings, values) {
  const nodes = [];
  let out = "";
  for (let i = 0; i < strings.length; i++) {
    const s = strings[i];
    if (i >= values.length) { out += s; break; }
    const v = values[i];
    // `name=${bool}` in attribute position: a boolean attribute, present or absent.
    const attr = /\s([A-Za-z][\w-]*)=$/.exec(s);
    if (attr && (typeof v === "boolean" || v === null || v === undefined)) { out += v === true ? `${s}""` : s.slice(0, attr.index); continue; }
    // `aria-selected="${bool}"`: a quoted boolean is the words true/false (ARIA states), not an empty string.
    if (typeof v === "boolean" && /=["']$/.test(s)) { out += s + String(v); continue; }
    out += s + part(v, nodes);
  }
  const tpl = document.createElement("template");
  tpl.innerHTML = out;
  if (nodes.length) {
    const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_COMMENT);
    const slots = [];
    let c;
    while ((c = walker.nextNode())) if (/^h:\d+$/.test(c.data)) slots.push(c);
    for (const slot of slots) slot.replaceWith(nodes[Number(slot.data.slice(2))]);
  }
  return tpl.content;
}

function part(v, nodes) {
  if (v === null || v === undefined || v === false || v === "") return "";
  if (v instanceof Raw) return v.s;
  if (v instanceof Node) { nodes.push(v); return `<!--h:${nodes.length - 1}-->`; }
  if (Array.isArray(v)) return v.map((x) => part(x, nodes)).join("");
  return escape(v);
}

/** First element of the template. */
export function html(strings, ...values) {
  const f = build(strings, values);
  const el = f.firstElementChild;
  if (!el) throw new Error("html`` needs one root element");
  return el;
}

/** Whole template as a fragment (several roots or text). */
export function frag(strings, ...values) { return build(strings, values); }

/** Replace the children of `el` with `content` (Node, array, string). */
export function mount(el, content) {
  el.replaceChildren();
  append(el, content);
  return el;
}

export function append(el, content) {
  if (content === null || content === undefined || content === false) return el;
  if (Array.isArray(content)) { for (const c of content) append(el, c); return el; }
  if (content instanceof Node) el.append(content);
  else el.append(document.createTextNode(String(content)));
  return el;
}

/** querySelector shorthand that throws when the selector misses (templates are static, so a miss is a bug). */
export function q(root, sel) {
  const el = root.querySelector(sel);
  if (!el) throw new Error(`missing ${sel}`);
  return el;
}
export const qa = (root, sel) => Array.from(root.querySelectorAll(sel));

/** addEventListener that returns a disposer. */
export function on(el, type, handler, opts) {
  el.addEventListener(type, handler, opts);
  return () => el.removeEventListener(type, handler, opts);
}

/** Text node helper for places where a string must become a Node (e.g. inside arrays mixing nodes). */
export const text = (s) => document.createTextNode(String(s));

/** Plural helper: n("key", 1) → "1 key", n("key", 2) → "2 keys". */
export function count(word, n, plural = word + "s") {
  return `${fmtInt(n)} ${n === 1 ? word : plural}`;
}
const fmtInt = (n) => Number(n).toLocaleString("en-US");
