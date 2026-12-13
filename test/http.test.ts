import { env, exports } from "cloudflare:workers";
import { createApp } from "../src/apps";
import type { Env } from "../src/env";
const SELF = { fetch: (url: string, init?: RequestInit) => exports.default.fetch(url, init) };
import { describe, it, expect } from "vitest";

describe("routes", () => {
  it("healthz is public and carries the version", async () => {
    const r = await SELF.fetch("https://courier.test/healthz");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: "ok", version: env.COURIER_VERSION });
  });

  it("/ redirects to /app/", async () => {
    const r = await SELF.fetch("https://courier.test/", { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/app/");
  });

  it("/api without a key is 401 missing_api_key with a request id", async () => {
    const r = await SELF.fetch("https://courier.test/api/emails", { method: "POST" });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ statusCode: 401, name: "missing_api_key", message: expect.any(String) });
    expect(r.headers.get("X-Ownsend-Request-Id")).toMatch(/^req_[0-9A-Z]{26}$/);
    expect(r.headers.get("X-Courier-Request-Id")).toBeNull(); // renamed in 0.1.36, no alias
    for (const t of ["keys", "grants"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await env.DB.prepare("DELETE FROM apps WHERE id != 'app_system'").run();
  });

  it("/api with a malformed key is 401 invalid_api_key", async () => {
    const r = await SELF.fetch("https://courier.test/api/emails", { method: "POST", headers: { Authorization: "Bearer nope" } });
    expect(r.status).toBe(401);
    expect(((await r.json()) as { name: string }).name).toBe("invalid_api_key");
  });

  it("/api with a well-formed unknown key is 401; a live key on an unknown route is 404 not_found", async () => {
    const unknown = "os_live_7f3a9c2e_" + "a".repeat(43);
    let r = await SELF.fetch("https://courier.test/api/anything", { headers: { Authorization: `Bearer ${unknown}` } });
    expect(r.status).toBe(401);
    expect(((await r.json()) as { name: string }).name).toBe("invalid_api_key");
    await env.DB.prepare("DELETE FROM keys").run();
    await env.DB.prepare("DELETE FROM grants").run();
    await env.DB.prepare("DELETE FROM apps WHERE id != 'app_system'").run();
    await env.DB.prepare("INSERT OR IGNORE INTO domains (id, zone_id, zone_name, name, created_at, updated_at) VALUES ('dom_http', 'z', 'example.com', 'http.example.com', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
    const { key } = await createApp(env as Env, { name: "http-test", grants: ["dom_http"] }, { sub: "test", ip: "" });
    r = await SELF.fetch("https://courier.test/api/anything", { headers: { Authorization: `Bearer ${key}` } });
    expect(r.status).toBe(404);
    expect(((await r.json()) as { name: string }).name).toBe("not_found");
    expect(r.headers.get("X-Ownsend-Request-Id")).toMatch(/^req_[0-9A-Z]{26}$/);
    for (const t of ["keys", "grants"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await env.DB.prepare("DELETE FROM apps WHERE id != 'app_system'").run();
  });

  it("/app without an Access token is 401 and serves no asset", async () => {
    const r = await SELF.fetch("https://courier.test/app/index.html");
    expect(r.status).toBe(401);
    expect(r.headers.get("content-type")).toContain("application/json");
  });

  it("/app/api/* without a token is 401 with a request id", async () => {
    const r = await SELF.fetch("https://courier.test/app/api/whoami");
    expect(r.status).toBe(401);
    expect(r.headers.get("X-Ownsend-Request-Id")).toBeTruthy();
  });

  it("unknown paths are 404", async () => {
    const r = await SELF.fetch("https://courier.test/nope");
    expect(r.status).toBe(404);
  });
});
