import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { errorResponse } from "../src/http";
import { routes, type AppEnv } from "../src/app/routes";

export const OWNER = { sub: "sub-owner", email: "owner@example.com" };
const ORIGIN = "https://courier.example.com";

/**
 * The dashboard routes behind a fake owner identity (the real gate is tested in owner.test.ts).
 * Storage is NOT isolated between tests of one file by the plugin as configured: every file's beforeEach must call
 * resetDb() (and clear what it writes to KV). Cross-file isolation does hold.
 */
const t = new Hono<AppEnv>();
t.use("*", async (c, next) => { c.set("identity", OWNER); c.set("ip", "203.0.113.9"); c.set("requestId", "req_TEST"); await next(); });
t.onError((e, c) => errorResponse(c, e));
t.route("/app", routes);

export interface Res<T = any> { status: number; body: T; headers: Headers }

export async function dash<T = any>(method: string, path: string, body?: unknown, opts: { origin?: string | null } = {}): Promise<Res<T>> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.origin !== null && method !== "GET") headers["Origin"] = opts.origin ?? ORIGIN;
  const res = await t.request(`${ORIGIN}/app${path}`, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

export async function resetDb() {
  for (const tbl of ["audit", "rejections", "keys", "grants", "budgets", "bursts", "webhook_secrets", "rules", "deliveries", "dead_letters", "inbound", "inbound_seen", "recipients", "events", "idem", "suppressions", "attempts", "alerts", "send_jobs", "templates", "template_versions"]) await env.DB.prepare(`DELETE FROM ${tbl}`).run();
  await env.DB.prepare("DELETE FROM apps WHERE id != 'app_system'").run();
  await env.DB.prepare("DELETE FROM domains").run();
  await env.DB.prepare("UPDATE counters SET value = 0").run();
  // alert channels: no webhook, nothing muted, no quiet hours (so a run never falls in a test's quiet window).
  await env.DB.prepare("UPDATE settings SET alert_webhook_url = NULL, alert_webhook_secret_ct = NULL, alert_webhook_secret_iv = NULL, alert_kinds_off = '[]', alert_quiet_start = NULL, alert_quiet_end = NULL, alert_quiet_tz = 'UTC', alert_complaint_rate_pct = 0.3 WHERE id = 1").run();
  for (const tbl of ["oauth_tokens", "oauth_codes", "oauth_clients", "owner_tokens"]) await env.DB.prepare(`DELETE FROM ${tbl}`).run();
}

export async function seedDomain(id: string, name: string, sendable = true) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO domains (id, zone_id, zone_name, name, sending_state, drop_suppressed, drop_suppressed_confirmed_at, created_at, updated_at) VALUES (?1, 'zone1', 'example.com', ?2, ?3, ?4, ?5, ?6, ?6)",
  ).bind(id, name, sendable ? "verified" : "pending", sendable ? 1 : 0, sendable ? now : null, now).run();
}
