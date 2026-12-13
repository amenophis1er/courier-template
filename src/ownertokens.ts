import type { Env } from "./env";
import { HttpError } from "./http";
import { randomBytes, sha256Hex, toBase64Url, toHex } from "./crypto";
import { newId, nowIso } from "./ids";
import { auditStatement } from "./access";
import { str, type Body } from "./validate";

/**
 * Owner connections: what lets an agent operate Ownsend through the owner MCP server. A row is
 * either a manual token issued from Settings (shown once, stored as a SHA-256 hash with a prefix for display) or an
 * OAuth connection approved on the consent page (src/oauth.ts), whose access tokens live in oauth_tokens. Two scopes:
 * `read` sees what the dashboard sees; `operate` may also do what the dashboard's forms do (the OPERATE_TOOLS
 * of src/mcp-owner.ts: apps, keys, domains, rules, suppressions, templates, alert settings). Neither reaches the dashboard itself (Access JWTs only) nor the app API (app keys only).
 */
export type OwnerScope = "read" | "operate";
export interface OwnerTokenRow { id: string; kind: "manual" | "oauth"; name: string; prefix: string | null; hash: string | null; scope: OwnerScope; state: "active" | "revoked"; oauth_client_id: string | null; created_by: string; last_used_at: string | null; revoked_at: string | null; created_at: string }
export interface OwnerTokenView { id: string; kind: "manual" | "oauth"; name: string; prefix: string | null; scope: OwnerScope; state: "active" | "revoked"; created_at: string; last_used_at: string | null; revoked_at: string | null }

export const MAX_ACTIVE = 50;
export const MANUAL_PREFIX = "os_owner_";
export const ACCESS_PREFIX = "os_oa_";
/** Tokens issued before the rename keep working: cr_owner_ manual tokens and cr_oa_ access tokens. */
const OLD_MANUAL_PREFIX = "cr_owner_";
const OLD_ACCESS_PREFIX = "cr_oa_";
/** A connection unused this long ends: a forgotten one does not live forever. */
export const IDLE_MS = 90 * 24 * 60 * 60_000;
const LAST_USED_WRITE_MS = 5 * 60_000;

export const view = (t: OwnerTokenRow): OwnerTokenView => ({ id: t.id, kind: t.kind, name: t.name, prefix: t.prefix, scope: t.scope, state: t.state, created_at: t.created_at, last_used_at: t.last_used_at, revoked_at: t.revoked_at });

export async function listOwnerTokens(env: Env): Promise<OwnerTokenView[]> {
  const r = await env.DB.prepare("SELECT * FROM owner_tokens ORDER BY created_at DESC").all<OwnerTokenRow>();
  return r.results.map(view);
}

async function checkRoom(env: Env) {
  const active = await env.DB.prepare("SELECT count(*) AS n FROM owner_tokens WHERE state = 'active'").first<{ n: number }>();
  if ((active?.n ?? 0) >= MAX_ACTIVE) throw new HttpError(409, "too_many_tokens", `At most ${MAX_ACTIVE} active owner connections; revoke one first.`);
}

export async function mintOwnerToken(env: Env, body: Body, actor: { sub: string; ip: string }): Promise<{ token: OwnerTokenView; secret: string }> {
  const name = str(body, "name", { required: true, max: 64 })!;
  const scope = str(body, "scope", { required: true })!;
  if (scope !== "read" && scope !== "operate") throw new HttpError(422, "validation_error", "scope must be read or operate.");
  await checkRoom(env);
  const prefix = `${MANUAL_PREFIX}${toHex(randomBytes(4))}`;
  const secret = `${prefix}_${toBase64Url(randomBytes(32))}`;
  const id = newId("ot"); const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO owner_tokens (id, kind, name, prefix, hash, scope, state, created_by, created_at) VALUES (?1, 'manual', ?2, ?3, ?4, ?5, 'active', ?6, ?7)").bind(id, name, prefix, await sha256Hex(secret), scope, actor.sub, now),
    auditStatement(env, actor.sub, "owner_token_create", id, { name, scope, prefix }, actor.ip),
  ]);
  const row = (await env.DB.prepare("SELECT * FROM owner_tokens WHERE id = ?1").bind(id).first<OwnerTokenRow>())!;
  return { token: view(row), secret };
}

/** An OAuth connection for an approved client (src/oauth.ts), with its first tokens in the same batch. */
export async function openConnection<T extends { statements: D1PreparedStatement[]; access: string; refresh: string }>(env: Env, o: { clientId: string; clientName: string; scope: OwnerScope; ownerSub: string }, withTokens: (id: string) => Promise<T>): Promise<{ row: OwnerTokenRow; tokens: { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string } }> {
  await checkRoom(env);
  const id = newId("ot"); const now = nowIso();
  const t = await withTokens(id);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO owner_tokens (id, kind, name, scope, state, oauth_client_id, created_by, created_at) VALUES (?1, 'oauth', ?2, ?3, 'active', ?4, ?5, ?6)").bind(id, o.clientName.slice(0, 64), o.scope, o.clientId, o.ownerSub, now),
    auditStatement(env, o.ownerSub, "owner_connection_open", id, { client: o.clientName, scope: o.scope, client_id: o.clientId }, ""),
    ...t.statements,
  ]);
  const row = (await env.DB.prepare("SELECT * FROM owner_tokens WHERE id = ?1").bind(id).first<OwnerTokenRow>())!;
  return { row, tokens: { access_token: t.access, token_type: "Bearer", expires_in: 3600, refresh_token: t.refresh, scope: o.scope === "operate" ? "courier.read courier.operate" : "courier.read" } };
}

/** Ends a connection: revoked, and every OAuth token it had is gone. Idempotent. */
export async function revokeOwnerToken(env: Env, id: string, actor: { sub: string; ip: string }): Promise<OwnerTokenView> {
  const row = await env.DB.prepare("SELECT * FROM owner_tokens WHERE id = ?1").bind(id).first<OwnerTokenRow>();
  if (!row) throw new HttpError(404, "not_found", "No such owner token.");
  if (row.state === "revoked") return view(row);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE owner_tokens SET state = 'revoked', revoked_at = ?2 WHERE id = ?1").bind(id, now),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE connection_id = ?1").bind(id),
    auditStatement(env, actor.sub, "owner_token_revoke", id, { name: row.name, kind: row.kind, prefix: row.prefix }, actor.ip),
  ]);
  return view({ ...row, state: "revoked", revoked_at: now });
}

/**
 * Bearer → the active connection, or 401. A manual token is looked up by its hash; an OAuth access token through
 * oauth_tokens (unexpired). A connection idle for 90 days is over. Same error names as the app key path.
 */
export async function authenticateOwnerToken(env: Env, authHeader: string | undefined): Promise<OwnerTokenRow> {
  if (!authHeader) throw new HttpError(401, "missing_api_key", "Send an owner token as Authorization: Bearer <token>, or connect through OAuth.");
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader);
  const presented = m?.[1] ?? "";
  const nowMs = Date.now(); const now = new Date(nowMs).toISOString();
  let row: OwnerTokenRow | null = null;
  if (presented.startsWith(MANUAL_PREFIX) || presented.startsWith(OLD_MANUAL_PREFIX)) {
    row = await env.DB.prepare("SELECT * FROM owner_tokens WHERE hash = ?1 AND kind = 'manual'").bind(await sha256Hex(presented)).first<OwnerTokenRow>();
  } else if (presented.startsWith(ACCESS_PREFIX) || presented.startsWith(OLD_ACCESS_PREFIX)) {
    row = await env.DB.prepare("SELECT c.* FROM oauth_tokens o JOIN owner_tokens c ON c.id = o.connection_id WHERE o.token_hash = ?1 AND o.kind = 'access' AND o.expires_at > ?2").bind(await sha256Hex(presented), now).first<OwnerTokenRow>();
  } else {
    throw new HttpError(401, "invalid_api_key", "This endpoint takes an owner token (os_owner_…) or an OAuth access token, not an app key.");
  }
  if (!row || row.state !== "active") throw new HttpError(401, "invalid_api_key", "The token is not valid, expired or revoked.");
  if (nowMs - Date.parse(row.last_used_at ?? row.created_at) > IDLE_MS) throw new HttpError(401, "invalid_api_key", "This connection was unused for 90 days and has ended.");
  if (!row.last_used_at || nowMs - Date.parse(row.last_used_at) > LAST_USED_WRITE_MS) {
    await env.DB.prepare("UPDATE owner_tokens SET last_used_at = ?2 WHERE id = ?1").bind(row.id, now).run().catch(() => {});
  }
  return row;
}
