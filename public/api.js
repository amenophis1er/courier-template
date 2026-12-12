// Fetch wrapper for /app/api/*. JSON in and out; the Worker's error shape {statusCode, name, message} becomes an
// ApiError with name, message, status and requestId (X-Courier-Request-Id). The browser sends the page's Origin on
// mutations; the Worker refuses cross-origin writes with 403 bad_origin.
//
export class ApiError extends Error {
  constructor(status, name, message, requestId) {
    super(message || name || `HTTP ${status}`);
    this.status = status;
    this.name = name || "http_error";
    this.requestId = requestId ?? null;
  }
}

const BASE = "/app";
let onAuthError = null;
/** app.js registers the interstitial handler for 401 access_*, 403 not_owner and 503 owner_inconsistent. */
export function setAuthHandler(fn) { onAuthError = fn; }

/** decodeURIComponent that keeps a malformed segment (`%E0`) as typed instead of throwing URIError. */
export function decodeSegment(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * request("GET", "/api/apps?archived=1") → { data, requestId }.
 * Throws ApiError. Auth/owner errors are also routed to the registered handler.
 */
export async function request(method, path, body) {
  // The browser sets Origin itself on every non-GET request (it is a forbidden header name); the Worker checks it.
  const headers = { Accept: "application/json" };
  // redirect: "manual" makes an Access redirect to the team login visible as an opaqueredirect instead of a
  // cross-origin network failure, so it can be told apart from "Ownsend is unreachable".
  const init = { method, headers, credentials: "same-origin", redirect: "manual" };
  if (body !== undefined) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(BASE + path, init); }
  catch (e) { throw new ApiError(0, "network", "Could not reach Ownsend. Check the connection and try again.", null); }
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
    if (data?.details && typeof data.details === "object") err.details = data.details;
    if ((res.status === 401 && /^access_/.test(err.name)) || (res.status === 401 && err.name === "session_required") || (res.status === 403 && err.name === "not_owner") || (res.status === 503 && err.name === "owner_inconsistent")) {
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

