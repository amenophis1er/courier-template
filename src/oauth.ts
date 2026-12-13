import { Hono } from "hono";
import { outbound } from "./outbound";
import type { Env } from "./env";
import { HttpError } from "./http";
import { randomBytes, sha256Hex, toBase64Url } from "./crypto";
import { nowIso } from "./ids";
import { openConnection, revokeOwnerToken, ACCESS_PREFIX, IDLE_MS, type OwnerScope } from "./ownertokens";
import { RESOURCE_PATH, SCOPES } from "./mcp-owner";
import { CORS } from "./mcp-transport";

/**
 * OAuth 2.1 for MCP clients wanting the owner server:
 * - Metadata: /.well-known/oauth-authorization-server (RFC 8414) and /.well-known/oauth-protected-resource/mcp/owner (RFC 9728).
 * - A client registers itself (RFC 7591; public clients only, PKCE S256 required).
 * - /oauth/authorize sends the browser to the dashboard's consent screen (/app/connect, behind Cloudflare Access, so the
 *   owner is who approves): it shows who asks and where the answer goes, and offers read-only or read-and-operate.
 * - /oauth/token trades the one-time code for a connection (an owner_tokens row of kind oauth), a 1-hour access token
 *   and a refresh token. Refresh tokens rotate; a used one presented again ends the connection (theft), except within a
 *   few seconds (a retry). Revoking the connection in Settings ends everything.
 */
export const CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
export const REFRESH_GRACE_MS = 30_000;
// Refresh tokens are looked up by hash alone, so ones issued as cr_or_ before the rename keep working.
export const REFRESH_PREFIX = "os_or_";
export const MAX_PENDING_CLIENTS = 500;
const REGISTER_PER_IP = { max: 10, windowS: 60 };

class OAuthError extends Error { constructor(readonly error: string, readonly description: string, readonly status = 400) { super(description); } }
const randomToken = (n = 32) => toBase64Url(randomBytes(n));

/** A redirect URI a client may register: https, or http on the loopback (native apps such as CLIs, RFC 8252). */
export function redirectAllowed(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
}
/** Whether `given` matches a registered URI: exactly, or on the loopback with any port (RFC 8252 §7.3). */
export function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  if (!redirectAllowed(given)) return false; // no fragment, no credentials, loopback http or https
  let g: URL; try { g = new URL(given); } catch { return false; }
  if (g.protocol !== "http:") return false;
  // Only the port may differ (RFC 8252 §7.3): same URI once the port is removed.
  g.port = "";
  return registered.some((r) => { try { const u = new URL(r); if (u.protocol !== "http:") return false; u.port = ""; return u.href === g.href; } catch { return false; } });
}
/** A client's own name, cleaned: no control, format or line characters, spaces collapsed. "Ownsend" (and the old name, Courier) are reserved. */
export function cleanName(name: string): string { return name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim().slice(0, 60); }
export function posesAsCourier(name: string): boolean { return /^(courier|ownsend|osend)/.test(name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")); }

const resourceOk = (origin: string, resource: string) => resource === origin || resource === `${origin}/` || resource === `${origin}${RESOURCE_PATH}`;

// ---------- The authorization request, as the consent screen and its POST see it ----------

export interface AuthorizeParams { response_type: string; client_id: string; redirect_uri: string; code_challenge: string; code_challenge_method: string; state?: string; scope?: string; resource?: string }

function parseAuthorize(raw: Record<string, unknown>): AuthorizeParams {
  const s = (k: string, max: number) => { const v = raw[k]; if (v === undefined || v === null || v === "") return undefined; if (typeof v !== "string" || v.length > max) throw new HttpError(400, "oauth_invalid_request", `${k} is not valid.`); return v; };
  const p = { response_type: s("response_type", 20), client_id: s("client_id", 2000), redirect_uri: s("redirect_uri", 2000), code_challenge: s("code_challenge", 128), code_challenge_method: s("code_challenge_method", 10), state: s("state", 2000), scope: s("scope", 200), resource: s("resource", 2000) };
  if (p.response_type !== "code" || !p.client_id || !p.redirect_uri || !p.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge) || p.code_challenge_method !== "S256") {
    throw new HttpError(400, "oauth_invalid_request", "This connection request is incomplete or not supported (it must use PKCE with S256).");
  }
  return p as AuthorizeParams;
}

// ---------- Client ID Metadata Documents: the client_id is an https URL serving the client's metadata ----------

const CIMD_MAX_BYTES = 16 * 1024;
const CIMD_TIMEOUT_MS = 5000;
/** A client_id that names its own metadata document: https, a host name (not an address), a path, nothing else. */
export function isCimdId(id: string): boolean {
  let u: URL; try { u = new URL(id); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || u.port || u.pathname === "/" || !u.pathname) return false;
  const h = u.hostname;
  // No addresses and no local names: the document must come from a public host (SSRF).
  if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[") || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".")) return false;
  return u.href === id;
}
/** Fetches and checks a client's metadata document, then records it as a client so codes and tokens can refer to it. */
async function cimdClient(env: Env, id: string): Promise<{ client_id: string; name: string; redirect_uris: string }> {
  const fail = (why: string) => new HttpError(400, "oauth_bad_client_metadata", `This app's metadata at ${new URL(id).host} could not be used: ${why}.`);
  let res: Response;
  try { res = await outbound.fetch(id, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(CIMD_TIMEOUT_MS) }); }
  catch { throw fail("it did not answer"); }
  if (res.status !== 200) throw fail(`it answered HTTP ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > CIMD_MAX_BYTES) throw fail("the document is too large");
  const reader = res.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  if (reader) {
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > CIMD_MAX_BYTES) { await reader.cancel().catch(() => {}); throw fail("the document is too large"); } chunks.push(value); } }
    catch (e) { if (e instanceof HttpError) throw e; throw fail("it stopped answering"); }
  }
  let doc: Record<string, unknown>;
  try { const bytes = new Uint8Array(size); let o = 0; for (const ch of chunks) { bytes.set(ch, o); o += ch.byteLength; } doc = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw fail("it is not JSON"); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw fail("it is not a JSON object");
  if (doc.client_id !== id) throw fail("its client_id is not its own address");
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every((u) => typeof u === "string" && u.length <= 512 && redirectAllowed(u))) throw fail("redirect_uris must be 1 to 10 https or loopback URIs");
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") throw fail("Ownsend accepts public clients only (token_endpoint_auth_method none)");
  const name = cleanName(typeof doc.client_name === "string" ? doc.client_name : "");
  if (!name) throw fail("client_name is missing");
  if (posesAsCourier(name)) throw fail("that name is reserved");
  const row = { client_id: id, name, redirect_uris: JSON.stringify(uris) };
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (client_id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris").bind(id, name, row.redirect_uris, nowIso()).run();
  return row;
}

/** Checks who asks and where the answer goes. A bad client or redirect is shown to the owner, never redirected to. */
export async function checkRequest(env: Env, origin: string, raw: Record<string, unknown>) {
  const params = parseAuthorize(raw);
  // A metadata-document client is fetched afresh on each request, so a changed document (new redirect, new name) takes effect.
  const cimd = isCimdId(params.client_id);
  const client = cimd ? await cimdClient(env, params.client_id) : await env.DB.prepare("SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?1").bind(params.client_id).first<{ client_id: string; name: string; redirect_uris: string }>();
  if (!client) throw new HttpError(400, "oauth_unknown_client", "This app is not registered with Ownsend.");
  if (!redirectMatches(JSON.parse(client.redirect_uris) as string[], params.redirect_uri)) throw new HttpError(400, "oauth_bad_redirect", "This app asked to send you somewhere it did not register.");
  if (params.resource && !resourceOk(origin, params.resource)) throw new HttpError(400, "oauth_bad_resource", "This request is for another service.");
  return { params, client: { id: client.client_id, name: client.name, redirect_host: new URL(params.redirect_uri).host, ...(cimd ? { id_host: new URL(client.client_id).host } : {}) }, wants_operate: (params.scope ?? "").split(" ").includes(SCOPES.operate) };
}

/** The owner's answer: a one-time code for the client, or access_denied. Returns where to send the browser. */
export async function answer(env: Env, req: Awaited<ReturnType<typeof checkRequest>>, ownerSub: string, choice: { approve: boolean; scope: OwnerScope }, origin: string): Promise<string> {
  const to = new URL(req.params.redirect_uri);
  if (req.params.state !== undefined) to.searchParams.set("state", req.params.state);
  to.searchParams.set("iss", origin);
  if (!choice.approve) { to.searchParams.set("error", "access_denied"); return to.toString(); }
  const code = randomToken();
  await env.DB.prepare("INSERT INTO oauth_codes (code_hash, client_id, owner_sub, redirect_uri, challenge, scope, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
    .bind(await sha256Hex(code), req.client.id, ownerSub, req.params.redirect_uri, req.params.code_challenge, choice.scope, new Date(Date.now() + CODE_TTL_MS).toISOString()).run();
  to.searchParams.set("code", code);
  return to.toString();
}

// ---------- Public endpoints (no cookie, no Access; reachable by MCP clients) ----------

type OEnv = { Bindings: Env; Variables: { requestId: string } };
/** Mounted at /.well-known and at /oauth (src/server.ts); both share the CORS and error handling below. */
export const oauthWellKnown = new Hono<OEnv>();
export const oauthEndpoints = new Hono<OEnv>();
const oauth = oauthEndpoints;
const originOf = (c: { env: Env; req: { url: string } }) => `https://${c.env.PUBLIC_HOST || new URL(c.req.url).host}`;

for (const app of [oauthWellKnown, oauthEndpoints]) {
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "86400" } });
    await next();
    for (const [k, v] of Object.entries(CORS)) c.res.headers.set(k, v);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    if (err instanceof OAuthError) return c.json({ error: err.error, error_description: err.description }, err.status as 400, { "Cache-Control": "no-store" });
    console.error("oauth", err instanceof Error ? err.message : String(err));
    return c.json({ error: "server_error" }, 500);
  });
}

oauthWellKnown.get("/oauth-authorization-server", (c) => {
  const o = originOf(c);
  return c.json({ issuer: o, authorization_endpoint: `${o}/oauth/authorize`, token_endpoint: `${o}/oauth/token`, registration_endpoint: `${o}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: [SCOPES.read, SCOPES.operate], authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true });
});
const resourceMetadata = (c: { env: Env; req: { url: string }; json: (b: unknown) => Response }) => { const o = originOf(c); return c.json({ resource: `${o}${RESOURCE_PATH}`, authorization_servers: [o], scopes_supported: [SCOPES.read, SCOPES.operate], bearer_methods_supported: ["header"], resource_name: "Ownsend (owner)" }); };
oauthWellKnown.get("/oauth-protected-resource", resourceMetadata);
oauthWellKnown.get(`/oauth-protected-resource${RESOURCE_PATH}`, resourceMetadata);

/** /oauth/authorize is the dashboard's consent screen: behind Access, so the owner is who approves. */
oauth.get("/authorize", (c) => c.redirect(`/app/connect${new URL(c.req.url).search}`, 302));

oauth.post("/register", async (c) => {
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const key = `oauth:reg:${ip}`; const now = Math.floor(Date.now() / 1000);
  let cur: { n: number; until: number } | null = null;
  try { cur = await c.env.KV.get<{ n: number; until: number }>(key, "json"); } catch { throw new OAuthError("temporarily_unavailable", "Registration is paused. Try again later.", 503); }
  const live = cur && cur.until > now ? cur : { n: 0, until: now + REGISTER_PER_IP.windowS };
  if (live.n >= REGISTER_PER_IP.max) throw new OAuthError("slow_down", "Too many registrations. Wait a minute.", 429);
  live.n += 1; await c.env.KV.put(key, JSON.stringify(live), { expirationTtl: 120 }).catch(() => {});
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const uris = body?.redirect_uris;
  const bad = () => new OAuthError("invalid_client_metadata", "Expected 1 to 5 redirect_uris (https, or http on the loopback) and a public client (token_endpoint_auth_method none).");
  if (!body || !Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every((u) => typeof u === "string" && u.length <= 512)) throw bad();
  if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") throw bad();
  if (!(uris as string[]).every(redirectAllowed)) throw new OAuthError("invalid_redirect_uri", "Every redirect URI must be https, or http on the loopback, without a fragment.");
  const name = cleanName(typeof body.client_name === "string" ? body.client_name : "") || new URL(uris[0] as string).host;
  if (posesAsCourier(name)) throw new OAuthError("invalid_client_metadata", "That name is reserved.");
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const pending = await c.env.DB.prepare("SELECT count(*) AS n FROM oauth_clients WHERE created_at > ?1 AND client_id NOT IN (SELECT oauth_client_id FROM owner_tokens WHERE oauth_client_id IS NOT NULL)").bind(dayAgo).first<{ n: number }>();
  if ((pending?.n ?? 0) >= MAX_PENDING_CLIENTS) throw new OAuthError("temporarily_unavailable", "Registration is paused. Try again later.", 503);
  const clientId = randomToken(16); const at = nowIso();
  await c.env.DB.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?1, ?2, ?3, ?4)").bind(clientId, name, JSON.stringify(uris), at).run();
  return c.json({ client_id: clientId, client_id_issued_at: Math.floor(Date.parse(at) / 1000), client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
});

/** A token request's fields: form-encoded per the spec (JSON accepted too). */
async function form(c: { req: { header: (k: string) => string | undefined; json: () => Promise<unknown>; parseBody: () => Promise<Record<string, unknown>> } }): Promise<Record<string, string>> {
  const type = c.req.header("content-type") ?? "";
  const body = type.includes("application/json") ? await c.req.json().catch(() => ({})) : await c.req.parseBody().catch(() => ({}));
  if (!body || typeof body !== "object") return {};
  return Object.fromEntries(Object.entries(body as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}
async function s256(verifier: string) { return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))); }

const tokenBody = (access: string, refresh: string, scope: OwnerScope) => ({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: scope === "operate" ? `${SCOPES.read} ${SCOPES.operate}` : SCOPES.read });
/** The inserts for a fresh access and refresh token, to run in a batch with whatever must hold together with them. */
async function tokenStatements(env: Env, connection: string) {
  const access = ACCESS_PREFIX + randomToken(); const refresh = REFRESH_PREFIX + randomToken(); const at = Date.now();
  const statements = [
    env.DB.prepare("INSERT INTO oauth_tokens (token_hash, kind, connection_id, expires_at, created_at) VALUES (?1, 'access', ?2, ?3, ?4)").bind(await sha256Hex(access), connection, new Date(at + ACCESS_TTL_MS).toISOString(), new Date(at).toISOString()),
    env.DB.prepare("INSERT INTO oauth_tokens (token_hash, kind, connection_id, expires_at, created_at) VALUES (?1, 'refresh', ?2, ?3, ?4)").bind(await sha256Hex(refresh), connection, new Date(at + REFRESH_TTL_MS).toISOString(), new Date(at).toISOString()),
  ];
  return { statements, access, refresh };
}
async function issuePair(env: Env, connection: string, scope: OwnerScope) {
  const t = await tokenStatements(env, connection);
  await env.DB.batch(t.statements);
  return tokenBody(t.access, t.refresh, scope);
}

oauth.post("/token", async (c) => {
  const f = await form(c); const at = nowIso();
  if (f.resource && !resourceOk(originOf(c), f.resource)) throw new OAuthError("invalid_target", "This token is for another service.");
  if (f.grant_type === "authorization_code") {
    if (!f.code || !f.code_verifier || !f.client_id || !f.redirect_uri) throw new OAuthError("invalid_request", "code, code_verifier, client_id and redirect_uri are required.");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(f.code_verifier)) throw new OAuthError("invalid_request", "code_verifier must be 43 to 128 unreserved characters.");
    // Used once: a replayed code finds it taken.
    const code = await c.env.DB.prepare("UPDATE oauth_codes SET used_at = ?1 WHERE code_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING client_id, owner_sub, redirect_uri, challenge, scope")
      .bind(at, await sha256Hex(f.code)).first<{ client_id: string; owner_sub: string; redirect_uri: string; challenge: string; scope: OwnerScope }>();
    if (!code || code.client_id !== f.client_id || code.redirect_uri !== f.redirect_uri || (await s256(f.code_verifier)) !== code.challenge) throw new OAuthError("invalid_grant", "The code is invalid, expired, already used, or does not match this request.");
    // The approval must still be the owner's: the dashboard owner at redemption time.
    const owner = await c.env.DB.prepare("SELECT owner_sub FROM settings WHERE id = 1").first<{ owner_sub: string | null }>();
    if (!owner?.owner_sub || owner.owner_sub !== code.owner_sub) throw new OAuthError("invalid_grant", "This approval was withdrawn.");
    const client = await c.env.DB.prepare("SELECT name FROM oauth_clients WHERE client_id = ?1").bind(code.client_id).first<{ name: string }>();
    // The connection and its first token pair in one batch: no connection without tokens, no tokens without a connection.
    let pair; try { pair = await openConnection(c.env, { clientId: code.client_id, clientName: client?.name ?? "agent", scope: code.scope, ownerSub: code.owner_sub }, (id) => tokenStatements(c.env, id)); }
    catch (e) { throw new OAuthError("invalid_grant", e instanceof HttpError ? e.message : "The connection could not be opened."); }
    return c.json(pair.tokens, 200, { "Cache-Control": "no-store" });
  }
  if (f.grant_type === "refresh_token") {
    if (!f.refresh_token || !f.client_id) throw new OAuthError("invalid_request", "refresh_token and client_id are required.");
    const hash = await sha256Hex(f.refresh_token);
    // Consumed only when it is live and belongs to this client's active connection: a wrong client_id spends nothing.
    const row = await c.env.DB.prepare(
      "UPDATE oauth_tokens SET used_at = ?1 WHERE token_hash = ?2 AND kind = 'refresh' AND used_at IS NULL AND expires_at > ?1 AND connection_id IN (SELECT id FROM owner_tokens WHERE oauth_client_id = ?3 AND state = 'active') RETURNING connection_id",
    ).bind(at, hash, f.client_id).first<{ connection_id: string }>();
    if (!row) {
      // A spent refresh token presented again by its client: someone else has it, so the connection ends (OAuth 2.1 §4.3.1), except within a few seconds (a retry). A revocation that fails is a server error, not a quiet pass.
      const used = await c.env.DB.prepare("SELECT o.connection_id, o.used_at FROM oauth_tokens o JOIN owner_tokens c ON c.id = o.connection_id WHERE o.token_hash = ?1 AND o.kind = 'refresh' AND o.used_at IS NOT NULL AND c.oauth_client_id = ?2").bind(hash, f.client_id).first<{ connection_id: string; used_at: string }>();
      if (used && Date.now() - Date.parse(used.used_at) > REFRESH_GRACE_MS) await revokeOwnerToken(c.env, used.connection_id, { sub: "oauth:refresh-reuse", ip: c.req.header("CF-Connecting-IP") ?? "" });
      throw new OAuthError("invalid_grant", "The refresh token is invalid, expired or already used.");
    }
    const conn = await c.env.DB.prepare("SELECT scope, COALESCE(last_used_at, created_at) AS active_at FROM owner_tokens WHERE id = ?1").bind(row.connection_id).first<{ scope: OwnerScope; active_at: string }>();
    if (!conn) throw new OAuthError("invalid_grant", "This connection has ended.");
    if (Date.now() - Date.parse(conn.active_at) > IDLE_MS) { await revokeOwnerToken(c.env, row.connection_id, { sub: "oauth:idle", ip: "" }); throw new OAuthError("invalid_grant", "This connection has ended."); }
    return c.json(await issuePair(c.env, row.connection_id, conn.scope), 200, { "Cache-Control": "no-store" });
  }
  throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
});


/** Daily: expired codes and tokens go (spent refresh tokens of live connections stay, as reuse evidence); a client never connected within a day of registering goes too. */
export function pruneOAuth(env: Env, at = new Date()) {
  const iso = at.toISOString(); const dayAgo = new Date(at.getTime() - 86_400_000).toISOString();
  return env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at < ?1 OR used_at IS NOT NULL").bind(iso),
    // Spent refresh tokens stay while their connection lives: presenting one again must still end the connection.
    env.DB.prepare("DELETE FROM oauth_tokens WHERE (expires_at < ?1 AND NOT (kind = 'refresh' AND used_at IS NOT NULL)) OR connection_id IN (SELECT id FROM owner_tokens WHERE state = 'revoked')").bind(iso),
    env.DB.prepare("DELETE FROM oauth_clients WHERE created_at < ?1 AND client_id NOT IN (SELECT oauth_client_id FROM owner_tokens WHERE oauth_client_id IS NOT NULL) AND client_id NOT IN (SELECT client_id FROM oauth_codes)").bind(dayAgo),
  ]);
}
