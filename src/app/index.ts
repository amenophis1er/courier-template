import { Hono } from "hono";
import { verifyAccess, checkOwner } from "../access";
import { HttpError, clientIp } from "../http";
import { routes, RECOVERY, type AppEnv } from "./routes";
import { preflight } from "../preflight";
import { rememberHost } from "../attlinks";
import { handleInstallAccess } from "../install";

/**
 * Dashboard: every request under /app/* verifies the Access JWT and the owner protocol first (spec §1, §2, §8),
 * then serves either a JSON route under /app/api/* or a static asset. Assets are never served unauthenticated.
 */
export const app = new Hono<AppEnv>();

// Before Access is configured (a fresh deploy-button install) the dashboard cannot be gated, so /app/ shows a public
// "finish the install" page instead of a bare 503. It names the hostname and the three steps; it reveals nothing stored.
app.use("*", async (c, next) => {
  if (!c.env.TEAM_DOMAIN || !c.env.POLICY_AUD) {
    const path = new URL(c.req.url).pathname.replace(/^\/app\/?/, "/");
    if (path === "/favicon.svg") return c.env.ASSETS.fetch(new Request(new URL("/favicon.svg", c.req.url).toString()));
    if (path === "/install/access" && c.req.method === "POST") {
      return handleInstallAccess(c.env, c.req.raw, c.env.PUBLIC_HOST || new URL(c.req.url).host, clientIp(c));
    }
    if (path === "/install.json") {
      const pf = await preflight(c.env);
      return c.json({ host: c.env.PUBLIC_HOST || new URL(c.req.url).host, worker_name: c.env.WORKER_NAME || "courier", version: c.env.COURIER_VERSION, checks: pf.checks.filter((x) => !/TEAM_DOMAIN|POLICY_AUD/.test(x.item)) });
    }
    if (path === "/" || path === "/index.html") {
      // auto-trailing-slash html_handling serves install.html at /install and answers /install.html with a 307; try the canonical path first.
      const u = new URL(c.req.url);
      for (const p of ["/install", "/install.html"]) { const r = await c.env.ASSETS.fetch(new Request(new URL(p, u.origin).toString())); if (r.status === 200) return r; }
      throw new HttpError(500, "install_page_missing", "The install page is missing from the deployed assets.");
    }
    throw new HttpError(503, "access_not_configured", "Courier is not protected yet. Open /app/ to finish the install.");
  }
  const identity = await verifyAccess(c.req.raw, c.env);
  const check = await checkOwner(c.env, identity, clientIp(c));
  if (check.kind === "inconsistent") throw new HttpError(503, "owner_inconsistent", RECOVERY.message);
  if (check.kind === "not_owner") throw new HttpError(403, "not_owner", `Signed in as ${identity.email}. This install has a different owner, so the dashboard is not available to you. The attempt was recorded.`);
  c.set("identity", identity);
  c.set("ip", clientIp(c));
  c.executionCtx.waitUntil(rememberHost(c.env, new URL(c.req.url).host).catch(() => {}));
  await next();
});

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
