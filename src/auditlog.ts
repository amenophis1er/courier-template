import type { Env } from "./env";
import { HttpError } from "./http";
import { encodeCursor, decodeCursor } from "./webhooks";

/**
 * The audit log, read back: Settings › Activity and the owner MCP's search_audit. Writers are
 * audit()/auditStatement() across the code. Keys appear as prefixes and tokens as fingerprints, but webhook URLs are
 * recorded whole and may carry a secret in their path or query, so every URL in a detail is shown as its origin only.
 * Retention prunes rows after a year (jobs/retention FIXED_DAYS.audit).
 */

/** A plain sentence per action, for the dashboard and for agents. Unknown actions show their raw name. */
export const AUDIT_LABELS: Record<string, string> = {
  "passkey.login": "Signed in with a passkey",
  "session.once": "Signed in just this once (Cloudflare)",
  "passkey.register": "Added a passkey",
  "passkey.remove": "Removed a passkey",
  "passkey.claim": "Claimed with the claim code",
  "bootstrap_owner": "Became the owner",
  "not_owner": "Refused: not the owner",
  "auth.mode": "Changed the sign-in mode",
  "owner_token_create": "Created an agent token",
  "owner_token_revoke": "Revoked an agent connection",
  "owner_connection_open": "Connected an agent",
  "oauth_consent_approve": "Approved an agent's access",
  "oauth_consent_deny": "Denied an agent's access",
  "app.create": "Created an app",
  "app.update": "Changed an app",
  "app.pause": "Paused an app",
  "app.resume": "Resumed an app",
  "app.archive": "Archived an app",
  "app.unarchive": "Unarchived an app",
  "app.test": "Sent a test email",
  "app.grant.add": "Granted a domain to an app",
  "app.grant.remove": "Removed a domain from an app",
  "app.webhook_secret.rotate": "Rotated a webhook secret",
  "key.create": "Created an API key",
  "key.rotate": "Rotated an API key",
  "key.revoke": "Revoked an API key",
  "key.rename": "Renamed an API key",
  "revoked_key_used": "A revoked API key was used",
  "domain.create": "Added a domain",
  "domain.adopt": "Adopted an existing domain",
  "domain.stage": "Ran a domain onboarding stage",
  "domain.update": "Changed a domain",
  "domain.rules": "Changed inbound rules",
  "domain.receiving.enable": "Turned receiving on",
  "domain.receiving.disable": "Turned receiving off",
  "domain.remove": "Removed a domain",
  "destination.add": "Added a forwarding destination",
  "suppression.add": "Suppressed an address",
  "suppression.remove": "Removed a suppression",
  "suppression.refresh": "Refreshed the suppression list",
  "settings.update": "Changed settings",
  "token.set": "Connected the Cloudflare token",
  "token.forget": "Removed the Cloudflare token",
  "token.test": "Re-tested the Cloudflare token",
  "account.refresh": "Refreshed the account panel",
  "setup.claim": "Claimed the install",
  "setup.domain": "Chose the setup domain",
  "setup.test": "Sent the setup test email",
  "install_access": "Installed with Cloudflare Access",
  "install.bootstrap": "Installed with Cloudflare",
  "install.reenroll": "Re-issued the first passkey link",
  "install.recover": "Started a sign-in with Cloudflare",
  "setup.complete": "Finished setup",
  "alert.ack": "Acknowledged an alert",
  "delivery.replay": "Replayed a webhook delivery",
  "email.cancel": "Canceled a scheduled email",
  // Names older versions wrote.
  "app.grant": "Granted a domain to an app",
  "owner_token.revoke": "Revoked an agent connection",
};

/** Filter groups: the Activity page's chips and search_audit's group. */
export const AUDIT_GROUPS = {
  signin: ["passkey.login", "session.once", "passkey.register", "passkey.remove", "passkey.claim", "bootstrap_owner", "not_owner", "auth.mode", "install.recover", "install.reenroll"],
  agents: ["owner_token_create", "owner_token_revoke", "owner_token.revoke", "owner_connection_open", "oauth_consent_approve", "oauth_consent_deny"],
  apps: ["app.create", "app.update", "app.pause", "app.resume", "app.archive", "app.unarchive", "app.test", "app.grant.add", "app.grant.remove", "app.grant", "app.webhook_secret.rotate", "key.create", "key.rotate", "key.revoke", "key.rename", "revoked_key_used", "delivery.replay", "email.cancel"],
  domains: ["domain.create", "domain.adopt", "domain.stage", "domain.update", "domain.rules", "domain.receiving.enable", "domain.receiving.disable", "domain.remove", "destination.add", "suppression.add", "suppression.remove", "suppression.refresh"],
  settings: ["settings.update", "token.set", "token.forget", "token.test", "account.refresh", "setup.claim", "setup.domain", "setup.test", "setup.complete", "alert.ack", "install_access", "install.bootstrap"],
} as const;
export type AuditGroup = keyof typeof AUDIT_GROUPS;
export const ACTOR_KINDS = ["owner", "other", "system", "agent", "installer", "key"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export interface AuditQuery { group?: string | null; actor?: string | null; action?: string | null; target?: string | null; from?: string | null; to?: string | null; cursor?: string | null; limit?: number }

interface Row { id: string; actor: string; action: string; target: string | null; detail_json: string | null; ip: string | null; created_at: string; token_name: string | null; token_scope: string | null; target_name: string | null }

/** Who an actor is: the owner only when it is the owner's subject now; a refused stranger is "other". */
function actorKind(actor: string, ownerSub: string | null): ActorKind {
  if (actor === "installer") return "installer";
  if (actor === "system") return "system";
  if (actor.startsWith("owner_token:")) return "agent";
  if (actor.startsWith("key:")) return "key";
  return ownerSub && actor === ownerSub ? "owner" : "other";
}

/** An http(s) URL kept to its origin: a webhook's path or query may be its secret. Other values are kept. */
function maskUrls(v: unknown, depth = 0): unknown {
  if (typeof v === "string") {
    if (!/^https?:\/\//i.test(v)) return v;
    try { const u = new URL(v); return u.pathname === "/" && !u.search && !u.hash ? u.origin : `${u.origin}/…`; } catch { return v; }
  }
  if (depth > 6 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => maskUrls(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskUrls(x, depth + 1)]));
}

function iso(v: string | null | undefined, name: string): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, "invalid_parameter", `${name} must be an ISO time.`);
  return new Date(t).toISOString();
}

export async function searchAudit(env: Env, o: AuditQuery) {
  const limit = Math.min(Math.max(Math.trunc(o.limit ?? 50), 1), 200);
  const where: string[] = ["1 = 1"]; const binds: unknown[] = [];
  const bind = (v: unknown) => { binds.push(v); return `?${binds.length}`; };
  const ownerSub = (await env.DB.prepare("SELECT owner_sub FROM settings WHERE id = 1").first<string | null>("owner_sub")) ?? null;
  if (o.group) {
    const acts = Object.hasOwn(AUDIT_GROUPS, o.group) ? (AUDIT_GROUPS as Record<string, readonly string[]>)[o.group] : undefined;
    if (!acts) throw new HttpError(400, "invalid_parameter", `group is one of ${Object.keys(AUDIT_GROUPS).join(", ")}.`);
    // A group also takes every action of an agent when the group is agents: what a connection did, not only its lifecycle.
    const inList = `a.action IN (${acts.map((x) => bind(x)).join(", ")})`;
    where.push(o.group === "agents" ? `(${inList} OR a.actor LIKE 'owner\\_token:%' ESCAPE '\\')` : inList);
  }
  if (o.actor) {
    if (o.actor === "owner") where.push(`a.actor = ${bind(ownerSub ?? "")}`);
    else if (o.actor === "system") where.push("a.actor = 'system'");
    else if (o.actor === "other") where.push(`a.actor NOT IN ('installer', 'system', ${bind(ownerSub ?? "")}) AND a.actor NOT LIKE 'owner\\_token:%' ESCAPE '\\' AND a.actor NOT LIKE 'key:%'`);
    else if (o.actor === "agent") where.push("a.actor LIKE 'owner\\_token:%' ESCAPE '\\'");
    else if (o.actor === "installer") where.push("a.actor = 'installer'");
    else if (o.actor === "key") where.push("a.actor LIKE 'key:%'");
    else where.push(`a.actor = ${bind(o.actor)}`); // an exact actor: owner_token:<id>, key:<id>, the owner's subject
  }
  if (o.action) where.push(`a.action = ${bind(o.action)}`);
  if (o.target) where.push(`a.target = ${bind(o.target)}`);
  const from = iso(o.from, "from"), to = iso(o.to, "to");
  if (from) where.push(`a.created_at >= ${bind(from)}`);
  if (to) where.push(`a.created_at < ${bind(to)}`);
  if (o.cursor) {
    const [at, id] = decodeCursor(o.cursor);
    const pa = bind(at), pi = bind(id);
    where.push(`(a.created_at < ${pa} OR (a.created_at = ${pa} AND a.id < ${pi}))`);
  }
  const r = await env.DB.prepare(
    `SELECT a.id, a.actor, a.action, a.target, a.detail_json, a.ip, a.created_at, t.name AS token_name, t.scope AS token_scope,
            COALESCE(ap.name, dm.name) AS target_name
     FROM audit a LEFT JOIN owner_tokens t ON a.actor = 'owner_token:' || t.id
       LEFT JOIN apps ap ON ap.id = a.target LEFT JOIN domains dm ON dm.id = a.target
     WHERE ${where.join(" AND ")} ORDER BY a.created_at DESC, a.id DESC LIMIT ${limit + 1}`,
  ).bind(...binds).all<Row>();
  const rows = r.results.slice(0, limit);
  const last = rows[rows.length - 1];
  return { entries: rows.map((x) => view(x, ownerSub)), next_cursor: r.results.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
}

function view(r: Row, ownerSub: string | null) {
  let detail: unknown = null;
  try { detail = r.detail_json ? JSON.parse(r.detail_json) : null; } catch { detail = r.detail_json; } // a detail cut at 4 KB is not JSON
  detail = maskUrls(detail);
  const kind = actorKind(r.actor, ownerSub);
  const actorName = kind === "agent" ? (r.token_name ? `${r.token_name} (agent, ${r.token_scope})` : "An agent (connection since removed)")
    : kind === "installer" ? "Courier's installer" : kind === "key" ? "An app key" : kind === "system" ? "Courier (automatic)"
    : kind === "other" ? "Another identity" : "You";
  return { id: r.id, at: r.created_at, actor: r.actor, actor_kind: kind, actor_name: actorName, action: r.action, label: AUDIT_LABELS[r.action] ?? r.action, target: r.target, target_name: r.target_name, detail, ip: r.ip };
}
