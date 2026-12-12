import { Hono } from "hono";
import type { Env } from "../env";
import { verifyAccess, checkOwner, type Identity } from "../access";
import { HttpError, clientIp } from "../http";
import { routes, RECOVERY, type AppEnv } from "./routes";
import { preflight } from "../preflight";
import { rememberHost, workerName } from "../attlinks";
import { handleInstallAccess } from "../install";
import * as pk from "../passkeys";
import { bootstrap, bootstrapped, reenroll, recover } from "../bootstrap";
import { UPDATE_URL } from "../settings";

/**
 * Dashboard: every request under /app/* passes the gate first (spec §1, §2, §8; A32 for passkeys), then a JSON route
 * under /app/api/* or a static asset. Assets are never served unauthenticated. The gate depends on the auth mode:
 *   undecided  nothing protects /app yet: the public install page (Access or a passkey) and the auth endpoints only
 *   access     Cloudflare Access JWT + owner protocol
 *   passkey    a session cookie from a passkey sign-in; without one the public login page
 *   both       Access JWT + owner protocol, then a session cookie whose owner is that identity
 */
export const app = new Hono<AppEnv>();

const PUBLIC_ASSETS = new Set(["/favicon.svg", "/login.html", "/auth.js", "/tokens.css", "/components.css", "/front.css"]);
const asset = (c: { env: Env; req: { url: string } }, path: string) => c.env.ASSETS.fetch(new Request(new URL(path, c.req.url).toString()));

async function accessOwner(c: { env: Env; req: { raw: Request } }, ip: string): Promise<Identity> {
  const identity = await verifyAccess(c.req.raw, c.env);
  const check = await checkOwner(c.env, identity, ip);
  if (check.kind === "inconsistent") throw new HttpError(503, "owner_inconsistent", RECOVERY.message);
  if (check.kind === "not_owner") throw new HttpError(403, "not_owner", `Signed in as ${identity.email}. This install has a different owner, so the dashboard is not available to you. The attempt was recorded.`);
  return identity;
}

/** The passkey endpoints, reachable in every mode; what each allows depends on the mode and on who asks. */
async function authEndpoint(c: { env: Env; req: { raw: Request; method: string } }, path: string, ip: string, viaAccess: Identity | null): Promise<Response | null> {
  const env = c.env, req = c.req.raw, m = c.req.method;
  // installer/recover_url: the sign-in page offers "Recover with Cloudflare" for a Ownsend the installer made.
  if (path === "/auth/state" && m === "GET") return Response.json({ ...(await pk.publicState(env, req, viaAccess)), installer: await bootstrapped(env), recover_url: new URL("/install/", UPDATE_URL).href, signin_url: new URL("/signin/", UPDATE_URL).href }, { headers: { "Cache-Control": "no-store" } });
  if (m !== "POST") return null;
  switch (path) {
    case "/auth/claim/code": return pk.issueClaimCode(env, req, ip);
    case "/auth/claim": return pk.claim(env, req, ip);
    case "/auth/register/options": return pk.registerOptions(env, req, await pk.registerGrant(env, req, viaAccess));
    case "/auth/register/verify": return pk.registerVerify(env, req, await pk.registerGrant(env, req, viaAccess), ip);
    case "/auth/login/options": return pk.loginOptions(env, req);
    case "/auth/login/verify": return pk.loginVerify(env, req, ip, viaAccess);
    case "/auth/logout": return pk.logout(env, req);
    case "/auth/once": return pk.signInOnce(env, req, ip);
  }
  return null;
}

/** The enroll page. auto-trailing-slash html_handling serves enroll.html at /enroll and answers /enroll.html with a redirect. */
async function enrollPage(c: Parameters<typeof asset>[0]) {
  for (const p of ["/enroll", "/enroll.html"]) { const r = await asset(c, p); if (r.status === 200) return r; }
  throw new HttpError(500, "enroll_page_missing", "The enroll page is missing from the deployed assets.");
}

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname.replace(/^\/app\/?/, "/");
  const ip = clientIp(c);
  if (PUBLIC_ASSETS.has(path)) return asset(c, path);
  // The OAuth installer, in every mode: each refuses by itself once there is an owner or the ticket is gone.
  if (path === "/install/bootstrap" && c.req.method === "POST") return bootstrap(c.env, c.req.raw, ip);
  if (path === "/install/reenroll" && c.req.method === "POST") return reenroll(c.env, c.req.raw, ip);
  if (path === "/install/recover" && c.req.method === "POST") return recover(c.env, c.req.raw, ip);
  if (path === "/install/enroll" && c.req.method === "POST") return pk.acceptEnrollment(c.env, c.req.raw);
  // The installer posts here; a reload or a typed address arrives as GET, which has no ticket: the install page is the way on.
  if (path === "/install/enroll" && c.req.method === "GET") return c.redirect("/app/", 303);
  const state = await pk.authState(c.env);
  const mode = pk.effectiveMode(state);
  if (path === "/enroll" && c.req.method === "GET" && !state.owner_sub) return enrollPage(c);

  if (mode === null) {
    // Nothing protects /app yet (a fresh deploy-button install): the public "finish the install" page, which offers
    // Access or a passkey (the claim code); it names the hostname and reveals nothing stored.
    // Installed by the OAuth installer: the browser holding its enrollment ticket gets the passkey page. Any other
    // browser gets the regular install page, whose ways in (a claim code set as a Worker secret, Access with an account
    // token) each prove control of the Worker or the account: the way back when the installer's link has expired.
    if ((path === "/" || path === "/index.html") && (await bootstrapped(c.env)) && (await pk.enrollmentOf(c.env, c.req.raw))) return enrollPage(c);
    if (path === "/install/access" && c.req.method === "POST") return handleInstallAccess(c.env, c.req.raw, c.env.PUBLIC_HOST || new URL(c.req.url).host, ip);
    if (path === "/install.json") {
      c.executionCtx.waitUntil(rememberHost(c.env, new URL(c.req.url).host).catch(() => {}));
      const pf = await preflight(c.env);
      return c.json({ installer: await bootstrapped(c.env), finish_url: UPDATE_URL, host: c.env.PUBLIC_HOST || new URL(c.req.url).host, worker_name: await workerName(c.env, new URL(c.req.url).host), version: c.env.COURIER_VERSION, checks: pf.checks.filter((x) => !/TEAM_DOMAIN|POLICY_AUD/.test(x.item)) });
    }
    const r = await authEndpoint(c, path, ip, null);
    if (r) return r;
    if (path === "/" || path === "/index.html") {
      // auto-trailing-slash html_handling serves install.html at /install and answers /install.html with a 307; try the canonical path first.
      for (const p of ["/install", "/install.html"]) { const r = await asset(c, p); if (r.status === 200) return r; }
      throw new HttpError(500, "install_page_missing", "The install page is missing from the deployed assets.");
    }
    throw new HttpError(503, "access_not_configured", "Ownsend is not protected yet. Open /app/ to finish the install.");
  }

  let identity: Identity;
  if (mode === "passkey") {
    const r = await authEndpoint(c, path, ip, null);
    if (r) return r;
    const session = await pk.sessionOf(c.env, c.req.raw);
    if (!session || session.owner_sub !== state.owner_sub) { // a session of a previous owner (wiped install) is nobody's
      if (path.startsWith("/api/")) throw new HttpError(401, "session_required", "Sign in with your passkey.");
      return loginPage(c);
    }
    identity = { sub: session.owner_sub, email: state.owner_email ?? "" };
  } else {
    // access or both: the Access identity first, as always.
    const viaAccess = await accessOwner(c, ip);
    const r = await authEndpoint(c, path, ip, viaAccess);
    if (r) return r;
    if (mode === "both") {
      const session = await pk.sessionOf(c.env, c.req.raw);
      if (!session || session.owner_sub !== viaAccess.sub) {
        if (path.startsWith("/api/")) throw new HttpError(401, "session_required", "Access passed; now sign in with your passkey.");
        return loginPage(c);
      }
    }
    identity = viaAccess;
  }
  c.set("identity", identity);
  c.set("ip", ip);
  c.executionCtx.waitUntil(rememberHost(c.env, new URL(c.req.url).host).catch(() => {}));
  await next();
});

async function loginPage(c: { env: Env; req: { url: string } }): Promise<Response> {
  for (const p of ["/login", "/login.html"]) { const r = await asset(c, p); if (r.status === 200) return new Response(r.body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }); }
  throw new HttpError(500, "login_page_missing", "The login page is missing from the deployed assets.");
}

app.route("/", routes);

// Static assets, after the gate. /app and /app/ serve the dashboard entry; deeper paths map 1:1 under ./public.
app.get("*", async (c) => {
  const url = new URL(c.req.url);
  const path = url.pathname.replace(/^\/app\/?/, "/");
  const target = new URL(path === "/" ? "/index.html" : path, url.origin);
  const res = await c.env.ASSETS.fetch(new Request(target.toString(), { headers: c.req.raw.headers }));
  if (res.status === 404) return c.env.ASSETS.fetch(new Request(new URL("/index.html", url.origin).toString()));
  return res;
});
