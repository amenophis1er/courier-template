// Passkey ceremonies for the public pages (install, login) and Settings › Account. Talks to /app/auth/*; the server
// keeps the challenge; the browser does the WebAuthn part. Public asset: served before the gate.
const b64u = { enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0)).buffer };

export class AuthError extends Error { constructor(status, name, message) { super(message || name); this.status = status; this.name = name || "auth_error"; } }

export async function call(path, body, method = "POST") {
  let r;
  try { r = await fetch(`/app${path}`, { method, headers: { "Content-Type": "application/json", Accept: "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}), credentials: "same-origin" }); }
  catch { throw new AuthError(0, "network", "Could not reach Courier. Check the connection and try again."); }
  const text = await r.text(); let d = null;
  try { d = text ? JSON.parse(text) : null; } catch { d = null; }
  if (!r.ok) throw new AuthError(r.status, d?.name, d?.message || `Request failed (${r.status}).`);
  return d;
}

export const supported = () => typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials;

// Options from the server are JSON (base64url fields); browsers that parse them natively do, the others get them converted.
function creationOptions(o) {
  if (window.PublicKeyCredential.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(o);
  return { ...o, challenge: b64u.dec(o.challenge), user: { ...o.user, id: b64u.dec(o.user.id) }, excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ ...c, id: b64u.dec(c.id) })) };
}
function requestOptions(o) {
  if (window.PublicKeyCredential.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(o);
  return { ...o, challenge: b64u.dec(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((c) => ({ ...c, id: b64u.dec(c.id) })) };
}
function credentialJson(cred) {
  if (typeof cred.toJSON === "function") return cred.toJSON();
  const r = cred.response, out = { id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults?.() ?? {}, authenticatorAttachment: cred.authenticatorAttachment ?? undefined, response: { clientDataJSON: b64u.enc(r.clientDataJSON) } };
  if (r.attestationObject) { out.response.attestationObject = b64u.enc(r.attestationObject); out.response.transports = r.getTransports?.() ?? []; }
  else { out.response.authenticatorData = b64u.enc(r.authenticatorData); out.response.signature = b64u.enc(r.signature); if (r.userHandle) out.response.userHandle = b64u.enc(r.userHandle); }
  return out;
}
function ceremonyError(e) {
  if (e instanceof AuthError) return e;
  const n = e?.name ?? "";
  if (n === "NotAllowedError") return new AuthError(0, "cancelled", "The passkey prompt was cancelled or timed out.");
  if (n === "InvalidStateError") return new AuthError(0, "already_registered", "This authenticator already holds a passkey for this Courier.");
  if (n === "SecurityError") return new AuthError(0, "origin", "This address cannot register passkeys (the page and the Worker's host differ).");
  return new AuthError(0, n || "webauthn", e?.message || "The passkey ceremony failed.");
}

/** Register a passkey. Needs a claim ticket (install, recovery), a session, or the Access owner. `email` on a fresh install. */
export async function registerPasskey({ name, email } = {}) {
  if (!supported()) throw new AuthError(0, "unsupported", "This browser does not support passkeys.");
  const { options } = await call("/auth/register/options");
  let cred;
  try { cred = await navigator.credentials.create({ publicKey: creationOptions(options) }); } catch (e) { throw ceremonyError(e); }
  if (!cred) throw new AuthError(0, "cancelled", "No passkey was created.");
  return call("/auth/register/verify", { response: credentialJson(cred), name, email });
}

/** Sign in with a passkey registered on this host. */
export async function loginPasskey() {
  if (!supported()) throw new AuthError(0, "unsupported", "This browser does not support passkeys.");
  const { options, registered_here } = await call("/auth/login/options");
  if (!registered_here) throw new AuthError(0, "none_here", "No passkey is registered for this address. If you moved Courier to a new domain or lost your devices, use recovery below.");
  let cred;
  try { cred = await navigator.credentials.get({ publicKey: requestOptions(options) }); } catch (e) { throw ceremonyError(e); }
  if (!cred) throw new AuthError(0, "cancelled", "No passkey was used.");
  return call("/auth/login/verify", { response: credentialJson(cred) });
}

export const logout = () => call("/auth/logout");
export const state = () => call("/auth/state", undefined, "GET");
export const claimCode = () => call("/auth/claim/code");
export const claim = (code) => call("/auth/claim", code ? { code } : {});
export const signInOnce = () => call("/auth/once");
