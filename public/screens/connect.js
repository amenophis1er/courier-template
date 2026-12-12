// OAuth consent: an MCP client such as Claude Code asks to operate Ownsend as you. /oauth/authorize
// redirects here with the request in the query; this screen shows who asks and where the answer goes, and the owner
// chooses read-only or read-and-operate. The answer is a redirect back to the client with a one-time code.
import { html, q, mount } from "../ui/html.js";
import { get, post } from "../api.js";
import { interstitial } from "../ui/bits.js";
import { errorBox } from "../ui/dialog.js";

/** Rendered without the shell (like the wizard): the owner lands here from the client and leaves to it. */
export const bare = true;
export const title = () => "Connect an agent";

export async function render(ctx) {
  const page = html`<div></div>`;
  let req;
  try { req = (await get(`/api/oauth/request?${new URLSearchParams(ctx.query)}`)).data; }
  catch (e) {
    mount(page, interstitial({ title: "This request cannot be approved", lead: "Nothing was sent to the app. Close this tab and start again from the client.", body: [errorBox(e)] }));
    return page;
  }
  let scope = req.wants_operate ? "operate" : "read";
  const opt = (value, label, help) => {
    const el = html`<label class="radio-card" style="display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--c-border); border-radius: 6px; cursor: pointer"><input type="radio" name="scope" value="${value}" style="margin-top: 3px"><span class="col"><span>${label}</span><span class="help">${help}</span></span></label>`;
    const r = q(el, "input"); r.checked = scope === value; r.addEventListener("change", () => { scope = value; });
    return el;
  };
  const allow = html`<button type="button" class="btn btn-primary">Allow</button>`;
  const deny = html`<button type="button" class="btn">Deny</button>`;
  const err = html`<div class="hidden"></div>`;
  const body = html`<div class="stack">
    ${req.client.id_host ? html`<p class="text-2">This app describes itself at <span class="mono">${req.client.id_host}</span>: its name is what that site says it is.</p>` : ""}
    <p class="text-2">After you decide, your browser goes to <span class="mono">${req.client.redirect_host}</span>.</p>
    <div class="stack-sm" role="radiogroup" aria-label="What it may do">${opt("read", "Read-only", "The dashboard as an agent sees it: overview, log, emails and inbound messages in full, apps, domains, suppressions, alerts.")}${opt("operate", "Read and operate", "Also what the dashboard's forms do: pause and resume apps, suppressions, replay deliveries, acknowledge alerts, add and onboard domains, receiving and inbound rules, create and configure apps, keys and webhook secrets, archive. Each action is audited to you.")}</div>
    <p class="help">It never gets the dashboard itself, the Cloudflare token or any app key.</p>
    ${err}
    <div class="row" style="justify-content: flex-end; gap: 8px">${deny}${allow}</div></div>`;
  const send = async (approve) => {
    allow.disabled = deny.disabled = true; err.classList.add("hidden");
    try {
      const { data } = await post("/api/oauth/consent", { params: ctx.query, approve, scope });
      mount(page, interstitial({ title: approve ? "Approved" : "Denied", lead: approve ? `${req.client.name} may now ${scope === "operate" ? "read and operate" : "read"} this Ownsend. Returning you to it…` : "Nothing was granted. Returning you to the app…", body: [] }));
      location.assign(data.redirect);
    } catch (e) { allow.disabled = deny.disabled = false; mount(err, errorBox(e)); err.classList.remove("hidden"); }
  };
  allow.addEventListener("click", () => send(true));
  deny.addEventListener("click", () => send(false));
  mount(page, interstitial({ title: "Connect an agent", lead: `${req.client.name} asks to operate this Ownsend as you. It will be revocable any time under Settings › Agents.`, body: [body] }));
  return page;
}
