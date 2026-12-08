import { Hono } from "hono";
import type { Env } from "./env";
import { api } from "./api";
import { app } from "./app";
import { mcp } from "./mcp";
import { mcpOwner } from "./mcp-owner";
import { oauthWellKnown, oauthEndpoints } from "./oauth";
import { errorResponse, HttpError } from "./http";
import { requestId } from "./ids";

export const server = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();

// Every response under /api/* and /app/api/* carries X-Courier-Request-Id (spec A1).
server.use("*", async (c, next) => {
  const id = requestId();
  c.set("requestId", id);
  await next();
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/app/api/") || c.req.path.startsWith("/mcp") || c.req.path.startsWith("/oauth/")) c.header("X-Courier-Request-Id", id);
});

server.onError((e, c) => errorResponse(c, e));

server.get("/healthz", async (c) => {
  // Public: version and ok/degraded, no counts (spec §1).
  let db = "ok";
  try { await c.env.DB.prepare("SELECT 1").first(); } catch { db = "degraded"; }
  return c.json({ status: db === "ok" ? "ok" : "degraded", version: c.env.COURIER_VERSION }, db === "ok" ? 200 : 503);
});
server.get("/", (c) => c.redirect("/app/", 302));
server.route("/api", api);
server.route("/mcp/owner", mcpOwner);
server.route("/mcp", mcp);
server.route("/.well-known", oauthWellKnown);
server.route("/oauth", oauthEndpoints);
server.route("/app", app);
server.all("*", () => { throw new HttpError(404, "not_found", "Not found."); });
