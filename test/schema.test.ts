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

  it("marks keys revoked before the change as rotations, so what they scheduled still leaves; a key revoked after a grace keeps its dates", async () => {
    const m = (env as any).TEST_MIGRATIONS.find((x: { name: string }) => x.name.startsWith("0013_"));
    await env.DB.prepare("INSERT INTO apps (id, name, created_at, updated_at) VALUES ('app_k', 'keys-mig', 'x', 'x')").run();
    const key = (id: string, state: string, revoked: string | null, rotated: string | null) => env.DB.prepare("INSERT INTO keys (id, app_id, prefix, hash, state, revoked_at, rotated_at, created_at, updated_at) VALUES (?1, 'app_k', ?1, ?1, ?2, ?3, ?4, 'x', 'x')").bind(id, state, revoked, rotated).run();
    await key("k_old", "revoked", "2026-12-01T00:00:00.000Z", null);
    await key("k_graced", "revoked", "2026-12-02T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
    await key("k_live", "active", null, null);
    await key("k_grace", "grace", null, "2026-12-03T00:00:00.000Z");
    for (const q of m.queries as string[]) await env.DB.prepare(q).run();
    expect((await env.DB.prepare("SELECT id, revoked_at, rotated_at FROM keys WHERE app_id = 'app_k' ORDER BY id").all()).results).toEqual([
      { id: "k_grace", revoked_at: null, rotated_at: "2026-12-03T00:00:00.000Z" },
      { id: "k_graced", revoked_at: "2026-12-02T00:00:00.000Z", rotated_at: "2026-12-01T00:00:00.000Z" },
      { id: "k_live", revoked_at: null, rotated_at: null },
      { id: "k_old", revoked_at: "2026-12-01T00:00:00.000Z", rotated_at: "2026-12-01T00:00:00.000Z" },
    ]);
    await env.DB.prepare("DELETE FROM keys WHERE app_id = 'app_k'").run();
    await env.DB.prepare("DELETE FROM apps WHERE id = 'app_k'").run();
  });

  it("renames the system app to ownsend, unless an app of the install already has that name", async () => {
    const m = (env as any).TEST_MIGRATIONS.find((x: { name: string }) => x.name.startsWith("0012_"));
    const run = async () => { for (const q of m.queries as string[]) await env.DB.prepare(q).run(); };
    const name = async () => (await env.DB.prepare("SELECT name FROM apps WHERE id = 'app_system'").first<{ name: string }>())!.name;
    await env.DB.prepare("UPDATE apps SET name = 'courier' WHERE id = 'app_system'").run();
    await env.DB.prepare("INSERT INTO apps (id, name, created_at, updated_at) VALUES ('app_mine', 'OwnSend', 'x', 'x')").run();
    await run();
    expect(await name()).toBe("courier");
    await env.DB.prepare("DELETE FROM apps WHERE id = 'app_mine'").run();
    await run();
    expect(await name()).toBe("ownsend");
    await run(); // again: nothing changes
    expect(await name()).toBe("ownsend");
  });

  it("seeds settings, the system app and the job rows", async () => {
    const s = await env.DB.prepare("SELECT retention_metadata_days, retention_bodies_days, inbound_size_cap_bytes FROM settings WHERE id = 1").first();
    expect(s).toEqual({ retention_metadata_days: 90, retention_bodies_days: 7, inbound_size_cap_bytes: 25 * 1024 * 1024 });
    const app = await env.DB.prepare("SELECT id, name, is_system, daily_budget_recipients FROM apps WHERE id = 'app_system'").first();
    expect(app).toEqual({ id: "app_system", name: "ownsend", is_system: 1, daily_budget_recipients: null }); // renamed it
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
    expect(EXPECTED_MIGRATIONS).toEqual(["0001_init", "0002_owner_tokens", "0003_passkeys", "0004_delivery_event_index", "0005_send_jobs", "0006_key_names", "0007_scheduled_sends", "0008_inbound_app", "0009_sandbox_keys", "0010_alert_channels", "0011_templates", "0012_system_app_name", "0013_key_rotation_mark"]);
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
