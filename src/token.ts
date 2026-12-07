import type { Env } from "./env";
import { HttpError } from "./http";
import { open, seal, sha256Hex, type Sealed } from "./crypto";
import { nowIso } from "./ids";
import { auditStatement } from "./access";

/**
 * The owner's Cloudflare API token (spec §3.1): KV `token:v1`, AES-GCM under ENCRYPTION_KEY, never in D1, never returned.
 * **[A12]** The record also carries `account_id` (not secret): every Email Sending call is account-scoped and the token
 * itself does not say which account it belongs to.
 */
export interface TokenRecord extends Sealed { account_id: string; fingerprint: string; set_at: string }
export interface Credentials { token: string; accountId: string }

const KEY = "token:v1";

export async function getCredentials(env: Env): Promise<Credentials> {
  const rec = await env.KV.get<TokenRecord>(KEY, "json");
  if (!rec) throw new HttpError(503, "not_connected", "Courier has no Cloudflare API token yet. Finish the Connect step in the dashboard.");
  return { token: await open(env, rec), accountId: rec.account_id };
}

export async function tokenStatus(env: Env): Promise<{ connected: boolean; account_id?: string; fingerprint?: string; set_at?: string; checked_at?: string | null }> {
  const rec = await env.KV.get<TokenRecord>(KEY, "json");
  if (!rec) return { connected: false };
  const s = await env.DB.prepare("SELECT token_checked_at FROM settings WHERE id = 1").first<{ token_checked_at: string | null }>();
  return { connected: true, account_id: rec.account_id, fingerprint: rec.fingerprint, set_at: rec.set_at, checked_at: s?.token_checked_at ?? null };
}

/** Stores a verified token. `verify` is the caller's check against the Cloudflare API (done before storing). */
export async function storeToken(env: Env, token: string, accountId: string, actor: { sub: string; ip: string }, permissionsJson: string | null = null) {
  const fingerprint = (await sha256Hex(token)).slice(0, 16);
  const sealed = await seal(env, token);
  const now = nowIso();
  await env.KV.put(KEY, JSON.stringify({ ...sealed, account_id: accountId, fingerprint, set_at: now } satisfies TokenRecord));
  // The permission results belong to this token: written (or cleared) in the same batch as its fingerprint.
  await env.DB.batch([
    env.DB.prepare("UPDATE settings SET token_fingerprint = ?1, token_checked_at = ?2, token_permissions_json = ?3, updated_at = ?2 WHERE id = 1").bind(fingerprint, now, permissionsJson),
    auditStatement(env, actor.sub, "token.set", null, { account_id: accountId, fingerprint }, actor.ip),
  ]);
  return { fingerprint, set_at: now };
}

export async function forgetToken(env: Env, actor: { sub: string; ip: string }) {
  await env.KV.delete(KEY);
  await env.DB.batch([
    env.DB.prepare("UPDATE settings SET token_fingerprint = NULL, token_checked_at = NULL, token_permissions_json = NULL, updated_at = ?1 WHERE id = 1").bind(nowIso()),
    auditStatement(env, actor.sub, "token.forget", null, null, actor.ip),
  ]);
}
