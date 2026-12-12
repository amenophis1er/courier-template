// Preflight interstitial (04 §0, 05 §17): shown instead of the shell while a binding, migration, secret or var is missing.
// Live: GET /api/preflight.
import { html, q, mount } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { get } from "../api.js";
import { interstitial, codeBlock } from "../ui/bits.js";
import { timeUtc } from "../ui/format.js";

export const bare = true;
export const title = () => "Setup check";

export async function render(ctx) {
  const wrap = html`<div></div>`;
  const load = async () => {
    const { data } = await get("/api/preflight");
    if (data.ok) { ctx.navigate("/", { replace: true }); return; }
    const ul = html`<ul class="inter-list"></ul>`;
    for (const c of data.checks) {
      const li = html`<li><span class="glyph-top ${c.ok ? "g-good" : "g-bad"}">${icon(c.ok ? "good" : "bad")}</span><div class="col grow" style="gap: 4px"><span class="row"><span style="font-weight: 500">${label(c)}</span><span class="mono meta">${c.item}</span><span class="meta">${c.ok ? "present" : "missing"}</span></span>${c.detail ? html`<span class="meta text-2">${c.detail}</span>` : ""}${!c.ok && c.repair ? codeBlock(c.repair) : ""}</div></li>`;
      ul.append(li);
    }
    const again = html`<button type="button" class="btn btn-primary" style="align-self: flex-start">${icon("refresh")}Check again</button>`;
    again.addEventListener("click", async () => { again.disabled = true; again.setAttribute("aria-busy", "true"); again.textContent = "Checking…"; await load(); });
    mount(wrap, interstitial({ title: "Ownsend is not fully set up", lead: "The Worker is running but some of what it needs is missing. Fix each item below from your terminal, then check again.", body: [ul, again, html`<span class="meta" role="status">Last checked ${timeUtc(data.checked_at)}${data.checked_at ? ` (${new Date(data.checked_at).toISOString().slice(11, 19)} UTC)` : ""}</span>`] }));
  };
  await load();
  return wrap;
}

function label(c) {
  switch (c.kind) {
    case "binding": return "Binding";
    case "migration": return "Migration";
    case "secret": return "Secret";
    case "var": return "Variable";
    default: return c.kind;
  }
}
