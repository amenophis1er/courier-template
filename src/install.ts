import { workerName as workerNameOf } from "./attlinks";
import type { Env } from "./env";
import { HttpError } from "./http";
import { readJson, str, type Body } from "./validate";
import { cfCall, CfError, CfTransportError } from "./cf";
import { resolveToken, PROBE_TIMEOUT_MS } from "./setup";
import { describe } from "./domains";
import { audit } from "./access";

/**
 * "Set up Access for me". Before TEAM_DOMAIN and POLICY_AUD exist the dashboard cannot be gated, so the public
 * finish-install page offers to do the three manual steps with a token pasted once: create the self-hosted Access
 * application for this host (path app and app/*), allow one email, read the team domain, and PUT the two Worker secrets.
 * The token is used for these calls and dropped; nothing of it is stored or logged. Every refusal names the step and
 * the permission it needs, and carries whatever values are already known (team domain, AUD) so the manual steps can finish.
 *
 * Guard rails: the token must reach the account that owns a Worker with this install's name (a stranger's token cannot
 * do anything to this install, only to their own account); the route exists only while the secrets are unset; attempts
 * are rate-limited per client and overall; and the flow is idempotent, so a retry after a partial failure reuses the
 * application it finds instead of creating a second one.
 */

export const ACCESS_APP_NAME = "Ownsend";
export const ACCESS_POLICY_NAME = "Owner";
export const ACCESS_SESSION = "24h";
const PER_IP = { max: 6, windowS: 15 * 60 };
const GLOBAL = { max: 30, windowS: 60 * 60 };

/** Permission groups the install token needs; the page builds the pre-filled token link from the same list. */
export const INSTALL_TOKEN_PERMISSIONS: [string, "read" | "edit"][] = [["access", "edit"], ["access_acct", "read"], ["workers_scripts", "edit"]];

export type InstallStep = "token" | "worker" | "organization" | "application" | "policy" | "secrets";
export interface InstallFailure { step: InstallStep; permission?: string; team_domain?: string; aud?: string; app_id?: string }

const STEP_PERMISSION: Record<InstallStep, string | undefined> = {
  token: undefined,
  worker: "Workers Scripts: Edit (the token must also be for the account that owns this Worker)",
  organization: "Access: Organizations, Identity Providers, and Groups: Read",
  application: "Access: Apps and Policies: Edit",
  policy: "Access: Apps and Policies: Edit",
  secrets: "Workers Scripts: Edit",
};

export class InstallError extends HttpError {
  constructor(status: number, name: string, message: string, public failure: InstallFailure, details?: Record<string, unknown>) { super(status, name, message, {}, details); }
}

const MANUAL = " The three steps by hand still work.";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const providerDown = (e: unknown) => e instanceof CfTransportError || (e instanceof CfError && (e.status >= 500 || e.status === 429));
const refused = (e: unknown) => e instanceof CfError && (e.status === 403 || e.status === 401);

/**
 * KV counters per client address and overall; charged only for well-formed requests, and a client already over its limit
 * costs one read and no write. Not atomic (approximate is fine); KV trouble is a 503 that points at the manual steps.
 */
export async function installRateLimit(env: Env, ip: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  type Counter = { n: number; until: number };
  const read = async (key: string, windowS: number): Promise<Counter> => {
    const raw = await env.KV.get(key); // a KV failure here propagates: the limiter fails closed
    let cur: Counter | null = null;
    try { cur = raw ? (JSON.parse(raw) as Counter) : null; } catch { cur = null; } // a corrupt value counts as fresh
    return cur && typeof cur.n === "number" && typeof cur.until === "number" && cur.until > now ? cur : { n: 0, until: now + windowS };
  };
  const limits: [string, number, number][] = [[`install:rl:${ip || "unknown"}`, PER_IP.max, PER_IP.windowS], ["install:rl:*", GLOBAL.max, GLOBAL.windowS]];
  try {
    // Both counters are read and judged before either is written: a refused attempt costs reads only.
    const counters = await Promise.all(limits.map(([key, , windowS]) => read(key, windowS)));
    for (const [i, [, max]] of limits.entries()) {
      const c = counters[i];
      if (c.n >= max) throw new HttpError(429, "too_many_requests", `Too many install attempts. Try again in ${Math.max(1, Math.ceil((c.until - now) / 60))} minutes.${MANUAL}`);
    }
    await Promise.all(limits.map(([key], i) => { const c = counters[i]; c.n += 1; return env.KV.put(key, JSON.stringify(c), { expirationTtl: Math.max(60, c.until - now) }); }));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(503, "rate_limit_unavailable", `Ownsend could not record the attempt (KV).${MANUAL}`);
  }
}

interface AccessPolicy { id: string; decision: string; precedence?: number; include?: Record<string, unknown>[]; require?: unknown[]; exclude?: unknown[] }
interface AccessApp { id: string; aud: string; type?: string; domain?: string; self_hosted_domains?: string[]; destinations?: { type?: string; uri?: string }[]; policies?: AccessPolicy[] }

/** An existing application is reused only when it covers nothing but this install: `<host>/app` and `<host>/app/*`. */
export function coversOnlyCourier(a: AccessApp, domain: string): boolean {
  const ours = new Set([domain, `${domain}/*`]);
  const dests = a.destinations ?? [];
  if (dests.some((d) => d.type && d.type !== "public")) return false; // a private-network or Worker destination: not ours
  const hosts = [a.domain, ...(a.self_hosted_domains ?? []), ...dests.map((d) => d.uri)].filter((x): x is string => !!x);
  return (a.type ?? "self_hosted") === "self_hosted" && hosts.length > 0 && hosts.every((h) => ours.has(h));
}

/** A policy that lets exactly this email in: allow, one include rule naming the email, nothing required or excluded. */
export function admitsExactly(p: AccessPolicy, email: string): boolean {
  const inc = p.include ?? [];
  return p.decision === "allow" && inc.length === 1 && (inc[0].email as { email?: string } | undefined)?.email?.toLowerCase() === email && !(p.require ?? []).length && !(p.exclude ?? []).length;
}

export interface InstallResult { ok: true; host: string; account_id: string; team_domain: string; app_id: string; reused_app: boolean; email: string }

/** The whole flow. `host` is where the dashboard lives (PUBLIC_HOST when set, else the request host). */
export async function setUpAccess(env: Env, body: Body, host: string, ip: string): Promise<InstallResult> {
  if (env.TEAM_DOMAIN && env.POLICY_AUD) throw new HttpError(409, "already_configured", "Access is already configured for this install.");
  const { email, token, wanted } = validateInstallBody(body);
  const redact = (m: string) => m.split(token).join("[token]");
  const workerName = await workerNameOf(env, host);
  const domain = `${host}/app`;

  // 1. The token: valid, active, one account.
  let account, call;
  try { ({ account, call } = await resolveToken(env, token, wanted, host)); }
  catch (e) { if (e instanceof HttpError) throw new InstallError(e.statusCode, e.name, redact(e.message), { step: "token" }, e.details); throw e; }
  // Redaction comes before truncation, so a token straddling the cut cannot leave a prefix behind.
  const why = (e: unknown) => redact(describe(e)).slice(0, 600);
  const fail = (step: InstallStep, e: unknown, known: Partial<InstallFailure> = {}): never => {
    const failure: InstallFailure = { step, permission: STEP_PERMISSION[step], ...known };
    if (providerDown(e)) throw new InstallError(502, "provider_error", `Cloudflare did not answer properly at the ${step} step: ${why(e)}`, failure);
    if (refused(e)) throw new InstallError(422, "token_permissions", `Cloudflare refused the ${step} step (${why(e)}). The token needs ${STEP_PERMISSION[step]}.`, failure);
    throw new InstallError(422, `${step}_failed`, `The ${step} step failed: ${why(e)}`, failure);
  };

  // 2. The token's account must have a Worker with this name; otherwise the token is for some other account and stops
  //    here. The secrets list is the JSON endpoint for that (GET /workers/scripts/{name} returns the raw bundle).
  try { await call<{ name: string }[]>("GET", `/accounts/{account_id}/workers/scripts/${encodeURIComponent(workerName)}/secrets`); }
  catch (e) {
    if (e instanceof CfError && e.status === 404) throw new InstallError(422, "worker_not_found", `Account ${account.id} (${account.name}) has no Worker named ${workerName}. Use a token for the account this Ownsend is deployed in.`, { step: "worker" });
    fail("worker", e);
  }

  // 3. The team domain.
  let teamDomain = "";
  try {
    const org = await call<{ auth_domain?: string }>("GET", "/accounts/{account_id}/access/organizations");
    const ad = org.result?.auth_domain ?? "";
    if (!ad) throw new InstallError(422, "zero_trust_not_set_up", "This account has no Zero Trust organization yet. Open https://one.dash.cloudflare.com/ once, pick a team name on the free plan, then try again.", { step: "organization" });
    teamDomain = `https://${ad}`;
  } catch (e) {
    if (e instanceof InstallError) throw e;
    // A fresh account answers 404, or 403 "access.api.error.not_enabled" (seen 8 Dec 2026): Zero Trust was never switched on.
    if (e instanceof CfError && (e.status === 404 || /not_enabled/i.test(e.message))) throw new InstallError(422, "zero_trust_not_set_up", "This account has no Zero Trust organization yet. Open https://one.dash.cloudflare.com/ once, pick a team name on the free plan, then try again.", { step: "organization" });
    fail("organization", e);
  }

  // 4. The application: reuse one already on this domain (a retry) if it covers nothing else, else create it.
  let app: AccessApp | undefined; let reused = false;
  try {
    let found: AccessApp | undefined; let complete = false;
    for (let page = 1; page <= 20 && !found; page++) {
      const r = await call<AccessApp[]>("GET", `/accounts/{account_id}/access/apps?domain=${encodeURIComponent(domain)}&per_page=100&page=${page}`);
      const list = r.result ?? [];
      found = list.find((a) => a.domain === domain || a.self_hosted_domains?.includes(domain) || a.destinations?.some((d) => d.uri === domain));
      if (list.length < 100) { complete = true; break; }
    }
    if (found && !coversOnlyCourier(found, domain)) throw new InstallError(422, "application_shared", `An Access application (${found.id}) already covers ${domain} together with other destinations. Ownsend will not change it; give Ownsend its own application by hand.`, { step: "application", team_domain: teamDomain, app_id: found.id });
    if (!found && !complete) throw new InstallError(422, "application_search_incomplete", `This account has too many Access applications to search for one on ${domain}.${MANUAL}`, { step: "application", team_domain: teamDomain });
    if (found) { app = found; reused = true; }
    else {
      const r = await call<AccessApp>("POST", "/accounts/{account_id}/access/apps", {
        name: ACCESS_APP_NAME, type: "self_hosted", domain, self_hosted_domains: [domain, `${domain}/*`],
        session_duration: ACCESS_SESSION, app_launcher_visible: false, auto_redirect_to_identity: false, skip_interstitial: true,
      });
      app = r.result;
    }
  } catch (e) { if (e instanceof InstallError) throw e; fail("application", e, { team_domain: teamDomain }); }
  if (!app?.id || !app.aud) throw new InstallError(502, "provider_error", "Cloudflare created the application but returned no id or AUD.", { step: "application", team_domain: teamDomain });
  const known = { team_domain: teamDomain, aud: app.aud, app_id: app.id };

  // 5. The policy: one that admits exactly this email, added unless already there (a policy that merely mentions the
  //    email but requires or excludes something else does not count). Precedence must be unique within the app.
  try {
    const existing: AccessPolicy[] = [];
    if (reused) {
      let complete = false;
      for (let page = 1; page <= 10; page++) {
        const list = (await call<AccessPolicy[]>("GET", `/accounts/{account_id}/access/apps/${app.id}/policies?per_page=100&page=${page}`)).result ?? [];
        existing.push(...list);
        if (list.length < 100) { complete = true; break; }
      }
      if (!complete) throw new InstallError(422, "policy_search_incomplete", `Application ${app.id} has too many policies to check.${MANUAL}`, { step: "policy", ...known });
    }
    if (!existing.some((p) => admitsExactly(p, email))) {
      const precedence = Math.max(0, ...existing.map((p) => p.precedence ?? 0)) + 1;
      await call("POST", `/accounts/{account_id}/access/apps/${app.id}/policies`, { name: ACCESS_POLICY_NAME, decision: "allow", include: [{ email: { email } }], precedence });
    }
  } catch (e) { if (e instanceof InstallError) throw e; fail("policy", e, known); }

  // 6. The two secrets. TEAM_DOMAIN first: with only POLICY_AUD set the gate still shows the install page (both are needed).
  try {
    for (const [name, text] of [["TEAM_DOMAIN", teamDomain], ["POLICY_AUD", app.aud]] as const) {
      await call("PUT", `/accounts/{account_id}/workers/scripts/${encodeURIComponent(workerName)}/secrets`, { name, text, type: "secret_text" });
    }
  } catch (e) { fail("secrets", e, known); }

  await audit(env, "installer", "install_access", app.id, { host, email, account_id: account.id, team_domain: teamDomain, reused_app: reused }, ip).catch(() => {});
  return { ok: true, host, account_id: account.id, team_domain: teamDomain, app_id: app.id, reused_app: reused, email };
}

export function validateInstallBody(body: Body): { email: string; token: string; wanted: string | null } {
  const email = (str(body, "email", { required: true, max: 254 }) ?? "").toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(422, "validation_error", "email must be an address like you@example.com.");
  const token = str(body, "token", { required: true, max: 512 })!;
  if (token.length < 20 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new HttpError(422, "token_invalid", "Paste the whole token: Cloudflare API tokens are 40 characters of letters, digits, - and _.");
  const wanted = str(body, "account_id", { max: 64 }) || null;
  return { email, token, wanted };
}

/**
 * Request handler glue: the body is validated before the attempt is charged, failures carry `failure` so the page can show
 * the step and the known values, and the token never appears in an answer even if Cloudflare echoed it in an error.
 */
export async function handleInstallAccess(env: Env, req: Request, host: string, ip: string): Promise<Response> {
  const body = await readJson(req);
  const { token } = validateInstallBody(body);
  const redact = (m: string) => m.split(token).join("[token]");
  await installRateLimit(env, ip);
  try {
    return Response.json(await setUpAccess(env, body, host, ip));
  } catch (e) {
    if (e instanceof InstallError) return Response.json({ statusCode: e.statusCode, name: e.name, message: redact(e.message), failure: e.failure, ...(e.details ? { details: e.details } : {}) }, { status: e.statusCode });
    if (e instanceof HttpError) throw new HttpError(e.statusCode, e.name, redact(e.message));
    throw e;
  }
}
