import type { Env } from "./env";
import { HttpError } from "./http";
import { newId, nowIso, plusMs } from "./ids";
import { constantTimeEqual, randomBytes, sha256Hex, toBase64Url, toHex } from "./crypto";
import { recordRejection } from "./rejections";
import { audit } from "./access";

/**
 * `os_live_` + 8 hex (the prefix, shown in the dashboard) + `_` + 43 base64url
 * chars (32 random bytes). Keys minted before the rename start `cr_live_`/`cr_test_` and keep working: same
 * length, so the prefix is the first PREFIX_LEN characters of every form, and the stored prefix is the key's own.
 */
export const KEY_RE = /^(os|cr)_(live|test)_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
export const PREFIX_LEN = "os_live_".length + 8;
export type KeyMode = "live" | "test";

export interface MintedKey { full: string; prefix: string; hash: string; mode: KeyMode }

export async function mintKey(mode: KeyMode = "live"): Promise<MintedKey> {
  const prefix = `os_${mode}_${toHex(randomBytes(4))}`;
  const full = `${prefix}_${toBase64Url(randomBytes(32))}`;
  return { full, prefix, hash: await sha256Hex(full), mode };
}

export interface KeyRow { id: string; app_id: string; name: string | null; mode?: KeyMode; prefix: string; hash: string; state: "active" | "grace" | "revoked"; grace_until: string | null; last_used_at: string | null; revoked_at: string | null; created_at: string; updated_at: string }
export interface AppRow {
  id: string; name: string; description: string | null; state: "active" | "paused"; paused_reason: string | null; default_from: string | null;
  recipient_allow_json: string | null; body_retention: number; daily_budget_recipients: number | null; burst_per_minute: number | null;
  webhook_url: string | null; webhook_state: "off" | "active" | "failing"; is_system: number; archived_at: string | null; archive_json: string | null; created_at: string; updated_at: string;
}
export interface Authed { app: AppRow; key: KeyRow }

const LAST_USED_WRITE_MS = 5 * 60_000;

/**
 * Bearer authentication for /api/* (spec §5, §8): prefix lookup, constant-time hash compare, grace keys honoured until
 * `grace_until`, revoked use audited and recorded as a rejection, both bounded per IP. Never says which part failed.
 */
export async function authenticateKey(env: Env, authHeader: string | undefined, ip: string): Promise<Authed> {
  if (!authHeader) {
    await recordRejection(env, { reason: "missing_api_key", ip });
    throw new HttpError(401, "missing_api_key", "Missing API key in the Authorization header.");
  }
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader);
  const presented = m?.[1] ?? "";
  if (!KEY_RE.test(presented)) {
    await recordRejection(env, { reason: "invalid_api_key", detail: "malformed", ip });
    throw invalid();
  }
  const prefix = presented.slice(0, PREFIX_LEN);
  const hash = await sha256Hex(presented);
  const rows = await env.DB.prepare("SELECT * FROM keys WHERE prefix = ?1").bind(prefix).all<KeyRow>();
  // Compare against every candidate so timing does not depend on where the match sits.
  let match: KeyRow | null = null;
  for (const k of rows.results) if (constantTimeEqual(k.hash, hash)) match = k;
  if (!match) {
    await recordRejection(env, { key_prefix: prefix, reason: "invalid_api_key", detail: "unknown key", ip });
    throw invalid();
  }
  const now = nowIso();
  const usable = keyIsLive(match, now);
  if (!usable) {
    // One bound check covers both rows: the audit row is written only when the rejection was.
    const recorded = await recordRejection(env, { app_id: match.app_id, key_prefix: prefix, reason: "invalid_api_key", detail: match.state === "grace" ? "grace period over" : "revoked key", ip });
    if (recorded) await audit(env, `key:${match.id}`, "revoked_key_used", match.app_id, { prefix, state: match.state }, ip).catch(() => {});
    throw invalid();
  }
  const app = await env.DB.prepare("SELECT * FROM apps WHERE id = ?1").bind(match.app_id).first<AppRow>();
  if (!app || app.archived_at || app.is_system) {
    await recordRejection(env, { app_id: match.app_id, key_prefix: prefix, reason: "invalid_api_key", detail: app?.is_system ? "system app" : "app archived", ip });
    throw invalid();
  }
  if (!match.last_used_at || match.last_used_at < plusMs(now, -LAST_USED_WRITE_MS)) {
    await env.DB.prepare("UPDATE keys SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?3)").bind(now, match.id, plusMs(now, -LAST_USED_WRITE_MS)).run();
    match.last_used_at = now;
  }
  return { app, key: match };
}

const invalid = () => new HttpError(401, "invalid_api_key", "API key is invalid.");

/** Insert statement for a freshly minted key; callers batch it with their other writes. */
export function insertKeyStatement(env: Env, appId: string, k: MintedKey, id = newId("key"), name: string | null = null) {
  const now = nowIso();
  // Guarded: no key for an archived or system app, whatever a stale pre-read said (A3). Callers check meta.changes.
  return { id, stmt: env.DB.prepare("INSERT INTO keys (id, app_id, prefix, hash, state, created_at, updated_at, name, mode) SELECT ?1, ?2, ?3, ?4, 'active', ?5, ?5, ?6, ?7 FROM apps WHERE id = ?2 AND archived_at IS NULL AND is_system = 0").bind(id, appId, k.prefix, k.hash, now, name, k.mode) };
}

/** A key is live when active, or in grace with time left. */
export const keyIsLive = (k: { state: string; grace_until: string | null }, now = nowIso()) => k.state === "active" || (k.state === "grace" && !!k.grace_until && k.grace_until > now);
