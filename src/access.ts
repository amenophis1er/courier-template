import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { Env } from "./env";
import { HttpError } from "./http";
import { nowIso, newId } from "./ids";

export interface Identity { sub: string; email: string; exp?: number }
export interface OwnerRecord { sub: string; email: string; set_at: string }

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function jwks(teamDomain: string) {
  let s = jwksCache.get(teamDomain);
  if (!s) {
    // jose caches the key set and refetches once on an unknown kid (spec §8).
    s = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), { cacheMaxAge: 60 * 60 * 1000 });
    jwksCache.set(teamDomain, s);
  }
  return s;
}

/** Verifies the Cloudflare Access JWT on the request. Fails closed: any problem is a 401. */
export async function verifyAccess(req: Request, env: Env): Promise<Identity> {
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) throw new HttpError(401, "access_required", "No Cloudflare Access token on the request.");
  if (!env.TEAM_DOMAIN || !env.POLICY_AUD) throw new HttpError(503, "access_not_configured", "TEAM_DOMAIN and POLICY_AUD must be set at deploy.");
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwks(env.TEAM_DOMAIN), { issuer: env.TEAM_DOMAIN, audience: env.POLICY_AUD, algorithms: ["RS256"] }));
  } catch {
    throw new HttpError(401, "access_invalid", "The Cloudflare Access token is invalid or expired.");
  }
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  const email = typeof payload.email === "string" ? payload.email : "";
  if (!sub) throw new HttpError(401, "access_invalid", "The Cloudflare Access token has no subject.");
  return { sub, email, exp: payload.exp };
}

export type OwnerCheck =
  | { kind: "owner"; identity: Identity; bootstrapped: boolean }
  | { kind: "inconsistent"; kv: OwnerRecord | null; d1: string | null }
  | { kind: "not_owner"; identity: Identity };

/**
 * Owner protocol (spec §2): owner is stored in KV `owner:v1` and `settings.owner_sub`.
 * Both set and equal → owner. Exactly one set → inconsistent (503, no re-bootstrap). Neither → first valid JWT becomes owner.
 */
export async function checkOwner(env: Env, identity: Identity, ip: string): Promise<OwnerCheck> {
  const [kv, row] = await Promise.all([
    env.KV.get<OwnerRecord>("owner:v1", "json"),
    env.DB.prepare("SELECT owner_sub FROM settings WHERE id = 1").first<{ owner_sub: string | null }>(),
  ]);
  const d1 = row?.owner_sub ?? null;
  if (kv && d1) {
    if (kv.sub === d1 && kv.sub === identity.sub) return { kind: "owner", identity, bootstrapped: false };
    if (kv.sub !== d1) return { kind: "inconsistent", kv, d1 };
    await audit(env, identity.sub, "not_owner", null, { email: identity.email }, ip);
    return { kind: "not_owner", identity };
  }
  if (kv || d1) return { kind: "inconsistent", kv, d1 };
  // Bootstrap: D1 first (conditional, so two first requests cannot both win), then KV.
  const at = nowIso();
  const res = await env.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2, owner_set_at = ?3, updated_at = ?3 WHERE id = 1 AND owner_sub IS NULL")
    .bind(identity.sub, identity.email, at).run();
  if (!res.meta.changes) {
    const again = await env.DB.prepare("SELECT owner_sub FROM settings WHERE id = 1").first<{ owner_sub: string }>();
    if (again?.owner_sub === identity.sub) return { kind: "owner", identity, bootstrapped: false };
    return { kind: "inconsistent", kv: null, d1: again?.owner_sub ?? null };
  }
  await env.KV.put("owner:v1", JSON.stringify({ sub: identity.sub, email: identity.email, set_at: at } satisfies OwnerRecord));
  await audit(env, identity.sub, "bootstrap_owner", null, { email: identity.email }, ip);
  return { kind: "owner", identity, bootstrapped: true };
}

export async function audit(env: Env, actor: string, action: string, target: string | null, detail: unknown, ip: string) {
  await auditStatement(env, actor, action, target, detail, ip).run();
}

/** The audit INSERT as a statement, so mutations can put it in the same D1 batch as their writes. */
export function auditStatement(env: Env, actor: string, action: string, target: string | null, detail: unknown, ip: string, id = newId("au")) {
  const detailJson = JSON.stringify(detail ?? null).slice(0, 4096);
  return env.DB.prepare("INSERT INTO audit (id, actor, action, target, detail_json, ip, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
    .bind(id, actor, action, target, detailJson, ip || null, nowIso());
}
