import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse, type RegistrationResponseJSON, type AuthenticationResponseJSON, type AuthenticatorTransport } from "@simplewebauthn/server";
import type { Env } from "./env";
import { HttpError } from "./http";
import { newId, nowIso } from "./ids";
import { sha256Hex, toBase64Url, fromBase64, randomBytes, constantTimeEqual } from "./crypto";
import { audit, type Identity, type OwnerRecord } from "./access";
import { readJson, str, type Body } from "./validate";

/**
 * Passkeys. Three ways into the dashboard, `settings.auth_mode`:
 *   access   Cloudflare Access in front of /app, the owner is the first Access identity (the original protocol).
 *   passkey  No Zero Trust: the owner signs in with a passkey; the first registration needs proof of control of the
 *            Worker (the claim code, below) and creates the owner `pk_<id>`.
 *   both     Access at the edge and a passkey inside: the gate runs both checks; the passkey belongs to the Access owner.
 * NULL means undecided: Access when its secrets exist, else the public install page, which offers Access or a passkey.
 *
 * Claim code: the install page (or the recovery page) asks for a code bound to this browser (cookie + KV, one hour).
 * The owner sets the Worker variable CLAIM_CODE to it in the Cloudflare dashboard; the Worker then sees its own
 * variable equal to the browser's code, which only someone who can edit the Worker can arrange. A code set at deploy
 * can be typed instead. Either way a code is consumed by one registration. Proof opens a ten-minute ticket (cookie)
 * that allows exactly one registration: the first one on a fresh install, or a new passkey for the existing owner
 * (recovery: lost devices, or a new host after a custom domain, since a passkey is bound to the host it was made on).
 *
 * Sessions: cookie `courier_session` (HttpOnly, Secure, SameSite=Lax, Path=/app), random id, row keyed by its hash,
 * 30 days. Mutations are protected by the dashboard's Origin check; the auth endpoints check Origin themselves.
 * Tickets, challenges and spent codes live in D1 (`auth_tokens`) so that consuming one is atomic: a challenge or a
 * ticket is deleted in the same statement that reads it, and a code is spent by a primary-key insert in the same
 * transaction as the passkey it opened. Only the browser-bound claim codes (not proofs by themselves) and the rate
 * counters are in KV.
 */

export type AuthMode = "access" | "passkey" | "both";
/** The verifiers, behind one object so tests can stand in for the authenticator. */
export const webauthn = { verifyRegistrationResponse, verifyAuthenticationResponse };
/** A JSON body, or {} when the request has none. */
async function optionalJson(req: Request): Promise<Body> {
  const text = await req.text();
  if (!text.trim()) return {};
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v as Body : {}; } catch { throw new HttpError(400, "invalid_json", "The body is not valid JSON."); }
}
export const SESSION_TTL_MS = 30 * 24 * 3_600_000;
/** A session opened by the installer's Cloudflare sign-in without a passkey: a borrowed computer, so it ends the same day. */
export const ONCE_TTL_MS = 12 * 3_600_000;
const TICKET_TTL_S = 600, CODE_TTL_S = 3600, CHALLENGE_TTL_S = 300;
const COOKIE = { session: "courier_session", claim: "courier_claim", ticket: "courier_ticket", challenge: "courier_wa" } as const;
const PER_IP = { max: 8, windowS: 15 * 60 }; // per client only: a shared bucket would let strangers lock the owner out

// ---- Mode and owner -------------------------------------------------------------------------------------------------------

export interface AuthState { mode: AuthMode | null; access_configured: boolean; owner_sub: string | null; owner_email: string | null }

export async function authState(env: Env): Promise<AuthState> {
  const row = await env.DB.prepare("SELECT auth_mode, owner_sub, owner_email FROM settings WHERE id = 1").first<{ auth_mode: AuthMode | null; owner_sub: string | null; owner_email: string | null }>();
  const access_configured = !!(env.TEAM_DOMAIN && env.POLICY_AUD);
  let mode = row?.auth_mode ?? null;
  if (mode === null && access_configured) mode = "access"; // installs from before auth_mode existed
  return { mode, access_configured, owner_sub: row?.owner_sub ?? null, owner_email: row?.owner_email ?? null };
}

/** The mode the gate enforces: a mode that needs Access without its secrets fails closed. */
export function effectiveMode(s: AuthState): AuthMode | null {
  if ((s.mode === "access" || s.mode === "both") && !s.access_configured) throw new HttpError(503, "access_not_configured", "This Courier requires Cloudflare Access, but TEAM_DOMAIN and POLICY_AUD are not set. Restore the two secrets.");
  return s.mode;
}

// ---- Cookies ----------------------------------------------------------------------------------------------------------------

export function cookie(req: Request, name: string): string | null {
  const h = req.headers.get("Cookie") ?? "";
  for (const part of h.split(";")) { const [k, ...v] = part.trim().split("="); if (k === name) return v.join("="); }
  return null;
}
function setCookie(name: string, value: string, maxAgeS: number, secure: boolean): string {
  return `${name}=${value}; Path=/app; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
}
const clearCookie = (name: string, secure: boolean) => setCookie(name, "", 0, secure);
const isLocal = (host: string) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
const token = () => toBase64Url(randomBytes(32));

/** The host the browser sees: relying-party id (no port) and expected origin. */
export function rp(req: Request, env: Env) {
  const u = new URL(req.url);
  const host = env.PUBLIC_HOST && !isLocal(u.host) ? env.PUBLIC_HOST : u.host;
  const secure = isLocal(host) ? u.protocol === "https:" : true;
  return { host, rpID: host.replace(/:\d+$/, ""), origin: `${secure ? "https" : "http"}://${host}`, secure };
}

function sameOrigin(req: Request, env: Env) {
  const o = req.headers.get("Origin");
  let ok = false;
  try { ok = !!o && new URL(o).origin === rp(req, env).origin; } catch { ok = false; }
  if (!ok) throw new HttpError(403, "bad_origin", "Requests must come from the dashboard origin.");
}

// ---- One-use tokens in D1 ----------------------------------------------------------------------------------------------------

type TokenKind = "ticket" | "challenge" | "spent";
async function putToken(env: Env, kind: TokenKind, raw: string, payload: unknown, ttlS: number | null) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO auth_tokens (hash, kind, payload_json, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(await sha256Hex(raw), kind, JSON.stringify(payload ?? null), new Date(now).toISOString(), ttlS === null ? null : new Date(now + ttlS * 1000).toISOString()).run();
}
/** Read and delete in one statement: a token is used once, whatever runs in parallel. */
async function consumeToken<T>(env: Env, kind: TokenKind, raw: string): Promise<T | null> {
  const row = await env.DB.prepare("DELETE FROM auth_tokens WHERE hash = ?1 AND kind = ?2 AND (expires_at IS NULL OR expires_at > ?3) RETURNING payload_json").bind(await sha256Hex(raw), kind, nowIso()).first<{ payload_json: string }>();
  if (!row) return null;
  try { return JSON.parse(row.payload_json) as T; } catch { return null; }
}
async function peekToken<T>(env: Env, kind: TokenKind, raw: string): Promise<T | null> {
  const row = await env.DB.prepare("SELECT payload_json FROM auth_tokens WHERE hash = ?1 AND kind = ?2 AND (expires_at IS NULL OR expires_at > ?3)").bind(await sha256Hex(raw), kind, nowIso()).first<{ payload_json: string }>();
  if (!row) return null;
  try { return JSON.parse(row.payload_json) as T; } catch { return null; }
}
/** A spent code is a row with no payload: its presence is the fact. */
const isSpent = async (env: Env, codeN: string) => !!(await env.DB.prepare("SELECT 1 FROM auth_tokens WHERE hash = ?1 AND kind = 'spent'").bind(await sha256Hex(`spent:${codeN}`)).first());

// ---- Rate limit (shared shape with the install page's) -------------------------------------------------------------------

async function rateLimit(env: Env, scope: string, ip: string) {
  const now = Math.floor(Date.now() / 1000);
  type Counter = { n: number; until: number };
  const read = async (key: string, windowS: number): Promise<Counter> => {
    const cur = await env.KV.get<Counter>(key, "json").catch(() => null);
    return cur && typeof cur.n === "number" && typeof cur.until === "number" && cur.until > now ? cur : { n: 0, until: now + windowS };
  };
  const limits: [string, number, number][] = [[`${scope}:rl:${ip || "unknown"}`, PER_IP.max, PER_IP.windowS]];
  const counters = await Promise.all(limits.map(([k, , w]) => read(k, w)));
  for (const [i, [, max]] of limits.entries()) if (counters[i].n >= max) throw new HttpError(429, "too_many_requests", `Too many attempts. Try again in ${Math.max(1, Math.ceil((counters[i].until - now) / 60))} minutes.`);
  await Promise.all(limits.map(([k], i) => { const c = counters[i]; c.n += 1; return env.KV.put(k, JSON.stringify(c), { expirationTtl: Math.max(60, c.until - now) }); }));
}

// ---- Claim code -------------------------------------------------------------------------------------------------------------

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"; // no 0/O/1/I/L/U
function newCode(): string {
  const b = randomBytes(12);
  const s = Array.from(b, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
const normCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/(.{4})(?=.)/g, "$1-");

/** A code for this browser: shown on the page, to be set as the Worker variable CLAIM_CODE. */
export async function issueClaimCode(env: Env, req: Request, ip: string): Promise<Response> {
  sameOrigin(req, env);
  const { secure } = rp(req, env);
  // The same browser keeps its code while it lives: the owner sets the variable, deploys, and comes back (a reload,
  // a new tab) to the code they set. A new code only when there is none, or it expired.
  const have = cookie(req, COOKIE.claim);
  if (have) {
    const rec = await env.KV.getWithMetadata<{ code: string; at: string }>(`claim:v1:${await sha256Hex(have)}`, "json");
    if (rec.value && !(await isSpent(env, normCode(rec.value.code)))) {
      const left = Math.max(60, CODE_TTL_S - Math.round((Date.now() - Date.parse(rec.value.at)) / 1000));
      return Response.json({ code: rec.value.code, expires_in_s: left, variable: "CLAIM_CODE", reused: true }, { headers: { "Cache-Control": "no-store" } });
    }
  }
  await rateLimit(env, "claim:code", ip);
  const t = token(); const code = newCode();
  await env.KV.put(`claim:v1:${await sha256Hex(t)}`, JSON.stringify({ code, at: nowIso() }), { expirationTtl: CODE_TTL_S });
  return Response.json({ code, expires_in_s: CODE_TTL_S, variable: "CLAIM_CODE" }, { headers: { "Set-Cookie": setCookie(COOKIE.claim, t, CODE_TTL_S, secure), "Cache-Control": "no-store" } });
}

/** Proof: the Worker's CLAIM_CODE equals this browser's code, or the typed code equals it. Opens a registration ticket. */
export async function claim(env: Env, req: Request, ip: string): Promise<Response> {
  sameOrigin(req, env);
  const body = await optionalJson(req);
  const typed = str(body, "code", { max: 40 });
  await rateLimit(env, "claim", ip);
  const have = (env.CLAIM_CODE ?? "").trim();
  if (!have) throw new HttpError(409, "claim_code_unset", "The Worker has no CLAIM_CODE yet. Set the variable in the Cloudflare dashboard (Workers & Pages → this Worker → Settings → Variables and Secrets), deploy, then try again.");
  const haveN = normCode(have);
  let proven = false;
  if (typed) proven = constantTimeEqual(normCode(typed), haveN);
  else {
    const t = cookie(req, COOKIE.claim);
    const rec = t ? await env.KV.get<{ code: string }>(`claim:v1:${await sha256Hex(t)}`, "json") : null;
    if (!rec) throw new HttpError(409, "claim_code_expired", "This browser's code expired or was issued elsewhere. Get a new code and set CLAIM_CODE to it.");
    proven = constantTimeEqual(rec.code, haveN);
  }
  if (!proven) throw new HttpError(403, "claim_mismatch", typed ? "That is not the Worker's CLAIM_CODE." : "The Worker's CLAIM_CODE is not this browser's code yet. Variables apply on deploy; check the value and try again in a few seconds.");
  if (await isSpent(env, haveN)) throw new HttpError(409, "claim_code_used", "This CLAIM_CODE was already used for a registration. Get a new code and set CLAIM_CODE to it.");
  const { secure } = rp(req, env);
  const tk = token();
  await putToken(env, "ticket", tk, { code: haveN, ip }, TICKET_TTL_S);
  await audit(env, "installer", "passkey.claim", null, { typed: !!typed }, ip).catch(() => {});
  return Response.json({ ok: true, expires_in_s: TICKET_TTL_S }, { headers: { "Set-Cookie": setCookie(COOKIE.ticket, tk, TICKET_TTL_S, secure), "Cache-Control": "no-store" } });
}

/** The installer's enrollment ticket this browser holds, if any. */
export async function enrollmentOf(env: Env, req: Request): Promise<boolean> {
  return !!(await ticketOf(env, req))?.email && !(await authState(env)).owner_sub;
}

/** The browser's ticket, if live and its code not spent meanwhile (two browsers may have claimed the same typed code). */
async function ticketOf(env: Env, req: Request): Promise<{ raw: string; code: string; email?: string; recover?: string } | null> {
  const t = cookie(req, COOKIE.ticket);
  if (!t) return null;
  const rec = await peekToken<{ code: string; email?: string; recover?: string }>(env, "ticket", t);
  if (!rec || (await isSpent(env, rec.code))) return null;
  return { raw: t, code: rec.code, ...(rec.email ? { email: rec.email } : {}), ...(rec.recover ? { recover: rec.recover } : {}) };
}

// ---- Enrollment from the OAuth installer ------------------------------------------------------------------------------

/**
 * The installer proved control of the account (it uploaded this Worker), so it gets the same thing a claim code gives:
 * one ticket for the first registration. Its code is random and single-use like a claim code; the owner's email (from
 * the Cloudflare sign-in) travels with it so the registration does not ask again.
 */
export async function issueEnrollment(env: Env, email: string): Promise<{ raw: string; expires_in_s: number }> {
  const raw = token();
  await putToken(env, "ticket", raw, { code: `enroll:${token()}`, ip: "installer", email }, TICKET_TTL_S);
  return { raw, expires_in_s: TICKET_TTL_S };
}

/** The browser arrives from the installer with the enrollment ticket (a form POST, so it is not left in the URL). */
/**
 * Recovery through the installer: it proved control of the Worker (it put INSTALL_SECRET), which is what a claim code
 * proves. The ticket adds one passkey to the current owner and is worthless for anyone else, or once the owner changes.
 */
export async function issueRecovery(env: Env, ownerSub: string): Promise<{ raw: string; expires_in_s: number }> {
  const raw = token();
  await putToken(env, "ticket", raw, { code: `recover:${token()}`, ip: "installer", recover: ownerSub }, TICKET_TTL_S);
  return { raw, expires_in_s: TICKET_TTL_S };
}
export async function acceptEnrollment(env: Env, req: Request): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const raw = String(form?.get("t") ?? "");
  const rec = raw ? await peekToken<{ code: string; recover?: string }>(env, "ticket", raw) : null;
  const owner = (await authState(env)).owner_sub;
  // A recovery ticket opens the sign-in page's "register this device" for the owner it was made for; an enrollment
  // ticket, the first registration only.
  if (!rec || (await isSpent(env, rec.code)) || (rec.recover ? rec.recover !== owner : !!owner)) {
    return new Response("This enrollment link expired or was used. Open the installer again, or use the sign-in page's recovery.", { status: 410, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  const { secure } = rp(req, env);
  return new Response(null, { status: 303, headers: { Location: rec.recover ? "/app/" : "/app/enroll", "Set-Cookie": setCookie(COOKIE.ticket, raw, TICKET_TTL_S, secure), "Cache-Control": "no-store" } });
}

// ---- Sessions ---------------------------------------------------------------------------------------------------------------

export interface Session { owner_sub: string; passkey_id: string | null; created_at: string; expires_at: string; id_hash: string }

export async function sessionOf(env: Env, req: Request): Promise<Session | null> {
  const id = cookie(req, COOKIE.session);
  if (!id || !/^[A-Za-z0-9_-]{20,}$/.test(id)) return null;
  const h = await sha256Hex(id);
  const row = await env.DB.prepare("SELECT id_hash, owner_sub, passkey_id, created_at, last_seen_at, expires_at FROM sessions WHERE id_hash = ?1").bind(h).first<Session & { last_seen_at: string }>();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) { await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?1").bind(h).run().catch(() => {}); return null; }
  if (Date.now() - Date.parse(row.last_seen_at) > 3_600_000) await env.DB.prepare("UPDATE sessions SET last_seen_at = ?2 WHERE id_hash = ?1").bind(h, nowIso()).run().catch(() => {});
  return row;
}

/** A session no longer than the "just this once" one: opened on a borrowed computer, ended by the user or at expiry. */
export function isTemporary(s: Pick<Session, "created_at" | "expires_at">): boolean {
  return Date.parse(s.expires_at) - Date.parse(s.created_at) <= ONCE_TTL_MS + 60_000;
}

/** A session row to insert (alone, or in a caller's transaction) and the cookie that carries it. */
async function newSession(env: Env, req: Request, ownerSub: string, passkeyId: string | null, ip: string, ttlMs = SESSION_TTL_MS): Promise<{ stmt: D1PreparedStatement; cookie: string }> {
  const id = token();
  const now = nowIso();
  const stmt = env.DB.prepare("INSERT INTO sessions (id_hash, owner_sub, passkey_id, created_at, last_seen_at, expires_at, ua, ip) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7)")
    .bind(await sha256Hex(id), ownerSub, passkeyId, now, new Date(Date.now() + ttlMs).toISOString(), (req.headers.get("User-Agent") ?? "").slice(0, 200), ip);
  // A short session gets a browser-session cookie as well; the server's expiry is what actually ends it.
  const cookie = ttlMs === SESSION_TTL_MS ? setCookie(COOKIE.session, id, Math.floor(ttlMs / 1000), rp(req, env).secure)
    : `${COOKIE.session}=${id}; Path=/app; HttpOnly; SameSite=Lax${rp(req, env).secure ? "; Secure" : ""}`;
  return { stmt, cookie };
}
async function startSession(env: Env, req: Request, ownerSub: string, passkeyId: string | null, ip: string): Promise<string> {
  const s = await newSession(env, req, ownerSub, passkeyId, ip);
  await s.stmt.run();
  return s.cookie;
}

/**
 * "Sign in just this once" (a borrowed computer): the recovery ticket from the installer's Cloudflare sign-in opens a
 * twelve-hour session instead of registering a passkey. Same proof as recovery, nothing left on the device but a
 * session cookie, and the server ends the session after twelve hours at most. The ticket is consumed (and its code spent) before the session exists.
 */
export async function signInOnce(env: Env, req: Request, ip: string): Promise<Response> {
  sameOrigin(req, env);
  const raw = cookie(req, COOKIE.ticket);
  const st = await authState(env);
  if (st.mode === "access") throw new HttpError(409, "mode_is_access", "This Courier is protected by Cloudflare Access: sign in through Access.");
  const rec = raw ? await consumeToken<{ code: string; recover?: string }>(env, "ticket", raw) : null;
  const { secure } = rp(req, env);
  if (!rec?.recover || rec.recover !== st.owner_sub) {
    throw new HttpError(401, "ticket_expired", "This sign-in link expired or was used. Sign in with Cloudflare again.");
  }
  // The code is spent by a strict primary-key insert in the same transaction as the session: a registration that got
  // its grant from this ticket before it was consumed spends the same code, so only one of the two can commit.
  const sess = await newSession(env, req, rec.recover, null, ip, ONCE_TTL_MS);
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO auth_tokens (hash, kind, payload_json, created_at, expires_at) VALUES (?1, 'spent', NULL, ?2, NULL)").bind(await sha256Hex(`spent:${rec.code}`), nowIso()),
      sess.stmt,
    ]);
  } catch (e) {
    if (/UNIQUE constraint failed: auth_tokens/.test(e instanceof Error ? e.message : String(e))) throw new HttpError(401, "ticket_expired", "This sign-in link was just used to register a passkey. Sign in with it, or with Cloudflare again.");
    throw e;
  }
  const headers = new Headers({ "Cache-Control": "no-store", "Content-Type": "application/json" });
  headers.append("Set-Cookie", sess.cookie);
  headers.append("Set-Cookie", clearCookie(COOKIE.ticket, secure));
  await audit(env, rec.recover, "session.once", null, { via: "installer_recovery", hours: ONCE_TTL_MS / 3_600_000 }, ip).catch(() => {});
  return new Response(JSON.stringify({ ok: true, expires_in_s: ONCE_TTL_MS / 1000 }), { headers });
}

export async function logout(env: Env, req: Request): Promise<Response> {
  sameOrigin(req, env);
  const id = cookie(req, COOKIE.session);
  if (id) await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?1").bind(await sha256Hex(id)).run();
  return Response.json({ ok: true }, { headers: { "Set-Cookie": clearCookie(COOKIE.session, rp(req, env).secure), "Cache-Control": "no-store" } });
}

/** Every session of the owner but this one (Settings › Account › Sign out everywhere else). */
export async function revokeOtherSessions(env: Env, req: Request, ownerSub: string): Promise<number> {
  const id = cookie(req, COOKIE.session);
  const keep = id ? await sha256Hex(id) : "";
  const r = await env.DB.prepare("DELETE FROM sessions WHERE owner_sub = ?1 AND id_hash != ?2").bind(ownerSub, keep).run();
  return r.meta.changes ?? 0;
}

// ---- Registration -------------------------------------------------------------------------------------------------------------

interface PasskeyRow { id: string; owner_sub: string; public_key: string; counter: number; transports_json: string | null; device_type: string | null; backed_up: number; rp_id: string; name: string; created_at: string; last_used_at: string | null }
const transportsOf = (r: PasskeyRow): AuthenticatorTransport[] | undefined => { try { return r.transports_json ? JSON.parse(r.transports_json) : undefined; } catch { return undefined; } };

/**
 * Who may register: a ticket (fresh install or recovery), a session (adding a passkey), or in access/both mode the Access
 * owner (enabling the layered mode, or adding a passkey). `accessOwner` is the gate's verified owner identity when the
 * request passed Access, null otherwise.
 */
export type RegisterGrant = { kind: "ticket"; raw: string; code: string; email?: string; recover?: string } | { kind: "session"; owner_sub: string } | { kind: "access"; owner_sub: string; email: string };

export async function registerGrant(env: Env, req: Request, accessOwner: Identity | null): Promise<RegisterGrant> {
  const st = await authState(env);
  const s = await sessionOf(env, req);
  if (s && s.owner_sub === st.owner_sub && (!accessOwner || accessOwner.sub === s.owner_sub)) return { kind: "session", owner_sub: s.owner_sub };
  // Access alone is a grant only while Access is the whole gate: in the layered mode the passkey is the second factor,
  // and adding one must itself be behind a passkey session (or the claim code, for recovery).
  if (accessOwner && st.mode === "access") return { kind: "access", owner_sub: accessOwner.sub, email: accessOwner.email };
  const t = await ticketOf(env, req);
  // An installer enrollment ticket (it carries the email) opens only the first registration: once an owner exists,
  // any other ticket the installer issued (a retried bootstrap) is worthless.
  // A recovery ticket only for the owner it was made for (never a first registration: it carries no email).
  if (t && !(t.email && st.owner_sub) && (!t.recover || t.recover === st.owner_sub)) return { kind: "ticket", ...t };
  throw new HttpError(401, "registration_closed", "Registration needs the claim code (a fresh install or recovery), a signed-in session, or the Access owner.");
}

export async function registerOptions(env: Env, req: Request, grant: RegisterGrant): Promise<Response> {
  sameOrigin(req, env);
  const { rpID, secure } = rp(req, env);
  const st = await authState(env);
  const ownerSub = grant.kind === "ticket" ? st.owner_sub : grant.owner_sub;
  const existing = ownerSub ? (await env.DB.prepare("SELECT * FROM passkeys WHERE owner_sub = ?1").bind(ownerSub).all<PasskeyRow>()).results : [];
  const userName = st.owner_email || (grant.kind === "access" ? grant.email : "") || "owner";
  const options = await generateRegistrationOptions({
    rpName: "Courier", rpID, userName, userDisplayName: `Courier owner (${rpID})`,
    userID: new TextEncoder().encode(ownerSub ?? "pending") as Uint8Array<ArrayBuffer>,
    attestationType: "none", excludeCredentials: existing.map((p) => ({ id: p.id, transports: transportsOf(p) })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
  });
  const t = token();
  await putToken(env, "challenge", t, { challenge: options.challenge, purpose: "register" }, CHALLENGE_TTL_S);
  return Response.json({ options }, { headers: { "Set-Cookie": setCookie(COOKIE.challenge, t, CHALLENGE_TTL_S, secure), "Cache-Control": "no-store" } });
}

async function challengeOf(env: Env, req: Request, purpose: "register" | "login"): Promise<string> {
  const t = cookie(req, COOKIE.challenge);
  const rec = t ? await consumeToken<{ challenge: string; purpose: string }>(env, "challenge", t) : null; // read and deleted at once: one use
  if (!rec || rec.purpose !== purpose) throw new HttpError(400, "challenge_expired", "The passkey prompt took too long or was started elsewhere. Try again.");
  return rec.challenge;
}

export async function registerVerify(env: Env, req: Request, grant: RegisterGrant, ip: string): Promise<Response> {
  sameOrigin(req, env);
  const body = await readJson(req);
  const name = (str(body, "name", { max: 60 }) ?? "").trim() || "Passkey";
  const email = ((str(body, "email", { max: 254 }) ?? "").trim() || (grant.kind === "ticket" ? grant.email ?? "" : "")).toLowerCase();
  const response = body.response as RegistrationResponseJSON | undefined;
  if (!response || typeof response !== "object") throw new HttpError(422, "validation_error", "response (the registration result) is required.");
  const { rpID, origin, secure } = rp(req, env);
  const expectedChallenge = await challengeOf(env, req, "register");
  let v: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try { v = await webauthn.verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false }); }
  catch (e) { throw new HttpError(400, "registration_invalid", `The passkey could not be verified: ${e instanceof Error ? e.message : String(e)}`); }
  if (!v.verified || !v.registrationInfo) throw new HttpError(400, "registration_invalid", "The passkey could not be verified.");
  const { credential, credentialDeviceType, credentialBackedUp } = v.registrationInfo;

  const st = await authState(env);
  // A recovery ticket is bound to the owner it was made for, re-checked here (the grant was read before the body).
  if (grant.kind === "ticket" && grant.recover && st.owner_sub !== grant.recover) throw new HttpError(409, "owner_changed", "This recovery link was made for a previous owner. Start recovery again.");
  const current = grant.kind === "ticket" ? (grant.recover ?? st.owner_sub) : grant.owner_sub;
  const now = nowIso();
  const bootstrapped = !current;
  let ownerSub: string;
  if (!current) {
    if (grant.kind !== "ticket") throw new HttpError(409, "owner_required", "No owner yet; registration needs the claim code.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(422, "validation_error", "email is required on the first registration: it is where Courier sends alerts.");
    ownerSub = newId("pk");
  } else ownerSub = current;
  if (current && grant.kind === "ticket" && st.mode === "access") {
    throw new HttpError(409, "mode_is_access", "This Courier is protected by Cloudflare Access; passkeys are added from Settings › Account while signed in.");
  }
  // One transaction: the code is spent (a primary-key insert: a second registration on the same code fails the whole
  // batch), the ticket goes, the owner is created when there is none (conditional), the passkey is inserted. On a
  // bootstrap, whatever belonged to a previous owner (a wiped install) is removed; if another request won the owner,
  // that same statement removes this request's passkey, and the result says so.
  const stmts = [];
  if (grant.kind === "ticket") {
    stmts.push(env.DB.prepare("INSERT INTO auth_tokens (hash, kind, payload_json, created_at, expires_at) VALUES (?1, 'spent', NULL, ?2, NULL)").bind(await sha256Hex(`spent:${grant.code}`), now));
    stmts.push(env.DB.prepare("DELETE FROM auth_tokens WHERE hash = ?1 AND kind = 'ticket'").bind(await sha256Hex(grant.raw)));
  }
  const bootstrapAt = stmts.length;
  if (bootstrapped) stmts.push(env.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2, owner_set_at = ?3, auth_mode = 'passkey', updated_at = ?3 WHERE id = 1 AND owner_sub IS NULL").bind(ownerSub, email, now));
  // A recovery adds the passkey only if that owner is still the owner when the batch runs (the same transaction).
  const recovering = grant.kind === "ticket" && !!grant.recover;
  const passkeyAt = stmts.length;
  stmts.push(env.DB.prepare(recovering
    ? "INSERT INTO passkeys (id, owner_sub, public_key, counter, transports_json, device_type, backed_up, rp_id, name, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 WHERE (SELECT owner_sub FROM settings WHERE id = 1) = ?2"
    : "INSERT INTO passkeys (id, owner_sub, public_key, counter, transports_json, device_type, backed_up, rp_id, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)")
    .bind(credential.id, ownerSub, toBase64Url(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), credentialDeviceType, credentialBackedUp ? 1 : 0, rpID, name, now));
  if (bootstrapped) {
    stmts.push(env.DB.prepare("DELETE FROM passkeys WHERE owner_sub != (SELECT owner_sub FROM settings WHERE id = 1)"));
    stmts.push(env.DB.prepare("DELETE FROM sessions WHERE owner_sub != (SELECT owner_sub FROM settings WHERE id = 1)"));
  }
  let results: D1Result[];
  try { results = await env.DB.batch(stmts); }
  catch (e) {
    if (/UNIQUE constraint failed: auth_tokens/.test(e instanceof Error ? e.message : String(e))) throw new HttpError(409, "claim_code_used", "This CLAIM_CODE was just used by another registration. Get a new code and set CLAIM_CODE to it.");
    throw e;
  }
  if (recovering && !results[passkeyAt].meta.changes) throw new HttpError(409, "owner_changed", "This recovery link was made for a previous owner. Start recovery again.");
  if (bootstrapped) {
    if (!results[bootstrapAt].meta.changes) throw new HttpError(409, "owner_exists", "Another registration just created the owner. Reload and sign in, or use recovery.");
    await env.KV.put("owner:v1", JSON.stringify({ sub: ownerSub, email, set_at: now } satisfies OwnerRecord));
  }
  await audit(env, ownerSub, bootstrapped ? "bootstrap_owner" : "passkey.register", credential.id, { via: grant.kind === "ticket" && grant.recover ? "installer_recovery" : grant.kind, name, rp_id: rpID, ...(bootstrapped ? { email, mode: "passkey" } : {}) }, ip);
  const headers = new Headers({ "Cache-Control": "no-store" });
  // A ticket or Access registration signs the browser in as well (in `both` mode the gate wants a session too).
  if (grant.kind !== "session") headers.append("Set-Cookie", await startSession(env, req, ownerSub, credential.id, ip));
  if (grant.kind === "ticket") headers.append("Set-Cookie", clearCookie(COOKIE.ticket, secure));
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ ok: true, id: credential.id, name, bootstrapped, mode: bootstrapped ? "passkey" : st.mode }), { headers, status: 200 });
}

// ---- Login --------------------------------------------------------------------------------------------------------------------

export async function loginOptions(env: Env, req: Request): Promise<Response> {
  sameOrigin(req, env);
  const { rpID, secure } = rp(req, env);
  const st = await authState(env);
  if (!st.owner_sub) throw new HttpError(409, "no_owner", "No owner yet: this Courier has not been claimed.");
  const here = (await env.DB.prepare("SELECT * FROM passkeys WHERE owner_sub = ?1 AND rp_id = ?2").bind(st.owner_sub, rpID).all<PasskeyRow>()).results;
  const options = await generateAuthenticationOptions({ rpID, userVerification: "preferred", allowCredentials: here.map((p) => ({ id: p.id })) });
  const t = token();
  await putToken(env, "challenge", t, { challenge: options.challenge, purpose: "login" }, CHALLENGE_TTL_S);
  return Response.json({ options, registered_here: here.length }, { headers: { "Set-Cookie": setCookie(COOKIE.challenge, t, CHALLENGE_TTL_S, secure), "Cache-Control": "no-store" } });
}

export async function loginVerify(env: Env, req: Request, ip: string, accessOwner: Identity | null): Promise<Response> {
  sameOrigin(req, env);
  await rateLimit(env, "login", ip);
  const body = await readJson(req);
  const response = body.response as AuthenticationResponseJSON | undefined;
  if (!response || typeof response !== "object" || typeof response.id !== "string") throw new HttpError(422, "validation_error", "response (the authentication result) is required.");
  const { rpID, origin } = rp(req, env);
  const expectedChallenge = await challengeOf(env, req, "login");
  const [pk, st] = await Promise.all([env.DB.prepare("SELECT * FROM passkeys WHERE id = ?1").bind(response.id).first<PasskeyRow>(), authState(env)]);
  // Only the current owner's passkeys sign in: a passkey left from a wiped install (recovery procedure) is nobody's.
  if (!pk || pk.owner_sub !== st.owner_sub) throw new HttpError(401, "passkey_unknown", "This passkey is not registered here. If you lost your passkeys, use recovery.");
  // In the layered mode the passkey must belong to the identity that passed Access.
  if (accessOwner && pk.owner_sub !== accessOwner.sub) throw new HttpError(403, "passkey_not_owner", "This passkey belongs to a different owner.");
  let v: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    v = await webauthn.verifyAuthenticationResponse({
      response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false,
      credential: { id: pk.id, publicKey: Uint8Array.from(fromBase64(pk.public_key)) as Uint8Array<ArrayBuffer>, counter: pk.counter, transports: transportsOf(pk) },
    });
  } catch (e) { throw new HttpError(401, "login_invalid", `Sign-in failed: ${e instanceof Error ? e.message : String(e)}`); }
  if (!v.verified) throw new HttpError(401, "login_invalid", "Sign-in failed.");
  const now = nowIso();
  await env.DB.prepare("UPDATE passkeys SET counter = ?2, last_used_at = ?3 WHERE id = ?1").bind(pk.id, v.authenticationInfo.newCounter, now).run();
  const set = await startSession(env, req, pk.owner_sub, pk.id, ip);
  await audit(env, pk.owner_sub, "passkey.login", pk.id, { name: pk.name }, ip).catch(() => {});
  return Response.json({ ok: true }, { headers: { "Set-Cookie": set, "Cache-Control": "no-store" } });
}

// ---- Owner-side management (behind the gate) ---------------------------------------------------------------------------------

export async function listPasskeys(env: Env, ownerSub: string, req: Request) {
  const [pk, sess, st] = await Promise.all([
    env.DB.prepare("SELECT id, name, rp_id, device_type, backed_up, created_at, last_used_at FROM passkeys WHERE owner_sub = ?1 ORDER BY created_at").bind(ownerSub).all<Omit<PasskeyRow, "public_key" | "counter" | "transports_json" | "owner_sub">>(),
    env.DB.prepare("SELECT count(*) AS n FROM sessions WHERE owner_sub = ?1 AND expires_at > ?2").bind(ownerSub, nowIso()).first<{ n: number }>(),
    authState(env),
  ]);
  const cur = await sessionOf(env, req);
  return {
    mode: st.mode, access_configured: st.access_configured, host: rp(req, env).rpID,
    access_at_edge: !!req.headers.get("Cf-Access-Jwt-Assertion"), // this very request came through Zero Trust
    passkeys: pk.results.map((p) => ({ ...p, backed_up: !!p.backed_up, current: cur?.passkey_id === p.id })),
    sessions: sess?.n ?? 0, this_session: !!cur,
  };
}

export async function removePasskey(env: Env, ownerSub: string, id: string, actorIp: string) {
  const st = await authState(env);
  // The "not the last one" condition is inside the DELETE, so two removals at once cannot both pass it.
  const r = await env.DB.prepare("DELETE FROM passkeys WHERE id = ?1 AND owner_sub = ?2 AND (?3 = 'access' OR (SELECT count(*) FROM passkeys WHERE owner_sub = ?2) > 1)").bind(id, ownerSub, st.mode ?? "").run();
  if (!r.meta.changes) {
    const exists = await env.DB.prepare("SELECT 1 FROM passkeys WHERE id = ?1 AND owner_sub = ?2").bind(id, ownerSub).first();
    if (exists) throw new HttpError(409, "last_passkey", "This is the only passkey. Add another first, or switch the mode to Cloudflare Access only.");
    throw new HttpError(404, "not_found", "No such passkey.");
  }
  await env.DB.prepare("DELETE FROM sessions WHERE passkey_id = ?1").bind(id).run();
  await audit(env, ownerSub, "passkey.remove", id, null, actorIp);
}

export async function renamePasskey(env: Env, ownerSub: string, id: string, name: string) {
  const r = await env.DB.prepare("UPDATE passkeys SET name = ?3 WHERE id = ?1 AND owner_sub = ?2").bind(id, ownerSub, name).run();
  if (!r.meta.changes) throw new HttpError(404, "not_found", "No such passkey.");
}

/**
 * Switch the mode (Settings › Account). Any mode with a passkey in it needs one registered first. The owner identity
 * never changes: an Access owner who goes passkey-only keeps the Access subject (the passkeys are theirs), and can come
 * back while the Access secrets exist; an owner created by a passkey (`pk_…`) has no Access identity to return to.
 * Going passkey-only on an install with Access at the edge: Courier stops requiring Access, but Zero Trust keeps
 * asking until the Access application is deleted there; the secrets can then go.
 */
export async function setMode(env: Env, ownerSub: string, mode: string, actorIp: string): Promise<AuthMode> {
  const st = await authState(env);
  if (mode !== "access" && mode !== "both" && mode !== "passkey") throw new HttpError(422, "validation_error", "mode must be access, both or passkey.");
  if (mode !== "passkey" && !st.access_configured) throw new HttpError(409, "access_not_configured", "Cloudflare Access is not configured on this Worker; the mode cannot depend on it.");
  if (mode !== "passkey" && ownerSub.startsWith("pk_")) throw new HttpError(409, "mode_is_passkey", "This Courier's owner is a passkey identity; it cannot switch to Access.");
  if (mode !== "access") {
    const n = (await env.DB.prepare("SELECT count(*) AS n FROM passkeys WHERE owner_sub = ?1").bind(ownerSub).first<{ n: number }>())?.n ?? 0;
    if (!n) throw new HttpError(409, "passkey_required", "Register a passkey first; otherwise nobody could get in.");
  }
  await env.DB.prepare("UPDATE settings SET auth_mode = ?1, updated_at = ?2 WHERE id = 1").bind(mode, nowIso()).run();
  await audit(env, ownerSub, "auth.mode", null, { mode }, actorIp);
  return mode;
}

/** `/app/auth/state`: what the public pages need, nothing stored. */
export async function publicState(env: Env, req: Request, accessOwner: Identity | null) {
  const st = await authState(env);
  const s = await sessionOf(env, req);
  const { rpID } = rp(req, env);
  const here = st.owner_sub ? (await env.DB.prepare("SELECT count(*) AS n FROM passkeys WHERE owner_sub = ?1 AND rp_id = ?2").bind(st.owner_sub, rpID).first<{ n: number }>())?.n ?? 0 : 0;
  return { mode: st.mode, access_configured: st.access_configured, has_owner: !!st.owner_sub, logged_in: !!s && s.owner_sub === st.owner_sub && (!accessOwner || s.owner_sub === accessOwner.sub), access_owner: !!accessOwner, host: rpID, passkeys_here: here, ...(await (async () => { const t = await ticketOf(env, req); return { ticket: !!t, ...(t?.email && !st.owner_sub ? { enroll_email: t.email } : {}), ...(t?.recover && t.recover === st.owner_sub ? { recovery: true } : {}) }; })()), version: env.COURIER_VERSION };
}
