// Fetch wrapper for /app/api/*. JSON in and out; the Worker's error shape {statusCode, name, message} becomes an
// ApiError with name, message, status and requestId (X-Courier-Request-Id). The browser sends the page's Origin on
// mutations; the Worker refuses cross-origin writes with 403 bad_origin.
//
// USE_FIXTURES: endpoints the backend does not serve yet are answered from public/fixtures/*.js. Each entry is one
// line; delete the line when the route ships and the screen goes live without any other change. Keys are
// "METHOD path-pattern" where ":x" matches one segment and "*" matches the rest.

export class ApiError extends Error {
  constructor(status, name, message, requestId) {
    super(message || name || `HTTP ${status}`);
    this.status = status;
    this.name = name || "http_error";
    this.requestId = requestId ?? null;
  }
}

export const USE_FIXTURES = {
  "GET /api/overview": () => import("./fixtures/overview.js"),
  "GET /api/settings": () => import("./fixtures/settings.js"),
  "PATCH /api/settings": () => import("./fixtures/settings.js"),
  "POST /api/settings/token/test": () => import("./fixtures/settings.js"),
  "GET /api/jobs": () => import("./fixtures/settings.js"),
  "GET /api/dead-letters": () => import("./fixtures/settings.js"),
  "GET /api/account": () => import("./fixtures/overview.js"),
  "POST /api/account/refresh": () => import("./fixtures/overview.js"),
};

const BASE = "/app";
let onAuthError = null;
/** app.js registers the interstitial handler for 401 access_*, 403 not_owner and 503 owner_inconsistent. */
export function setAuthHandler(fn) { onAuthError = fn; }

/** decodeURIComponent that keeps a malformed segment (`%E0`) as typed instead of throwing URIError. */
export function decodeSegment(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function matchFixture(method, path) {
  const p = path.split("?")[0];
  for (const key of Object.keys(USE_FIXTURES)) {
    const [m, pat] = key.split(" ");
    if (m !== method) continue;
    const segs = pat.split("/"), got = p.split("/");
    let ok = true;
    const params = {};
    for (let i = 0; i < segs.length; i++) {
      if (segs[i] === "*") { ok = true; break; }
      if (segs[i] === undefined || got[i] === undefined) { ok = false; break; }
      if (segs[i].startsWith(":")) params[segs[i].slice(1)] = decodeSegment(got[i]);
      else if (segs[i] !== got[i]) { ok = false; break; }
      if (i === segs.length - 1 && got.length !== segs.length) ok = false;
    }
    if (ok) return { key, params, loader: USE_FIXTURES[key] };
  }
  return null;
}

/** Fixture answer: the module exports `handle(method, path, params, body, query)` returning data or throwing ApiError. */
async function fromFixture(fx, method, path, body) {
  const mod = await fx.loader();
  const url = new URL(path, "http://x");
  const query = Object.fromEntries(url.searchParams.entries());
  await new Promise((r) => setTimeout(r, 120 + Math.random() * 180)); // visible skeletons, not spinners
  const data = await mod.handle(method, url.pathname, fx.params, body, query);
  return { data, requestId: `req_fixture_${Math.random().toString(36).slice(2, 10)}`, fixture: true };
}

/**
 * request("GET", "/api/apps?archived=1") → { data, requestId }.
 * Throws ApiError. Auth/owner errors are also routed to the registered handler.
 */
export async function request(method, path, body) {
  const fx = matchFixture(method, path);
  if (fx) return fromFixture(fx, method, path, body);
  // The browser sets Origin itself on every non-GET request (it is a forbidden header name); the Worker checks it.
  const headers = { Accept: "application/json" };
  // redirect: "manual" makes an Access redirect to the team login visible as an opaqueredirect instead of a
  // cross-origin network failure, so it can be told apart from "Courier is unreachable".
  const init = { method, headers, credentials: "same-origin", redirect: "manual" };
  if (body !== undefined) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(BASE + path, init); }
  catch (e) { throw new ApiError(0, "network", "Could not reach Courier. Check the connection and try again.", null); }
  const requestId = res.headers.get("X-Courier-Request-Id");
  let data = null;
  const text = res.type === "opaqueredirect" ? "" : await res.text();
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  // An Access session that expired answers /app/api/* with a redirect or the login page, never JSON.
  const ct = res.headers.get("content-type") ?? "";
  if (res.type === "opaqueredirect" || res.redirected || (text && !/^application\/json\b/i.test(ct))) {
    const err = new ApiError(401, "access_expired", "Cloudflare Access needs you to sign in again.", requestId);
    onAuthError?.(err);
    throw err;
  }
  if (!res.ok) {
    const err = new ApiError(res.status, data?.name ?? `http_${res.status}`, data?.message ?? `Request failed (${res.status}).`, requestId);
    if ((res.status === 401 && /^access_/.test(err.name)) || (res.status === 403 && err.name === "not_owner") || (res.status === 503 && err.name === "owner_inconsistent")) {
      onAuthError?.(err);
    }
    throw err;
  }
  return { data, requestId };
}

export const get = (path) => request("GET", path);
export const post = (path, body) => request("POST", path, body ?? {});
export const patch = (path, body) => request("PATCH", path, body);
export const put = (path, body) => request("PUT", path, body);
export const del = (path) => request("DELETE", path);

/** True when the endpoint is still answered from fixtures (screens show a small "sample data" tag). */
export const isFixture = (method, path) => !!matchFixture(method, path);
