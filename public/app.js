// Ownsend dashboard entry: router (history API, real paths under /app), shell (nav, top bar, banner slot, theme),
// and the interstitials that replace the shell (preflight, owner inconsistent, not owner, session expired).
// One module per screen under screens/; each exports `render(ctx) → Node | Promise<Node>` and may export
// `title(ctx)` and `crumbs(ctx)`. ctx = { params, query, path, navigate, setCrumbs, setTitle, shell }.
import { html, q, mount } from "./ui/html.js";
import { icon } from "./ui/icons.js";
import { get, setAuthHandler, ApiError } from "./api.js";
import { banner, interstitial, codeBlock } from "./ui/bits.js";
import { closePopover, popover } from "./ui/popover.js";
import { errorDialog } from "./ui/dialog.js";
import { logout } from "./auth.js";
import { closeDrawer, drawerId } from "./ui/drawer.js";
import { timeUtc, absUtc, relTime, num, safeHref } from "./ui/format.js";

export const APP_BASE = "/app";
export const VERSION_FALLBACK = "1.0.0";

const ROUTES = [
  ["/", () => import("./screens/overview.js")],
  ["/log", () => import("./screens/log.js")],
  ["/log/emails/:id", () => import("./screens/message.js")],
  ["/log/inbound/:id", () => import("./screens/inbound.js")],
  ["/log/rejections/:id", () => import("./screens/log.js"), "rejection"],
  ["/apps", () => import("./screens/apps.js")],
  ["/apps/new", () => import("./screens/new-app.js")],
  ["/apps/new/:id", () => import("./screens/new-app.js")],
  ["/apps/:id", () => import("./screens/app-detail.js")],
  ["/apps/:id/:tab", () => import("./screens/app-detail.js")],
  ["/domains", () => import("./screens/domains.js")],
  ["/domains/add", () => import("./screens/add-domain.js")],
  ["/domains/:id/add", () => import("./screens/add-domain.js")],
  ["/domains/:id", () => import("./screens/domain-detail.js")],
  ["/domains/:id/:tab", () => import("./screens/domain-detail.js")],
  ["/templates", () => import("./screens/templates.js")],
  ["/templates/:id", () => import("./screens/templates.js")],
  ["/suppressions", () => import("./screens/suppressions.js")],
  ["/settings", () => import("./screens/settings.js")],
  ["/settings/:tab", () => import("./screens/settings.js")],
  ["/connect", () => import("./screens/connect.js")],
  ["/setup", () => import("./screens/wizard.js")],
  ["/setup/:step", () => import("./screens/wizard.js")],
  ["/preflight", () => import("./screens/preflight.js")],
];

const NAV = [
  ["Overview", "/", "overview"], ["Log", "/log", "log"], ["Apps", "/apps", "apps"], ["Domains", "/domains", "domains"],
  ["Templates", "/templates", "templates"], ["Suppressions", "/suppressions", "suppressions"], ["Settings", "/settings", "settings"],
];

// Recovery procedure for `owner_inconsistent`, verbatim from src/app/routes.ts RECOVERY. The interstitial shows it
// even when GET /app/api/recovery is refused (it sits behind the same owner gate), then swaps in the server copy.
const RECOVERY = {
  message: "Ownsend stores its owner twice, in KV and in D1. Only one of them is set, so every dashboard request is refused until you repair it. Nothing re-bootstraps on its own.",
  steps: [
    "wrangler kv key delete owner:v1 --binding KV",
    "wrangler d1 execute ownsend --remote --command \"UPDATE settings SET owner_sub = NULL\"",
    "Reload this page and sign in. The first identity that passes Access becomes the owner.",
  ],
};

// current: the rendered screen { key: pathname + query without `open`, onOpen } so a popstate that changes only
// `?open=` closes or reopens the drawer instead of re-rendering the list (05 §15: Back keeps filters and scroll).
const state = { whoami: null, shellEl: null, contentEl: null, crumbsEl: null, bannersEl: null, alertsAcked: new Set(), current: null, abort: null };

export const isNarrow = () => window.matchMedia("(max-width: 1023px)").matches;

export function navigate(path, { replace = false } = {}) {
  // "/apps/…" starts with "/app" too: only the base itself or "/app/…" is already prefixed.
  const url = path === APP_BASE || path.startsWith(`${APP_BASE}/`) ? path : APP_BASE + (path.startsWith("/") ? path : `/${path}`);
  if (replace) history.replaceState(null, "", url); else history.pushState(null, "", url);
  route();
}

function match(pathname) {
  let p = pathname.startsWith(APP_BASE) ? pathname.slice(APP_BASE.length) : pathname;
  if (!p) p = "/";
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  for (const [pattern, loader, variant] of ROUTES) {
    const segs = pattern.split("/"), got = p.split("/");
    if (segs.length !== got.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].startsWith(":")) {
        // A malformed escape (/app/apps/%E0) is "nothing at this address", not an uncaught URIError.
        try { params[segs[i].slice(1)] = decodeURIComponent(got[i]); } catch { return null; }
      } else if (segs[i] !== got[i]) { ok = false; break; }
    }
    if (ok) return { loader, params, path: p, variant };
  }
  return null;
}

/** Screen identity for the drawer shortcut: the URL without the `open` parameter. */
function screenKey() {
  const u = new URL(location.href);
  u.searchParams.delete("open");
  return u.pathname + u.search;
}

async function route(ev) {
  closePopover();
  const key = screenKey();
  // Only `?open=` changed (Back/Forward around a drawer): keep the rendered list, move the drawer.
  if (ev instanceof PopStateEvent && state.current && state.current.key === key && document.contains(state.current.el)) {
    const open = new URL(location.href).searchParams.get("open");
    if (!open) { closeDrawer(true); return; }
    if (drawerId() === open) return;
    closeDrawer(true);
    state.current.onOpen?.(open);
    return;
  }
  closeDrawer(true);
  const m = match(location.pathname);
  const query = Object.fromEntries(new URLSearchParams(location.search).entries());
  state.abort?.abort();
  const abort = new AbortController();
  state.abort = abort;
  state.current = null;
  if (!m) { renderNotFound(); return; }
  const current = { key, el: null, onOpen: null };
  // setCrumbs/setTitle become no-ops once this route is left, so a slow response cannot relabel the next screen.
  const live = (fn) => (...a) => { if (!abort.signal.aborted) fn(...a); };
  const ctx = {
    params: m.params, query, path: m.path, variant: m.variant, navigate, signal: abort.signal, whoami: state.whoami, isNarrow,
    setCrumbs: live(setCrumbs), setTitle: live(setTitle), refresh: () => route(),
    /** Screens with drawers register how to open item `id` so Forward and deep links (`?open=`) reach it. */
    onOpen: (fn) => { current.onOpen = fn; },
  };
  const mod = await m.loader();
  if (abort.signal.aborted) return;
  const bare = mod.bare === true; // wizard and preflight render without the shell
  if (bare) {
    document.body.classList.remove("nav-open");
    state.shellEl = null;
    try {
      const node = await mod.render(ctx);
      if (abort.signal.aborted) return;
      mount(q(document, "#root"), node);
      current.el = node; state.current = current;
    } catch (e) {
      if (abort.signal.aborted) return;
      if (e instanceof ApiError && (e.status === 401 || e.name === "not_owner" || e.name === "owner_inconsistent")) return;
      console.error(e);
      mount(q(document, "#root"), html`<div class="inter"><div class="inter-body">${screenError(e)}</div></div>`);
    }
    return;
  }
  ensureShell();
  highlightNav(m.path);
  setCrumbs(mod.crumbs ? mod.crumbs(ctx) : [{ label: mod.title?.(ctx) ?? "Ownsend" }]);
  setTitle(mod.title?.(ctx));
  state.contentEl.replaceChildren(skeletonPage());
  try {
    const node = await mod.render(ctx);
    if (abort.signal.aborted) return;
    mount(state.contentEl, node);
    current.el = node; state.current = current;
    state.contentEl.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    if (query.open && current.onOpen) current.onOpen(query.open); // deep link to a drawer, after the list rendered
  } catch (e) {
    if (abort.signal.aborted) return;
    if (e instanceof ApiError && (e.status === 401 || e.name === "not_owner" || e.name === "owner_inconsistent")) return; // interstitial already shown
    console.error(e);
    mount(state.contentEl, screenError(e));
  }
}

function skeletonPage() {
  return html`<div class="stack" aria-busy="true"><span class="skel" style="width: 180px; height: 22px"></span><div class="panel"><div class="skel-row"><span class="skel" style="width: 120px"></span><span class="skel" style="width: 240px"></span><span class="skel" style="width: 80px"></span></div><div class="skel-row"><span class="skel" style="width: 100px"></span><span class="skel" style="width: 200px"></span><span class="skel" style="width: 60px"></span></div><div class="skel-row" style="border-bottom: 0"><span class="skel" style="width: 140px"></span><span class="skel" style="width: 180px"></span><span class="skel" style="width: 90px"></span></div></div></div>`;
}

function screenError(e) {
  const rid = e instanceof ApiError ? e.requestId : null;
  const el = html`<div role="alert" class="panel panel-error"><span class="row"><span class="glyph g-bad">${icon("bad")}</span><span style="font-weight: 500">This page could not load.</span></span><span class="text-2">${e?.message ?? String(e)}</span>${rid ? html`<span class="meta">Request id <span class="mono">${rid}</span></span>` : ""}<button type="button" class="btn btn-sm">Retry</button></div>`;
  q(el, "button").addEventListener("click", () => route());
  return el;
}

function renderNotFound() {
  ensureShell();
  setCrumbs([{ label: "Not found" }]);
  setTitle("Not found");
  mount(state.contentEl, html`<div class="stack"><h1 class="page">Nothing at this address</h1><p class="text-2">The path <span class="mono">${location.pathname}</span> is not a Ownsend page.</p><div><a class="btn" href="/app/">Overview</a></div></div>`);
}

/* ---------- Shell ---------- */

function ensureShell() {
  if (state.shellEl && document.contains(state.shellEl)) return;
  const who = state.whoami;
  const shell = html`<div class="shell">
    <div class="nav-scrim"></div>
    <nav aria-label="Main" class="nav">
      <div class="nav-brand"><span class="brand-full"><span class="brand-mark" aria-hidden="true">${icon("mail", 18)}</span>Ownsend</span><span class="brand-short" aria-hidden="true">${icon("mail", 18)}</span></div>
      <div class="nav-links"></div>
      <div class="nav-foot"><span class="meta mono" title="Installed version">v${who?.version ?? VERSION_FALLBACK}</span><button type="button" class="btn btn-ghost btn-icon theme" aria-label="Theme">${icon("moon")}</button><button type="button" class="btn btn-ghost btn-icon nav-toggle" aria-label="Collapse navigation">${icon("collapse")}</button></div>
    </nav>
    <div class="main">
      <header class="top">
        <div class="row min0"><button type="button" class="btn btn-ghost btn-icon menu-btn" aria-label="Open navigation" aria-expanded="false">${icon("menu")}</button><nav aria-label="Breadcrumb" class="crumbs"></nav></div>
        <div class="top-right">
          <button type="button" class="btn btn-ghost search" style="font-weight: 400" aria-label="Search the Log" aria-keyshortcuts="/"><span class="kbd">/</span><span class="search-label">Search the Log</span></button>
          ${who?.auth?.temporary ? html`<span class="chip t-waiting temp-chip" title="Signed in just this once: sign out when you are done">${icon("waiting", 12)}<span class="temp-long">Temporary · ends ${clock(who.auth.session_expires_at)}</span><span class="temp-short">Ends ${clock(who.auth.session_expires_at)}</span></span>` : ""}
          <button type="button" class="btn btn-ghost who" aria-haspopup="menu" aria-expanded="false" aria-label="Account: ${who?.email ?? "owner"}">${icon("user", 16)}<span class="who-email">${who?.email ?? "Owner"}</span>${who?.team ? html`<span class="meta">${who.team}</span>` : who?.auth?.mode === "passkey" && !who.auth.temporary ? html`<span class="meta">passkey</span>` : ""}${icon("down", 12)}</button>
        </div>
      </header>
      <div role="region" aria-label="Notices" class="banners"></div>
      <main class="content" tabindex="-1"></main>
    </div>
  </div>`;
  const links = q(shell, ".nav-links");
  for (const [label, path, ic] of NAV) links.append(html`<a href="${APP_BASE}${path === "/" ? "/" : path}">${icon(ic, 16)}<span>${label}</span></a>`);
  q(shell, ".nav-toggle").addEventListener("click", () => {
    const collapsed = document.documentElement.classList.toggle("nav-collapsed");
    try { localStorage.setItem("ownsend.nav", collapsed ? "collapsed" : "open"); } catch { /* ignore */ }
    q(shell, ".nav-toggle").setAttribute("aria-label", collapsed ? "Expand navigation" : "Collapse navigation");
  });
  const menuBtn = q(shell, ".menu-btn");
  const setNavOpen = (open) => { document.body.classList.toggle("nav-open", open); menuBtn.setAttribute("aria-expanded", String(open)); };
  menuBtn.addEventListener("click", () => setNavOpen(!document.body.classList.contains("nav-open")));
  q(shell, ".nav-scrim").addEventListener("click", () => setNavOpen(false));
  links.addEventListener("click", () => setNavOpen(false));
  q(shell, ".search").addEventListener("click", focusLogSearch);
  q(shell, ".who").addEventListener("click", (e) => accountMenu(e.currentTarget, who));
  const themeBtn = q(shell, ".theme");
  const renderTheme = () => {
    const t = currentTheme();
    themeBtn.replaceChildren(html`<span class="glyph">${icon(t === "dark" ? "sun" : "moon")}</span>`);
    themeBtn.setAttribute("aria-label", t === "dark" ? "Switch to light theme" : "Switch to dark theme");
    let stored = null;
    try { stored = localStorage.getItem("ownsend.theme"); } catch { /* storage unavailable */ }
    themeBtn.title = `Theme: ${stored ?? "system"}`;
  };
  themeBtn.addEventListener("click", () => { setTheme(currentTheme() === "dark" ? "light" : "dark"); renderTheme(); });
  renderTheme();
  state.renderTheme = renderTheme;
  mount(q(document, "#root"), shell);
  state.shellEl = shell;
  state.contentEl = q(shell, ".content");
  state.crumbsEl = q(shell, ".crumbs");
  state.bannersEl = q(shell, ".banners");
  loadBanners();
}

/** Local wall-clock time, 18:40. */
function clock(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Who is signed in, how, and the way out: one click from every page. */
function accountMenu(anchor, who) {
  const a = who?.auth ?? {};
  const how = a.temporary ? `Signed in just this once · ends ${clock(a.session_expires_at)}`
    : a.mode === "access" ? `Cloudflare Access${who?.team ? ` · ${who.team}` : ""}`
    : a.mode === "both" ? "Cloudflare Access and a passkey"
    : "Passkey";
  const panel = html`<div role="menu" aria-label="Account" class="acct-menu">
    <div class="acct-id" role="presentation"><span class="acct-email">${who?.email ?? "Owner"}</span><span class="meta">${how}</span>${a.temporary ? html`<span class="meta">This sign-in created no passkey. Sign out when you are done.</span>` : ""}</div>
    <a role="menuitem" tabindex="-1" class="btn btn-ghost menuitem" href="${APP_BASE}/settings#passkeys">${icon("settings", 14)}<span>Passkeys and sessions</span></a>
    <button type="button" role="menuitem" tabindex="-1" class="btn btn-ghost menuitem signout">${icon("close", 14)}<span>Sign out</span></button>
  </div>`;
  const close = popover(anchor, panel, { align: "right" });
  q(panel, "a").addEventListener("click", () => close());
  // A menu is one tab stop: Tab leaves it and closes it (arrows move inside, Escape closes, from popover()).
  panel.addEventListener("keydown", (e) => { if (e.key === "Tab") close(); });
  const out = q(panel, ".signout");
  out.addEventListener("click", async () => {
    out.disabled = true; out.setAttribute("aria-busy", "true");
    try {
      // The mode now, not at page load: Settings can switch it without a reload.
      let now = a;
      try { now = (await get("/api/whoami")).data.auth ?? a; } catch { /* the cached one */ }
      // Access alone: Cloudflare holds the session, so its logout ends it. Otherwise end Ownsend's session, then the
      // sign-in page shows (in "both", Access still asks for the passkey).
      if (now.mode === "access" || !now.session) { location.href = "/cdn-cgi/access/logout"; return; }
      await logout(); location.href = `${APP_BASE}/`;
    } catch (e) { out.disabled = false; out.removeAttribute("aria-busy"); close(); errorDialog(e); }
  });
}

function currentTheme() {
  const forced = document.documentElement.getAttribute("data-theme");
  if (forced) return forced;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
export function setTheme(t) {
  if (t === "system") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", t);
  try { if (t === "system") localStorage.removeItem("ownsend.theme"); else localStorage.setItem("ownsend.theme", t); } catch { /* ignore */ }
}

function highlightNav(path) {
  for (const a of state.shellEl.querySelectorAll(".nav-links a")) {
    const p = a.getAttribute("href").slice(APP_BASE.length) || "/";
    const on = p === "/" ? path === "/" : path === p || path.startsWith(p + "/");
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
}

export function setCrumbs(items) {
  if (!state.crumbsEl) return;
  state.crumbsEl.replaceChildren();
  items.forEach((it, i) => {
    if (i) state.crumbsEl.append(html`<span class="meta">›</span>`);
    state.crumbsEl.append(it.href && i < items.length - 1 ? html`<a href="${it.href}">${it.label}</a>` : html`<span class="cur">${it.label}</span>`);
  });
}
export function setTitle(t) { document.title = t ? `${t} · Ownsend` : "Ownsend"; }

function focusLogSearch() {
  const input = document.querySelector(".log-search input");
  if (input && location.pathname.startsWith(`${APP_BASE}/log`)) { input.focus(); input.select(); return; }
  navigate("/log?focus=search");
}

/* ---------- Banners: storage, kill switch, then open alerts newest first; collapse after three ---------- */

const UPDATE_DISMISSED = "ownsend.update.dismissed";
async function loadBanners() {
  const el = state.bannersEl;
  if (!el) return;
  try {
    const [{ data: s }, { data: a }] = await Promise.all([get("/api/settings"), get("/api/alerts")]);
    const items = [];
    const db = s.settings.retention.db_size_bytes / 1024 ** 3;
    if (db >= 9) items.push(banner({ tone: "bad", text: html`<span><b>Storage full:</b> sends stop above 9 GB. Shorten retention to free space.</span>`, link: { href: `${APP_BASE}/settings#retention`, label: "Settings › Retention" } }));
    else if (db >= 7) items.push(banner({ tone: "warning", text: html`<span><b>Storage at ${db.toFixed(1)} GB:</b> bodies stop at 8 GB and sends at 9 GB.</span>`, link: { href: `${APP_BASE}/settings#retention`, label: "Settings › Retention" } }));
    if (s.settings.kill_switch.on) items.push(banner({ tone: "bad", text: html`<span><b>Kill switch on:</b> new sends from apps are refused with <span class="mono">503 sending_disabled</span>; alerts still go out; queues keep running.${s.settings.kill_switch.reason ? ` Reason: ${s.settings.kill_switch.reason}` : ""}</span>`, link: { href: `${APP_BASE}/settings#kill-switch`, label: "Settings › Kill switch" } }));
    // A newer release: until dismissed for that version.
    const up = s.settings.about?.update;
    const dismissed = () => { try { return localStorage.getItem(UPDATE_DISMISSED); } catch { return null; } };
    if (up?.available && dismissed() !== up.latest.version) {
      const dismiss = html`<button type="button" class="btn btn-ghost btn-sm">Dismiss</button>`;
      dismiss.addEventListener("click", () => { try { localStorage.setItem(UPDATE_DISMISSED, up.latest.version); } catch { /* private mode: it shows again next load */ } loadBanners(); });
      items.push(banner({ tone: "progress", text: html`<span><b>Ownsend ${up.latest.version} is available.</b> You run ${s.settings.about.version}. <a href="${safeHref(up.latest.changelog_url)}" target="_blank" rel="noreferrer">What changed</a></span>`, action: dismiss,
        // Made by the installer: straight to its update, this account preselected. Otherwise the steps in Settings › About.
        link: s.settings.uninstall?.installer && s.settings.about.update_url ? { href: s.settings.about.update_url, label: "Update Ownsend", external: true } : { href: `${APP_BASE}/settings#about`, label: "How to update" } }));
    }
    // Not yet acknowledged first, then failures before warnings, then newest.
    const rank = (x) => (x.acknowledged_at ? 2 : 0) + (x.kind === "domain_failed" ? 0 : 1);
    const open = a.alerts.filter((x) => x.state === "open").sort((x, y) => rank(x) - rank(y) || new Date(y.opened_at) - new Date(x.opened_at));
    for (const al of open) {
      const acked = al.acknowledged_at ? `Acknowledged ${timeUtc(al.acknowledged_at).replace(" UTC", "")} · open until it resolves` : null;
      const ack = html`<button type="button" class="btn btn-sm">Acknowledge</button>`;
      ack.addEventListener("click", async () => { ack.disabled = true; try { await (await import("./api.js")).post(`/api/alerts/${al.id}/ack`); loadBanners(); } catch { ack.disabled = false; } });
      items.push(banner({ tone: al.kind === "domain_failed" ? "bad" : "warning", text: html`<span><b>${al.text}</b></span>`, action: ack, acked, link: { href: al.link, label: al.link_label } }));
    }
    el.replaceChildren();
    const limit = window.matchMedia("(max-width: 719px)").matches ? 1 : 3; // on a phone one banner, then "n more"
    items.slice(0, limit).forEach((b) => el.append(b));
    if (items.length > limit) {
      const more = html`<div class="banner-more"><span class="meta">${items.length - limit} more open ${items.length - limit === 1 ? "alert" : "alerts"}</span><button type="button" class="btn btn-ghost btn-sm" aria-expanded="false">Show all</button></div>`;
      q(more, "button").addEventListener("click", () => { items.slice(limit).forEach((b) => el.insertBefore(b, more)); more.remove(); });
      el.append(more);
    }
  } catch (e) {
    if (!(e instanceof ApiError && e.status >= 500)) return;
  }
}
export const refreshBanners = loadBanners;

/* ---------- Interstitials ---------- */

function showInterstitial(err) {
  state.shellEl = null;
  const root = q(document, "#root");
  if (err.status === 401 && err.name === "session_required") { location.reload(); return; } // the gate serves the passkey sign-in page
  if (err.status === 401) {
    const b = html`<a class="btn btn-primary" href="${location.href}">Sign in again</a>`;
    mount(root, interstitial({ title: "Your session expired", lead: "Cloudflare Access needs you to sign in again. Nothing was lost; this page reloads where you were.", body: html`<div>${b}</div>`, requestId: err.requestId }));
    return;
  }
  if (err.name === "not_owner") {
    // whoami is refused with the same 403, so the identity comes from the error body ("Signed in as X. …").
    const email = state.whoami?.email ?? /^Signed in as (\S+?)\.?(?:\s|$)/.exec(err.message ?? "")?.[1] ?? null;
    mount(root, interstitial({ title: "This Ownsend belongs to another identity", lead: `Signed in as ${email ?? "another identity"}. Only the identity that completed setup can open the dashboard. Sign out of Cloudflare Access and sign in as the owner.`, body: html`<div class="col" style="gap: 8px"><a class="btn btn-primary" href="/cdn-cgi/access/logout" style="align-self: flex-start">Sign out</a><span class="meta">Lost the owner identity? The recovery procedure is in Settings › Owner, or in the README.</span></div>`, requestId: err.requestId }));
    return;
  }
  if (err.name === "owner_inconsistent") {
    const show = (rec) => {
      const ol = html`<ol class="inter-steps"></ol>`;
      for (const s of rec.steps) ol.append(html`<li>${/^wrangler/.test(s) ? codeBlock(s) : s}</li>`);
      mount(root, interstitial({ title: "Ownership records disagree", lead: rec.message, body: ol, requestId: err.requestId }));
    };
    show(RECOVERY); // the bundled copy first: /app/api/recovery sits behind the same owner gate and usually answers 503 here
    fetch(`${APP_BASE}/api/recovery`, { credentials: "same-origin", redirect: "manual" }).then((r) => (r.ok ? r.json() : null)).then((rec) => {
      if (rec && Array.isArray(rec.steps) && rec.steps.length && typeof rec.message === "string") show(rec);
    }).catch(() => { /* the bundled steps stay */ });
  }
}

/* ---------- Boot ---------- */

async function boot() {
  setAuthHandler(showInterstitial);
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented) return; // a screen handled the click itself (a Log row opens its drawer)
    const a = e.target.closest("a[href]");
    if (!a || a.target === "_blank" || a.hasAttribute("download") || a.hasAttribute("data-ext") || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith(APP_BASE) || url.pathname.startsWith(`${APP_BASE}/api/`)) return;
    e.preventDefault();
    if (url.pathname + url.search === location.pathname + location.search && url.hash) { location.hash = url.hash; return; }
    history.pushState(null, "", url.pathname + url.search + url.hash);
    route();
  });
  window.addEventListener("popstate", (ev) => route(ev));
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.matches("input, textarea, select, [contenteditable]") || t.closest("[role=dialog]"))) return;
    e.preventDefault();
    focusLogSearch();
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => state.renderTheme?.());
  // Preflight first: a broken install shows the checklist instead of the shell.
  try {
    const { data: pf } = await get("/api/preflight");
    if (!pf.ok && !location.pathname.startsWith(`${APP_BASE}/preflight`)) { navigate("/preflight", { replace: true }); return; }
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.name === "not_owner" || e.name === "owner_inconsistent")) return;
    // No backend (static preview): continue; screens show their errors.
  }
  // The team label is whoami's `team` or nothing; it is never derived from the email domain.
  try { const { data } = await get("/api/whoami"); state.whoami = { ...data, team: typeof data.team === "string" ? data.team : null }; }
  catch (e) { if (e instanceof ApiError && (e.status === 401 || e.name === "not_owner" || e.name === "owner_inconsistent")) return; state.whoami = { email: "", version: VERSION_FALLBACK }; }
  if (location.pathname === "/" || location.pathname === APP_BASE) history.replaceState(null, "", `${APP_BASE}/`);
  // An unfinished setup opens on its current step from the front door only; every other page stays reachable (steps link out to Domains).
  if (state.whoami?.setup_step && location.pathname === `${APP_BASE}/`) { navigate(`/setup/${state.whoami.setup_step}`, { replace: true }); return; }
  route();
}

export const fmt = { absUtc, relTime, num };
boot();
