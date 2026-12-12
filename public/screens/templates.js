// Templates: the list, and the editor with a live preview, declared variables, versions and a test send.
// Live: GET/POST /api/templates, GET/PATCH/DELETE /api/templates/:id, POST …/publish, …/duplicate, …/test,
// GET …/versions, POST /api/templates/preview.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get, post, patch, del } from "../api.js";
import { tag } from "../ui/chip.js";
import { table, kebab } from "../ui/table.js";
import { menu } from "../ui/popover.js";
import { relTime, absUtc } from "../ui/format.js";
import { panel } from "../ui/bits.js";
import { field, input, textarea, select, segmented } from "../ui/forms.js";
import { formDialog, confirm, errorDialog } from "../ui/dialog.js";
import { viewer } from "../ui/viewer.js";
import { codeBlock } from "../ui/copy.js";

export const title = (ctx) => (ctx.params.id ? "Template" : "Templates");

export async function render(ctx) {
  return ctx.params.id ? editor(ctx, ctx.params.id) : list(ctx);
}

const statusTag = (t) => (t.status === "published" ? tag(t.version ? `Published · v${t.version}` : "Published", { strong: true }) : tag("Draft"));

async function newTemplate(ctx) {
  const name = field({ label: "Name", control: input({ placeholder: "Order confirmation" }), help: "Shown in the dashboard and the Log." });
  const { done } = formDialog({
    title: "New template", submitLabel: "Create draft", fields: [name.el],
    hint: "A template starts as a draft. Apps can send it once you publish it.",
    onSubmit: async () => {
      const n = name.control.value.trim();
      if (!n) { name.setError("Enter a name."); throw new Error("Fix the field marked above."); }
      const { data } = await post("/api/templates", { name: n, html: "<p>Hello {{{NAME}}},</p>\n<p></p>", variables: [{ key: "NAME", type: "string", fallback_value: "there" }] });
      return data;
    },
  });
  const t = await done;
  if (t && t.id) ctx.navigate(`/templates/${t.id}`);
}

async function removeTemplate(t) {
  return confirm({ title: `Delete ${t.name}?`, verb: "Delete template",
    consequences: ["Apps that send it get a 422 from then on.", t.alias ? `Its alias ${t.alias} becomes free.` : null, "Emails already sent keep naming it in the Log."].filter(Boolean),
    onConfirm: async () => { await del(`/api/templates/${t.id}`); } });
}

async function list(ctx) {
  ctx.setCrumbs([{ label: "Templates" }]);
  const page = html`<div class="stack"><div class="page-head"><div class="col"><h1 class="page">Templates</h1><span class="meta">Apps send a published template with <span class="mono">template: { id, variables }</span>, as on Resend.</span></div></div></div>`;
  const newBtn = html`<button type="button" class="btn btn-primary">${icon("plus")}New template</button>`;
  newBtn.addEventListener("click", () => newTemplate(ctx));
  const t = table({
    columns: [{ label: "Name" }, { label: "Alias" }, { label: "Status" }, { label: "Updated", narrowHide: true }, { label: "", cls: "actions" }],
    toolbar: { title: "Templates", right: [newBtn] },
    empty: { text: "Templates you create appear here. Write one once, then send it from any app with only the values that change." },
    renderRow: (r) => {
      const href = `/app/templates/${r.id}`;
      const tr = html`<tr>
        <td><a class="rowlink" href="${href}">${r.name}</a></td>
        <td>${r.alias ? html`<span class="mono" style="font-size: 12px">${r.alias}</span>` : html`<span class="meta">none</span>`}</td>
        <td><span class="row" style="gap: 6px">${statusTag(r)}${r.has_unpublished_versions ? html`<span class="meta">unpublished changes</span>` : ""}</span></td>
        <td class="narrow-hide"><span class="meta" title="${absUtc(r.updated_at)}">${relTime(r.updated_at)}</span></td>
        <td class="actions"></td></tr>`;
      q(tr, ".actions").append(kebab(`Actions for ${r.name}`, (b) => menu(b, [
        { label: "Open", onSelect: () => ctx.navigate(`/templates/${r.id}`) },
        { label: "Duplicate", onSelect: async () => { try { const { data } = await post(`/api/templates/${r.id}/duplicate`); ctx.navigate(`/templates/${data.id}`); } catch (e) { errorDialog(e); } } },
        { label: "Delete", danger: true, onSelect: async () => { if (await removeTemplate(r)) load(); } },
      ]), 28));
      return tr;
    },
  });
  page.append(t.el);
  async function load() {
    t.setLoading(4);
    try { const { data } = await get("/api/templates?limit=100"); t.setCount(`${data.data.length}`); t.setRows(data.data); }
    catch (e) { t.setError(e, load); }
  }
  await load();
  return page;
}

/** One row of the variables table; .read() gives {key, type, fallback_value} or throws with a message. */
function varRow(v, onChange, onRemove) {
  const key = input({ value: v.key ?? "", mono: true, placeholder: "PRODUCT" });
  const type = select({ options: [{ value: "string", label: "Text" }, { value: "number", label: "Number" }], value: v.type ?? "string", ariaLabel: "Type", onChange });
  const fb = input({ value: v.fallback_value ?? "", placeholder: "none: required" });
  const rm = html`<button type="button" class="btn btn-sm btn-ghost" aria-label="Remove variable">${icon("close")}</button>`;
  const el = html`<div class="tpl-var">${key}${type}${fb}${rm}</div>`;
  key.setAttribute("aria-label", "Variable name"); fb.setAttribute("aria-label", "Fallback value");
  for (const i of [key, fb]) i.addEventListener("input", onChange);
  rm.addEventListener("click", () => { el.remove(); onRemove(); });
  el.read = () => {
    const k = key.value.trim(), f = fb.value;
    const out = { key: k, type: type.value };
    if (f !== "") out.fallback_value = type.value === "number" ? Number(f) : f;
    return out;
  };
  return el;
}

async function editor(ctx, id) {
  let t;
  try { ({ data: t } = await get(`/api/templates/${encodeURIComponent(id)}`)); }
  catch (e) { if (e.status === 404) { ctx.navigate("/templates", { replace: true }); return html`<div></div>`; } throw e; }
  ctx.setCrumbs([{ label: "Templates", href: "/app/templates" }, { label: t.name }]);
  ctx.setTitle?.(t.name);

  const head = html`<div class="page-head"><div class="col"><h1 class="page"></h1><span class="row" style="gap: 8px"></span></div><div class="row"></div></div>`;
  const status = q(head, ".col .row");
  const actions = head.lastElementChild;
  const saveBtn = html`<button type="button" class="btn">Save draft</button>`;
  const publishBtn = html`<button type="button" class="btn btn-primary">Publish</button>`;
  const more = kebab("More actions", (b) => menu(b, [
    { label: "Duplicate", onSelect: async () => { try { const { data } = await post(`/api/templates/${t.id}/duplicate`); ctx.navigate(`/templates/${data.id}`); } catch (e) { errorDialog(e); } } },
    { label: "Delete", danger: true, onSelect: async () => { if (await removeTemplate(t)) ctx.navigate("/templates"); } },
  ]));
  actions.append(saveBtn, publishBtn, more);
  const saveNote = html`<span class="meta" role="status" aria-live="polite"></span>`;
  const paint = () => {
    q(head, "h1").textContent = t.name;
    mount(status, [statusTag(t), t.has_unpublished_versions ? html`<span class="meta">The draft has changes not yet published.</span>` : t.status === "draft" ? html`<span class="meta">Apps cannot send it until you publish it.</span>` : "", saveNote]);
  };
  paint();

  // ── Content ──
  const f = {
    name: field({ label: "Name", control: input({ value: t.name }) }),
    alias: field({ label: "Alias", control: input({ value: t.alias ?? "", mono: true, placeholder: "order-confirmation" }), help: "Optional. Apps can send with it instead of the id." }),
    subject: field({ label: "Subject", control: input({ value: t.subject ?? "", placeholder: "Your order of {{{PRODUCT}}}" }), help: "A request's own subject wins." }),
    from: field({ label: "From", control: input({ value: t.from ?? "", placeholder: "Shop <orders@mail.example.com>" }), help: "Optional. A request's own from wins; it must be on a domain the sending app holds." }),
    reply_to: field({ label: "Reply-to", control: input({ value: t.reply_to ?? "" }) }),
    html: field({ label: "HTML", control: Object.assign(textarea({ value: t.html, mono: true, rows: 16 }), { style: "min-height: 280px; font-size: 12px" }), help: "Placeholders are {{{KEY}}}. Values are HTML-escaped." }),
  };
  const textMode = segmented({ ariaLabel: "Text part", value: t.text === null ? "auto" : t.text === "" ? "none" : "own",
    options: [{ value: "auto", label: "From the HTML" }, { value: "own", label: "Write my own" }, { value: "none", label: "None" }], onChange: () => { syncText(); schedule(); } });
  const textArea = textarea({ value: t.text ?? "", mono: true, rows: 8 });
  textArea.style.minHeight = "160px";
  const textF = field({ label: "Text part", control: html`<div class="stack-sm">${textMode}${textArea}</div>`, block: true });
  const syncText = () => { textArea.classList.toggle("hidden", textMode.value !== "own"); };
  syncText();
  const fieldsGrid = html`<div class="stack"><div class="two-col" style="gap: 12px">${f.name.el}${f.alias.el}</div>${f.subject.el}<div class="two-col" style="gap: 12px">${f.from.el}${f.reply_to.el}</div>${f.html.el}${textF.el}</div>`;

  // ── Variables ──
  const varsBox = html`<div class="stack-sm"></div>`;
  const varsNote = html`<div class="meta"></div>`;
  const addVar = html`<button type="button" class="btn btn-sm">${icon("plus")}Add variable</button>`;
  const addRow = (v) => varsBox.append(varRow(v, schedule, schedule));
  for (const v of t.variables) addRow(v);
  addVar.addEventListener("click", () => { addRow({ type: "string" }); varsBox.lastElementChild.querySelector("input").focus(); schedule(); });
  const varsPanel = panel({ title: "Variables", right: [addVar], body: [html`<div class="tpl-var tpl-var-h meta"><span>Name</span><span>Type</span><span>Fallback</span><span></span></div>`, varsBox, varsNote] });
  const readVars = () => [...varsBox.children].map((r) => r.read()).filter((v) => v.key);

  const content = panel({ title: "Content", body: fieldsGrid });

  // ── Preview ──
  const samples = html`<div class="stack-sm"></div>`;
  const sampleInputs = new Map();
  const warn = html`<div class="tpl-warn hidden" role="status"></div>`;
  const subjLine = html`<div class="tpl-subject"></div>`;
  const view = html`<div></div>`;
  const testBtn = html`<button type="button" class="btn btn-sm">${icon("mail")}Send a test to me</button>`;
  // The test's outcome, next to the button that sent it (it used to go by Save draft, out of sight).
  const testNote = html`<span class="meta" role="status" aria-live="polite" style="min-width: 0; overflow-wrap: anywhere; text-align: right"></span>`;
  const previewPanel = panel({ title: "Preview", right: [testNote, testBtn], body: [samples, warn, subjLine, view] });

  let samplesKey = null;
  const renderSamples = () => {
    const vars = readVars();
    // Rebuilt only when the variables change: rebuilding on every refresh detached the field being typed in.
    const ph = (v) => (v.fallback_value !== undefined ? String(v.fallback_value) : "required");
    const key = JSON.stringify(vars.map((v) => [v.key, ph(v)])); // the placeholder text itself (a NaN fallback is not "none")
    if (key === samplesKey) return;
    samplesKey = key;
    for (const k of [...sampleInputs.keys()]) if (!vars.some((v) => v.key === k)) sampleInputs.delete(k);
    mount(samples, vars.length ? html`<div class="tpl-samples">${vars.map((v) => {
      let i = sampleInputs.get(v.key);
      if (!i) { i = input({ placeholder: ph(v) }); i.addEventListener("input", schedule); sampleInputs.set(v.key, i); }
      else i.placeholder = ph(v);
      return field({ label: html`<span class="mono" style="font-size: 12px">${v.key}</span>`, control: i, id: i.id || undefined }).el; // a reused input keeps its label
    })}</div>` : html`<span class="meta">No variables. Add one to fill a {{{KEY}}} placeholder.</span>`);
  };
  const sampleValues = () => Object.fromEntries([...sampleInputs].filter(([, i]) => i.value !== "").map(([k, i]) => [k, i.value]));
  const textValue = () => (textMode.value === "auto" ? null : textMode.value === "none" ? "" : textArea.value);

  let timer = null, seq = 0;
  function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 250); }
  async function refresh() {
    renderSamples();
    const my = ++seq;
    try {
      const { data } = await post("/api/templates/preview", { html: f.html.control.value || " ", subject: f.subject.control.value || null, text: textValue(), variables: readVars(), values: sampleValues() });
      if (my !== seq) return;
      const notes = [];
      if (data.missing.length) notes.push(html`<span>No value for ${data.missing.join(", ")}. A send without ${data.missing.length === 1 ? "it" : "them"} is refused.</span>`);
      if (data.undeclared.length) {
        const b = html`<button type="button" class="btn btn-sm">Declare ${data.undeclared.length === 1 ? "it" : "them"}</button>`;
        b.addEventListener("click", () => { for (const k of data.undeclared) addRow({ key: k, type: "string" }); schedule(); });
        notes.push(html`<span class="row" style="gap: 8px; flex-wrap: wrap"><span>Not declared: ${data.undeclared.map((k) => `{{{${k}}}}`).join(", ")}. Saving needs every placeholder declared.</span>${b}</span>`);
      }
      mount(warn, notes); warn.classList.toggle("hidden", !notes.length);
      mount(subjLine, html`<span><span class="meta">Subject </span>${data.subject ?? "none: each request must give one"}</span>`);
      const next = { state: "retained", html: data.html, text: data.text };
      if (view.firstElementChild?.update) view.firstElementChild.update(next); else mount(view, viewer(next));
      varsNote.textContent = "";
    } catch (e) {
      if (my !== seq) return;
      varsNote.textContent = e.message;
    }
  }

  const body = () => ({
    name: f.name.control.value.trim(), alias: f.alias.control.value.trim() || null, subject: f.subject.control.value || null, from: f.from.control.value.trim() || null,
    reply_to: f.reply_to.control.value.trim() || null, html: f.html.control.value, text: textValue(), variables: readVars(),
  });
  async function save() {
    saveNote.textContent = "Saving…";
    try { ({ data: t } = await patch(`/api/templates/${t.id}`, body())); saveNote.textContent = "Saved."; paint(); await loadVersions(); return true; }
    catch (e) { saveNote.textContent = ""; errorDialog(e, "The draft was not saved"); return false; }
  }
  saveBtn.addEventListener("click", save);
  publishBtn.addEventListener("click", async () => {
    if (!(await save())) return;
    const ok = await confirm({ title: `Publish ${t.name}?`, verb: "Publish", danger: false,
      consequences: t.status === "published"
        ? [`This becomes version ${(t.version ?? 0) + 1}. Apps send it from now on; emails already sent keep theirs.`, `You can roll back to version ${t.version} under Versions at any time.`]
        : ["This becomes version 1. Apps can send it from now on.", "Later edits stay in the draft until you publish again."],
      onConfirm: async () => { ({ data: t } = await post(`/api/templates/${t.id}/publish`)); } });
    if (ok) { paint(); await loadVersions(); }
  });
  testBtn.style.flex = "none"; // the note beside it wraps, the button does not shrink off the panel
  const testLabel = testBtn.innerHTML;
  testBtn.addEventListener("click", async () => {
    // aria-disabled, not disabled: a disabled button drops keyboard focus to the page.
    if (testBtn.getAttribute("aria-disabled") === "true") return;
    testBtn.setAttribute("aria-disabled", "true"); testBtn.setAttribute("aria-busy", "true"); testBtn.textContent = "Sending…"; testNote.textContent = "";
    try {
      if (!(await save())) return;
      const { data } = await post(`/api/templates/${t.id}/test`, { values: Object.fromEntries(readVars().filter((v) => sampleValues()[v.key] !== undefined).map((v) => [v.key, v.type === "number" ? Number(sampleValues()[v.key]) : sampleValues()[v.key]])) });
      testNote.textContent = data.ok ? `Sent to ${data.to}` : "Not sent";
    } catch (e) { errorDialog(e, "The test was not sent"); }
    finally { testBtn.removeAttribute("aria-disabled"); testBtn.removeAttribute("aria-busy"); testBtn.innerHTML = testLabel; }
  });
  for (const k of ["subject", "html"]) f[k].control.addEventListener("input", schedule);
  textArea.addEventListener("input", schedule);

  // ── Versions and usage ──
  const versionsPanel = panel({ title: "Versions", body: html`<div></div>` });
  async function loadVersions() {
    const { data } = await get(`/api/templates/${t.id}/versions`);
    if (!data.versions.length) { versionsPanel.setBody(html`<span class="meta">Nothing published yet.</span>`); return; }
    versionsPanel.setBody(html`<div class="stack-sm">${data.versions.map((v) => {
      const b = v.current ? html`<span class="meta">sent now</span>` : html`<button type="button" class="btn btn-sm">Roll back</button>`;
      if (!v.current) b.addEventListener("click", async () => {
        const ok = await confirm({ title: `Roll back to version ${v.number}?`, verb: "Roll back", danger: false,
          consequences: [`Apps send version ${v.number} again from now on.`, "It also replaces the draft. Unpublished changes in the draft are lost."],
          onConfirm: async () => { ({ data: t } = await post(`/api/templates/${t.id}/publish`, { version: v.number })); } });
        if (ok) ctx.navigate(`/templates/${t.id}`, { replace: true });
      });
      return html`<div class="row" style="justify-content: space-between"><span><b>v${v.number}</b> <span class="meta" title="${absUtc(v.created_at)}">${relTime(v.created_at)}</span></span>${b}</div>`;
    })}</div>`);
  }
  const usage = panel({ title: "Send it", body: codeBlock(JSON.stringify({ from: t.from || "Shop <orders@mail.example.com>", to: ["ann@example.org"], template: { id: t.alias || t.id, variables: Object.fromEntries(t.variables.map((v) => [v.key, v.type === "number" ? 1 : v.key.toLowerCase()])) } }, null, 2), { lang: "json" }) });

  const page = html`<div class="stack">${head}<div class="tpl-grid"><div class="stack">${content}${varsPanel}</div><div class="stack">${previewPanel}${versionsPanel}${usage}</div></div></div>`;
  await Promise.all([refresh(), loadVersions()]);
  return page;
}
