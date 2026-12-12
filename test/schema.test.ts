import { env } from "cloudflare:workers";
import { describe, it, expect } from "vitest";
import { preflight, EXPECTED_MIGRATIONS } from "../src/preflight";
import { acquire, release } from "../src/jobs/scheduled";
import type { Env } from "../src/env";

describe("schema and seeds", () => {
  it("creates every table from spec §3", async () => {
    const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY name").all<{ name: string }>();
    expect(r.results.map((x) => x.name)).toEqual([
      "alerts", "apps", "attempts", "audit", "auth_tokens", "budgets", "bursts", "counters", "dead_letters", "deliveries", "domains", "events", "grants",
      "idem", "inbound", "inbound_seen", "jobs", "keys", "oauth_clients", "oauth_codes", "oauth_tokens", "owner_tokens", "passkeys", "recipients", "rejections", "rules", "send_jobs", "sessions", "settings", "suppressions", "template_versions", "templates", "webhook_secrets",
    ]);
  });

  it("seeds settings, the system app and the job rows", async () => {
    const s = await env.DB.prepare("SELECT retention_metadata_days, retention_bodies_days, inbound_size_cap_bytes FROM settings WHERE id = 1").first();
    expect(s).toEqual({ retention_metadata_days: 90, retention_bodies_days: 7, inbound_size_cap_bytes: 25 * 1024 * 1024 });
    const app = await env.DB.prepare("SELECT id, name, is_system, daily_budget_recipients FROM apps WHERE id = 'app_system'").first();
    expect(app).toEqual({ id: "app_system", name: "courier", is_system: 1, daily_budget_recipients: null });
    const jobs = await env.DB.prepare("SELECT name FROM jobs ORDER BY name").all<{ name: string }>();
    expect(jobs.results.map((j) => j.name)).toEqual(["outbox", "reconcile", "retention", "sync"]);
  });

  it("the budget admission statement admits while used + n <= limit", async () => {
    await env.DB.prepare("INSERT INTO budgets (app_id, day, limit_recipients, used) VALUES ('a', '2026-12-06', 10, 0)").run();
    const q = "UPDATE budgets SET used = used + ?1 WHERE app_id = 'a' AND day = '2026-12-06' AND used + ?1 <= limit_recipients RETURNING used";
    expect(await env.DB.prepare(q).bind(7).first()).toEqual({ used: 7 });
    expect(await env.DB.prepare(q).bind(4).first()).toBeNull();
    expect(await env.DB.prepare(q).bind(3).first()).toEqual({ used: 10 });
  });

  it("preflight reports every binding present and migrations applied", async () => {
    const p = await preflight(env as Env);
    expect(p.checks.filter((c) => !c.ok)).toEqual([]);
    expect(p.ok).toBe(true);
    expect(p.checks.find((c) => c.kind === "migration")).toMatchObject({ ok: true });
    expect(EXPECTED_MIGRATIONS).toEqual(["0001_init", "0002_owner_tokens", "0003_passkeys", "0004_delivery_event_index", "0005_send_jobs", "0006_key_names", "0007_scheduled_sends", "0008_inbound_app", "0009_sandbox_keys", "0010_alert_channels", "0011_templates"]);
  });

  it("job leases are exclusive and released only by their run token", async () => {
    const a = await acquire(env as Env, "reconcile", 60_000);
    expect(a).not.toBeNull();
    expect(await acquire(env as Env, "reconcile", 60_000)).toBeNull();
    await release(env as Env, { ...a!, token: "wrong" }, null);
    expect(await acquire(env as Env, "reconcile", 60_000)).toBeNull();
    await release(env as Env, a!, null);
    expect(await acquire(env as Env, "reconcile", 60_000)).not.toBeNull();
  });
});
