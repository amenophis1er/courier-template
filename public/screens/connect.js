// OAuth consent: an MCP client such as Claude Code asks to operate Ownsend as you. /oauth/authorize
// redirects here with the request in the query; this screen shows who asks and where the answer goes, and the owner
// chooses read-only or read-and-operate. The answer is a redirect back to the client with a one-time code.
// the installer's look (envelope and wordmark, serif headline, the card with its offset shadow, a small footer), so
// the trip from the client through Ownsend and back reads as one product. Self-contained: the styles below are inline
// and scoped to .consent, the logo is inline SVG, nothing is loaded from another origin.
import { html, q, mount, raw } from "../ui/html.js";
import { get, post } from "../api.js";
import { errorBox } from "../ui/dialog.js";

/** Rendered without the shell (like the wizard): the owner lands here from the client and leaves to it. */
export const bare = true;
export const title = () => "Connect an agent";

// The installer's palette and type (site/public/site.css, public/front.css), light and dark. The dashboard's own theme
// switch ([data-theme] on <html>) wins over the system's, as everywhere else in the dashboard.
const DARK = `--cs-bg: #15130f; --cs-surface: #1f1c17; --cs-surface-2: #2b271f; --cs-ink: #d9cfbc; --cs-shadow: #000;
    --cs-text: #efe7d6; --cs-text-2: #cfc6b4; --cs-meta: #a59c8a; --cs-line: #efe7d626; --cs-accent: #f08a5d; --cs-accent-fg: #15130f;`;
const STYLE = `
.consent { --cs-bg: #f6f1e7; --cs-surface: #fffdf8; --cs-surface-2: #efe7d6; --cs-ink: #1c1a17; --cs-shadow: #1c1a17;
  --cs-text: #1c1a17; --cs-text-2: #4a453d; --cs-meta: #655e52; --cs-line: #1c1a1726; --cs-accent: #b0360f; --cs-accent-fg: #f6f1e7;
  --cs-serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  --cs-sans: ui-sans-serif, -apple-system, "Segoe UI", system-ui, sans-serif;
  --cs-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  color-scheme: light; min-height: 100vh; min-height: 100dvh; box-sizing: border-box; display: flex; flex-direction: column;
  align-items: center; justify-content: center; padding: 48px 20px; background: var(--cs-bg); color: var(--cs-text);
  font: 15px/1.55 var(--cs-sans); -webkit-font-smoothing: antialiased; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .consent { color-scheme: dark; ${DARK} } }
:root[data-theme="dark"] .consent { color-scheme: dark; ${DARK} }
.consent *, .consent *::before, .consent *::after { box-sizing: border-box; }
.consent p { margin: 0; }
.consent .cs-main { width: 100%; max-width: 560px; }
.consent .cs-brand { display: flex; align-items: center; justify-content: center; gap: 10px; font: 700 22px var(--cs-serif); color: var(--cs-text); }
.consent .cs-brand svg { width: 28px; height: 28px; flex: none; }
.consent .cs-head { text-align: center; margin: 26px 0 0; }
.consent h1 { margin: 0 0 12px; font: 700 clamp(30px, 6vw, 40px)/1.1 var(--cs-serif); letter-spacing: -0.02em; color: var(--cs-text); text-wrap: balance; }
.consent .cs-lead { max-width: 32em; margin: 0 auto; color: var(--cs-meta); font-size: 15px; text-wrap: pretty; }
.consent .cs-card { display: grid; gap: 16px; text-align: left; background: var(--cs-surface); border: 2px solid var(--cs-ink); border-radius: 10px;
  box-shadow: 8px 8px 0 var(--cs-shadow); padding: 24px 26px; margin: 32px 8px 0 0; }
.consent .cs-card .text-2 { color: var(--cs-text-2); }
.consent .cs-card .help { color: var(--cs-meta); font-size: 13.5px; }
.consent .mono { font: 13px/1.5 var(--cs-mono); background: var(--cs-surface-2); border-radius: 999px; padding: 1px 8px; color: var(--cs-text); overflow-wrap: anywhere; }
.consent fieldset { margin: 0; padding: 0; border: 0; min-width: 0; display: grid; gap: 8px; }
.consent legend { padding: 0; margin: 0 0 8px; font: 700 17px var(--cs-serif); color: var(--cs-text); }
.consent .radio-card { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; border: 1.5px solid var(--cs-line); border-radius: 10px;
  cursor: pointer; transition: border-color .12s, background .12s; }
.consent .radio-card:hover { border-color: var(--cs-ink); }
.consent .radio-card:has(input:checked) { border: 2px solid var(--cs-ink); padding: 11.5px 13.5px; background: var(--cs-bg); }
.consent .radio-card:has(input:focus-visible) { outline: 2px solid var(--cs-accent); outline-offset: 3px; }
.consent .radio-card input { margin: 4px 0 0; flex: none; accent-color: var(--cs-accent); width: 16px; height: 16px; }
.consent .radio-card .col { display: flex; flex-direction: column; gap: 2px; }
.consent .radio-card .cs-opt { font-weight: 600; color: var(--cs-text); }
.consent .cs-actions { display: flex; gap: 10px; justify-content: flex-end; flex-wrap: wrap; margin-top: 4px; }
.consent .cs-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; min-width: 112px; padding: 0 22px;
  border-radius: 999px; font: 600 15px var(--cs-sans); cursor: pointer; transition: background .12s, border-color .12s, color .12s; }
.consent .cs-btn-primary { background: var(--cs-ink); border: 2px solid var(--cs-ink); color: var(--cs-bg); }
.consent .cs-btn-primary:not(:disabled):hover { background: var(--cs-accent); border-color: var(--cs-accent); color: var(--cs-accent-fg); }
.consent .cs-btn-secondary { background: transparent; border: 1.5px solid var(--cs-line); color: var(--cs-text); }
.consent .cs-btn-secondary:not(:disabled):hover { border-color: var(--cs-ink); }
.consent .cs-btn:disabled { opacity: .55; cursor: default; }
.consent .cs-btn:focus-visible { outline: 2px solid var(--cs-accent); outline-offset: 3px; }
.consent .hidden { display: none !important; }
.consent .cs-foot { margin: 36px 0 0; text-align: center; font-size: 13px; color: var(--cs-meta); }
@media (max-width: 480px) { .consent .cs-card { padding: 20px 18px; } .consent .cs-actions .cs-btn { flex: 1; } }
@media (prefers-reduced-motion: reduce) { .consent .radio-card, .consent .cs-btn { transition: none; } }
`;

const ENVELOPE = raw(`<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><rect x="3" y="7" width="26" height="18" rx="3"/><path d="M4 9l12 9 12-9"/></svg>`);

/** The page around every state (the request, its outcome, a request that cannot be approved): logo, headline, card, footer. */
function shell({ heading, lead, body }) {
  const el = html`<div class="consent"><style>${raw(STYLE)}</style><main class="cs-main">
    <div class="cs-brand">${ENVELOPE}Ownsend</div>
    <div class="cs-head"><h1></h1><p class="cs-lead"></p></div>
    <section class="cs-card" aria-labelledby="cs-title"></section>
    <footer class="cs-foot">Ownsend · on your own Cloudflare account</footer>
  </main></div>`;
  const h = q(el, "h1"); h.id = "cs-title"; h.textContent = heading;
  if (lead) q(el, ".cs-lead").append(lead); else q(el, ".cs-lead").remove();
  const card = q(el, ".cs-card");
  if (body.length) card.append(...body); else card.remove();
  return el;
}

export async function render(ctx) {
  const page = html`<div></div>`;
  let req;
  try { req = (await get(`/api/oauth/request?${new URLSearchParams(ctx.query)}`)).data; }
  catch (e) {
    mount(page, shell({ heading: "This request cannot be approved", lead: "Nothing was sent to the app. Close this tab and start again from the client.", body: [errorBox(e)] }));
    return page;
  }
  let scope = req.wants_operate ? "operate" : "read";
  const opt = (value, label, help) => {
    const el = html`<label class="radio-card"><input type="radio" name="scope" value="${value}"><span class="col"><span class="cs-opt">${label}</span><span class="help">${help}</span></span></label>`;
    const r = q(el, "input"); r.checked = scope === value; r.addEventListener("change", () => { scope = value; });
    return el;
  };
  const allow = html`<button type="button" class="cs-btn cs-btn-primary">Allow</button>`;
  const deny = html`<button type="button" class="cs-btn cs-btn-secondary">Deny</button>`;
  const err = html`<div class="hidden"></div>`;
  const body = [
    ...(req.client.id_host ? [html`<p class="text-2">This app describes itself at <span class="mono">${req.client.id_host}</span>: its name is what that site says it is.</p>`] : []),
    html`<p class="text-2">After you decide, your browser goes to <span class="mono">${req.client.redirect_host}</span>.</p>`,
    html`<fieldset><legend>What it may do</legend>${opt("read", "Read-only", "The dashboard as an agent sees it: overview, log, emails and inbound messages in full, apps, domains, suppressions, alerts.")}${opt("operate", "Read and operate", "Also what the dashboard's forms do: pause and resume apps, suppressions, replay deliveries, acknowledge alerts, add and onboard domains, receiving and inbound rules, create and configure apps, keys and webhook secrets, archive, write and publish templates, change alert settings. Each action is audited to you.")}</fieldset>`,
    html`<p class="help">It never gets the dashboard itself, the Cloudflare token or any app key.</p>`,
    err,
    html`<div class="cs-actions">${deny}${allow}</div>`,
  ];
  const send = async (approve) => {
    allow.disabled = deny.disabled = true; err.classList.add("hidden");
    try {
      const { data } = await post("/api/oauth/consent", { params: ctx.query, approve, scope });
      mount(page, shell({ heading: approve ? "Approved" : "Denied", lead: approve ? `${req.client.name} may now ${scope === "operate" ? "read and operate" : "read"} this Ownsend. Returning you to it…` : "Nothing was granted. Returning you to the app…", body: [] }));
      location.assign(data.redirect);
    } catch (e) { allow.disabled = deny.disabled = false; mount(err, errorBox(e)); err.classList.remove("hidden"); }
  };
  allow.addEventListener("click", () => send(true));
  deny.addEventListener("click", () => send(false));
  mount(page, shell({ heading: "Connect an agent", lead: `${req.client.name} asks to operate this Ownsend as you. It will be revocable any time under Settings › Agents.`, body }));
  return page;
}
