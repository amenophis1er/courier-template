import { DASH, UA, CfError } from "./cf";
import { seal, unseal, pkce, random, cookie, setCookie } from "./session";
import { preflight, runStep, revoke, hostCheck, validHost, validWorkerName, StepError, ALL_STEPS, SCOPES, type Deps, type Grant, type Ctx, type Step } from "./install";
import { api } from "./cf";
import { uninstallPlan, advance, openState, USTEPS, UNINSTALL_SCOPES, type UStep } from "./uninstall";
import { signIn, SIGNIN_SCOPES } from "./signin";

/**
 * The OAuth installer, under /install (installer/src/worker.ts puts it on its own host).
 *   GET  /install/login      PKCE, then Cloudflare's consent screen
 *   GET  /install/callback   code → token; the token goes into the visitor's browser, sealed, and nowhere else
 *   POST /install/api/preflight, /install/api/step, /install/api/signout
 *   POST /install/api/uninstall-plan, /install/api/uninstall-step
 *   GET  /install/login?then=signin, POST /install/api/signin       (the page at /signin/: Sign in with Cloudflare from
 *        Ownsend's sign-in page, a narrow grant in its own cookie, revoked as soon as it has done its one job)
 * Everything else is an asset.
 */
export interface InstallerEnv {
  ASSETS: Fetcher;
  INSTALLER_KEY: string;
  OAUTH_CLIENT_ID: string;
  PUBLIC_ORIGIN: string;
}

const PKCE_COOKIE = "ci_pkce", GRANT_COOKIE = "ci_grant", SIGNIN_COOKIE = "ci_signin";
type Then = "install" | "uninstall" | "signin";
const PAGES: Record<Then, string> = { install: "/install/", uninstall: "/uninstall/", signin: "/signin/" };
const SCOPES_FOR: Record<Then, string[]> = { install: SCOPES, uninstall: UNINSTALL_SCOPES, signin: SIGNIN_SCOPES };
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(v, { status, headers: { "Cache-Control": "no-store", ...headers } });
const fail = (status: number, code: string, message: string, link?: string) => json({ error: { code, message, ...(link ? { link } : {}) } }, status);

export function deps(env: InstallerEnv, fetcher: typeof fetch = fetch): Deps {
  return { fetch: (i, init) => fetcher(i, init), asset: (p) => env.ASSETS.fetch(new Request(new URL(p, env.PUBLIC_ORIGIN).toString())), key: env.INSTALLER_KEY };
}

export async function handle(req: Request, env: InstallerEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const redirectUri = `${env.PUBLIC_ORIGIN}/install/callback`;

  if (path === "/install/login" && req.method === "GET") {
    const { verifier, challenge } = await pkce();
    const asked = url.searchParams.get("then");
    const then: Then = asked === "uninstall" || asked === "signin" ? asked : "install";
    const state = random(18);
    const auth = new URL(`${DASH}/oauth2/auth`);
    auth.search = new URLSearchParams({ response_type: "code", client_id: env.OAUTH_CLIENT_ID, redirect_uri: redirectUri, scope: SCOPES_FOR[then].join(" "), state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    return new Response(null, { status: 302, headers: { Location: auth.toString(), "Set-Cookie": setCookie(PKCE_COOKIE, await seal(env.INSTALLER_KEY, "pkce", { verifier, state, then }, 900), 900), "Cache-Control": "no-store" } });
  }

  if (path === "/install/callback" && req.method === "GET") {
    const p = await unseal<{ verifier: string; state: string; then?: string }>(env.INSTALLER_KEY, "pkce", cookie(req, PKCE_COOKIE));
    const then: Then = p?.then === "uninstall" || p?.then === "signin" ? p.then : "install";
    const page = PAGES[then];
    const back = (q: string) => new Response(null, { status: 302, headers: { Location: `${page}?${q}`, "Set-Cookie": setCookie(PKCE_COOKIE, "", 0), "Cache-Control": "no-store" } });
    if (url.searchParams.get("error")) return back(`error=${encodeURIComponent(url.searchParams.get("error_description") || url.searchParams.get("error")!)}`);
    if (!p || !url.searchParams.get("code") || url.searchParams.get("state") !== p.state) return back("error=" + encodeURIComponent("The sign-in expired or was started in another tab. Start again."));
    const r = await fetcher(`${DASH}/oauth2/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": UA },
      body: new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code")!, redirect_uri: redirectUri, client_id: env.OAUTH_CLIENT_ID, code_verifier: p.verifier }),
    });
    const t = await r.json<{ access_token?: string; expires_in?: number; scope?: string; error_description?: string }>().catch(() => ({} as { access_token?: string; expires_in?: number; scope?: string; error_description?: string }));
    if (!r.ok || !t.access_token) return back("error=" + encodeURIComponent(`Cloudflare did not issue a token: ${t.error_description ?? `HTTP ${r.status}`}`));
    const ttl = Math.max(60, Math.min(3600, (t.expires_in ?? 3600) - 60));
    const headers = new Headers({ Location: `${page}?signed-in`, "Cache-Control": "no-store" });
    headers.append("Set-Cookie", setCookie(PKCE_COOKIE, "", 0));
    // The sign-in's narrow grant has its own cookie and purpose: it never stands in for an install's, nor the reverse.
    headers.append("Set-Cookie", then === "signin"
      ? setCookie(SIGNIN_COOKIE, await seal(env.INSTALLER_KEY, "signin-grant", { access_token: t.access_token, scope: t.scope } satisfies Grant, ttl), ttl)
      : setCookie(GRANT_COOKIE, await seal(env.INSTALLER_KEY, "grant", { access_token: t.access_token, scope: t.scope } satisfies Grant, ttl), ttl));
    return new Response(null, { status: 302, headers });
  }

  // The bundle is read through the ASSETS binding only; it is not published (it can be ahead of the released template).
  if (path.startsWith("/install/bundle/")) return new Response("Not found", { status: 404 });

  if (path.startsWith("/install/api/")) {
    if (req.method !== "POST") return fail(405, "method", "POST only.");
    const origin = req.headers.get("Origin");
    if (origin !== env.PUBLIC_ORIGIN) return fail(403, "bad_origin", "Requests must come from the installer page.");
    if (path === "/install/api/signin") {
      const g = await unseal<Grant>(env.INSTALLER_KEY, "signin-grant", cookie(req, SIGNIN_COOKIE));
      if (!g) return fail(401, "signed_out", "Sign in with Cloudflare first.");
      const raw = await req.json<unknown>().catch(() => null);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const d = deps(env, fetcher);
      const done = async () => { await revoke(d, env.OAUTH_CLIENT_ID, g.access_token); return { "Set-Cookie": setCookie(SIGNIN_COOKIE, "", 0) }; };
      try {
        const res = await signIn(d, g, body.host, body.state);
        return "enroll" in res ? json(res, 200, await done()) : json(res);
      } catch (e) {
        // Any refusal ends the sign-in: the grant is revoked, and a new attempt starts with a new sign-in.
        if (e instanceof StepError) return json({ error: { code: e.code, message: e.message, ...(e.link ? { link: e.link } : {}) } }, 409, await done());
        if (e instanceof CfError) return json({ error: { code: "cloudflare_error", message: `Cloudflare answered ${e.status}${e.code ? ` (${e.code})` : ""}: ${e.message}` } }, 502, await done());
        return json({ error: { code: "signin_failed", message: "The sign-in failed on ownsend.dev. Sign in again." } }, 500, await done());
      }
    }
    const grant = await unseal<Grant>(env.INSTALLER_KEY, "grant", cookie(req, GRANT_COOKIE));
    if (path === "/install/api/signout") {
      if (grant) await revoke(deps(env, fetcher), env.OAUTH_CLIENT_ID, grant.access_token);
      return json({ ok: true }, 200, { "Set-Cookie": setCookie(GRANT_COOKIE, "", 0) });
    }
    if (!grant) return fail(401, "signed_out", "Sign in with Cloudflare first (the sign-in lasts an hour).");
    const body = await req.json<Record<string, any>>().catch(() => ({} as Record<string, any>));
    const d = deps(env, fetcher);
    try {
      if (path === "/install/api/preflight") return json(await preflight(d, grant, typeof body.account_id === "string" ? body.account_id : undefined));
      if (path === "/install/api/host-check") {
        if (!/^[0-9a-f]{32}$/.test(body.account_id ?? "")) return fail(422, "bad_account", "Pick an account first.");
        const host = typeof body.hostname === "string" ? body.hostname.trim().toLowerCase().replace(/\.$/, "") : "";
        if (!validWorkerName(body.worker)) return fail(422, "bad_worker", "That name cannot be a Worker's: lowercase letters, digits and inner hyphens, at most 63.");
        return json(await hostCheck(api(d.fetch, grant.access_token), body.account_id, host, body.worker));
      }
      if (path === "/install/api/step") {
        const step = body.step as Step;
        if (!ALL_STEPS.includes(step)) return fail(422, "bad_step", "Unknown step.");
        const ctx = body.ctx as Ctx;
        if (!ctx || !/^[0-9a-f]{32}$/.test(ctx.account_id ?? "") || !validWorkerName(ctx.worker) || typeof ctx.email !== "string" || (ctx.mode !== undefined && ctx.mode !== "update" && ctx.mode !== "enroll" && ctx.mode !== "recover") || (ctx.custom_host !== undefined && !validHost(ctx.custom_host)) || (ctx.return_host !== undefined && !validHost(ctx.return_host))) return fail(422, "bad_context", "The install context is incomplete; start again.");
        const res = await runStep(d, grant, step, ctx);
        if (step === "finish") {
          await revoke(d, env.OAUTH_CLIENT_ID, grant.access_token);
          return json(res, 200, { "Set-Cookie": setCookie(GRANT_COOKIE, "", 0) });
        }
        return json(res);
      }
      if (path === "/install/api/uninstall-plan") return json(await uninstallPlan(d, grant, typeof body.account_id === "string" ? body.account_id : undefined, typeof body.worker === "string" && body.worker ? body.worker : undefined));
      if (path === "/install/api/uninstall-step") {
        const step = body.step as UStep;
        if (!USTEPS.includes(step)) return fail(422, "bad_step", "Unknown step.");
        // Only the inventory the plan sealed (account-bound, one hour) is acted on; nothing the browser names.
        const st = await openState(env.INSTALLER_KEY, body.account_id, body.sealed);
        if (!st) return fail(422, "plan_expired", "The uninstall plan is missing or over an hour old. Check the account again.");
        const res = await advance(d, grant, step, st);
        if (step === "finish") {
          await revoke(d, env.OAUTH_CLIENT_ID, grant.access_token);
          return json(res, 200, { "Set-Cookie": setCookie(GRANT_COOKIE, "", 0) });
        }
        return json(res);
      }
      return fail(404, "not_found", "No such installer call.");
    } catch (e) {
      if (e instanceof StepError) return fail(409, e.code, e.message, e.link);
      if (e instanceof CfError) {
        if (e.status === 401 || e.code === 10000 || e.code === 9109) return fail(401, "grant_refused", `Cloudflare refused the sign-in's token (${e.message}). It may have expired: sign in again; the run resumes where it stopped.`);
        return fail(502, "cloudflare_error", `Cloudflare answered ${e.status}${e.code ? ` (${e.code})` : ""} on ${e.path.replace(/[0-9a-f]{32}/g, "{account}")}: ${e.message}`);
      }
      throw e;
    }
  }
  return env.ASSETS.fetch(req);
}

export default { fetch: (req: Request, env: InstallerEnv) => handle(req, env) } satisfies ExportedHandler<InstallerEnv>;
