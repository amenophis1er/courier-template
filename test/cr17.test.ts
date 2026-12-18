import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, onOther, cfPlan, call, appWithKey, msg, ACCOUNT } from "./send";
import { THRESHOLDS, judge, MIN_RECIPIENTS_JUDGED } from "../src/overview";
import { BOOTSTRAP_KEY } from "../src/bootstrap";

/** the last fixtures go live: Overview, the account panel, Settings (get, patch, token test), jobs, dead letters, diagnostics. */

const ok = (result: unknown, info?: unknown) => Response.json({ success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });

/** The Cloudflare slice the token probes and the suppression sync touch. `cfg.deny` makes a path answer 403. */
function fakeCf(cfg: { deny?: RegExp; down?: RegExp; suppressions?: unknown[] } = {}) {
  onCf(async (input) => {
    const u = new URL(String(input)); const path = u.pathname.replace("/client/v4", "");
    if (cfg.down?.test(path)) return err(503, 10000, "down");
    if (cfg.deny?.test(path)) return err(403, 10000, "Authentication error");
    if (path === "/accounts") return ok([{ id: ACCOUNT, name: "Acme" }], { total_count: 1, page: 1, per_page: 50 });
    if (path === "/user/tokens/verify") return ok({ id: "tok1", status: "active" });
    if (path === "/zones") return ok([{ id: "zone1", name: "example.com", account: { id: ACCOUNT, name: "Acme" } }]);
    if (/\/email\/sending\/suppressions$/.test(path)) return ok(cfg.suppressions ?? [], { next_cursor: null });
    if (/\/email\/sending\/subdomains\/preview$/.test(path)) return ok({ name: "ownsend-token-check.example.com" });
    if (/\/email\/routing$/.test(path)) return ok({ enabled: false, status: "unconfigured" });
    if (/\/email\/routing\/rules$/.test(path)) return ok([]);
    if (/\/email\/routing\/addresses$/.test(path)) return ok([]);
    if (/\/dns_records$/.test(path)) return ok([]);
    if (/\/queues$/.test(path)) return ok([{ queue_id: "q1", queue_name: "ownsend-events" }]);
    if (/\/d1\/database$/.test(path)) return ok([{ uuid: "d1-ownsend", name: "ownsend" }]);
    if (/\/d1\/database\/d1-ownsend$/.test(path)) return ok({ uuid: "d1-ownsend", name: "ownsend", file_size: 4_194_304 });
    return undefined as unknown as Response;
  });
  onOther(async (input) => (String(input).endsWith("/graphql") ? Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [] }] } } }) : new Response("no", { status: 404 })));
}

const audit = async () => (await E.DB.prepare("SELECT action, detail_json FROM audit ORDER BY created_at, id").all<{ action: string; detail_json: string }>()).results;
const settingsRow = () => E.DB.prepare("SELECT * FROM settings WHERE id = 1").first<any>();

beforeEach(async () => {
  await resetDb();
  resetFake();
  await E.KV.delete("token:v1"); await E.KV.delete("suppressions:v1:as_of"); await E.KV.delete("setup:v1");
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2, owner_set_at = ?3, kill_switch = 0, kill_switch_reason = NULL, kill_switch_at = NULL, retention_metadata_days = 90, retention_bodies_days = 7, retention_inbound_days = 30, inbound_size_cap_bytes = 26214400, alert_bounce_rate_pct = 5, alert_bounce_min_recipients = 20, alert_cooldown_hours = 6, alert_quota_pct = 80, alert_to = NULL, token_fingerprint = NULL, token_checked_at = NULL, token_permissions_json = NULL, db_size_bytes_last = NULL WHERE id = 1").bind(OWNER.sub, OWNER.email, "2026-12-01T00:00:00.000Z").run();
  await E.DB.prepare("UPDATE jobs SET lease_until = NULL, run_token = NULL, cursor_json = NULL, last_run_at = NULL, last_ok_at = NULL, last_error = NULL, runs = 0").run();
  await seedDomain("dom_a", "a.example.com");
});

describe("Overview", () => {
  it("a fresh install: zero totals, nothing to attend to, no failures, no last event", async () => {
    const r = await dash("GET", "/api/overview");
    expect(r.status).toBe(200);
    expect(r.body.totals["24h"]).toEqual({ attempts: 0, recipients_charged: 0, delivered: 0, bounced: 0, complained: 0, failed_or_unknown: 0, inbound: 0 });
    expect(r.body.totals["30d"]).toEqual(r.body.totals["24h"]);
    expect(r.body.totals.failed_windows).toEqual([]);
    expect(r.body.needs_attention).toEqual([]);
    expect(r.body.recent_failures).toEqual([]);
    expect(r.body.last_event_at).toBeNull();
    expect(typeof r.body.generated_at).toBe("string");
  });

  it("counts real sends per window and lists the last failures from the log", async () => {
    await connect(); cfPlan({});
    const { key } = await appWithKey();
    const a = await call(key, msg({ to: ["ann@example.org", "bob@example.org"] }));
    const b = await call(key, msg({ to: ["carl@example.org"], subject: "Order 2" }));
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    // One delivered, one hard bounce, one complaint; the second attempt failed outright; one old attempt outside 24 h; one inbound row.
    await E.DB.prepare("UPDATE recipients SET status = 'delivered', terminal = 1 WHERE address_norm = 'ann@example.org'").run();
    await E.DB.prepare("UPDATE recipients SET status = 'bounced_hard', terminal = 1, reason = '550 user unknown' WHERE address_norm = 'bob@example.org'").run();
    await E.DB.prepare("UPDATE recipients SET status = 'complained', terminal = 1 WHERE address_norm = 'carl@example.org'").run();
    await E.DB.prepare("UPDATE attempts SET state = 'failed', reason = 'quota exceeded', cf_error_code = '10021' WHERE id = ?1").bind(b.body.id).run();
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, charged, state, created_at, updated_at) VALUES ('em_OLD', (SELECT id FROM apps WHERE name = 'shop'), 'dom_a', 'orders@a.example.com', 'Old', 1, 1, 'unknown', ?1, ?1)").bind(old).run();
    const now = new Date().toISOString();
    await E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, subject, size_bytes, action, outcome, reason, created_at, updated_at) VALUES ('in_1', 'dom_a', 'done', 'x@example.org', 'help@a.example.com', 'Re: help', 100, 'forward', 'forward_failed', 'destination refused', ?1, ?1)").bind(now).run();
    // A refunded attempt (refused after admission) charges nothing; a soft bounce counts as bounced; an inbound still
    // being processed (no outcome yet) counts as inbound but is not a failure.
    await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, charged, refunded_at, state, created_at, updated_at) VALUES ('em_REF', (SELECT id FROM apps WHERE name = 'shop'), 'dom_a', 'orders@a.example.com', 'Refunded', 2, 2, ?1, 'rejected', ?1, ?1)").bind(now).run();
    await E.DB.prepare("INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, created_at, updated_at) VALUES ('rc_SOFT', 'em_REF', 's@example.org', 's@example.org', 'to', 'bounced_soft', 0, ?1, ?1)").bind(now).run();
    await E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, subject, size_bytes, created_at, updated_at) VALUES ('in_live', 'dom_a', 'received', 'y@example.org', 'help@a.example.com', 'Processing', 100, ?1, ?1)").bind(now).run();
    // A drop-suppressed probe refused while Cloudflare applies the setting: an attempt, but neither a failure nor listed.
    await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, charged, state, request_ip, created_at, updated_at) VALUES ('em_PROBE', 'app_system', 'dom_a', 'ownsend@a.example.com', 'Ownsend: suppression check', 2, 0, 'failed', 'probe', ?1, ?1)").bind(now).run();
    const r = await dash("GET", "/api/overview");
    expect(r.body.totals["24h"]).toEqual({ attempts: 4, recipients_charged: 3, delivered: 1, bounced: 2, complained: 1, failed_or_unknown: 1, inbound: 2 });
    expect(r.body.totals["30d"]).toEqual({ attempts: 5, recipients_charged: 4, delivered: 1, bounced: 2, complained: 1, failed_or_unknown: 2, inbound: 2 });
    // Failures: the failed attempt (also carries the complaint), the bounced one, the inbound; the 3-day-old unknown attempt is outside 24 h.
    const f = r.body.recent_failures as { id: string; kind: string; state: [string, string]; at: string }[];
    expect(f.map((x) => x.kind).sort()).toEqual(["email", "email", "inbound"]);
    expect(f.find((x) => x.id === b.body.id)?.state).toEqual(["attempt", "failed"]);
    expect(f.find((x) => x.id === a.body.id)?.state).toEqual(["recipient", "bounced_hard"]);
    expect(f.find((x) => x.id === "in_1")?.state).toEqual(["inbound", "forward_failed"]);
    expect(f.some((x) => x.id === "em_OLD")).toBe(false);
    expect(f.some((x) => x.id === "in_live")).toBe(false);
    expect(f.some((x) => x.id === "em_PROBE")).toBe(false);
    for (let i = 1; i < f.length; i++) expect(f[i - 1].at >= f[i].at).toBe(true);
    expect(r.body.last_event_at).toBe(now);
  });

  it("needs attention: paused app, exhausted budget, failing webhook, pending and failed domains, degraded receiving, failed job, lag, stuck outbox, orphans, dead letters, database size", async () => {
    await connect(); cfPlan({});
    const { app } = await appWithKey({ name: "shop", patch: { webhook_url: "https://hooks.example.net/c", daily_budget_recipients: 5 } });
    await dash("POST", `/api/apps/${app.id}/pause`, { reason: "bounces" });
    const now = new Date().toISOString();
    await E.DB.prepare("UPDATE apps SET webhook_state = 'failing' WHERE id = ?1").bind(app.id).run();
    await E.DB.prepare("INSERT INTO budgets (app_id, day, limit_recipients, used) VALUES (?1, ?2, 5, 5) ON CONFLICT (app_id, day) DO UPDATE SET used = 5, limit_recipients = 5").bind(app.id, now.slice(0, 10)).run();
    await E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, endpoint_url, deadline_at, state, attempts, payload_json, updated_at, created_at) VALUES ('dl_dead', ?1, 'evt_1', 'email.sent', 'em_x', 'https://hooks.example.net/c', ?2, 'dead', 7, '{}', ?2, ?2)").bind(app.id, now).run();
    await seedDomain("dom_p", "p.example.com", false);
    await E.DB.prepare("UPDATE domains SET onboarding_stage = 'done', sending_reason = 'DKIM record not found' WHERE id = 'dom_p'").run();
    await seedDomain("dom_m", "m.example.com", false);
    await E.DB.prepare("UPDATE domains SET onboarding_stage = 'records_added' WHERE id = 'dom_m'").run();
    await seedDomain("dom_f", "f.example.com", false);
    await E.DB.prepare("UPDATE domains SET onboarding_stage = 'failed', onboarding_failed_stage = 'drop_set', onboarding_error = 'API 500' WHERE id = 'dom_f'").run();
    await E.DB.prepare("UPDATE domains SET receiving_state = 'degraded', receiving_reason = 'catch-all changed' WHERE id = 'dom_a'").run();
    await E.DB.prepare("UPDATE jobs SET last_error = 'GraphQL 500' WHERE name = 'sync'").run();
    await E.DB.prepare("UPDATE jobs SET cursor_json = ?1 WHERE name = 'reconcile'").bind(JSON.stringify({ lag_ms: 45 * 60_000 })).run();
    const old = new Date(Date.now() - 20 * 60_000).toISOString();
    await E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, endpoint_url, deadline_at, state, attempts, payload_json, updated_at, created_at) VALUES ('dl_stuck', ?1, 'evt_2', 'email.sent', 'em_y', 'https://hooks.example.net/c', ?2, 'queued', 0, '{}', ?2, ?2), ('dl_fresh', ?1, 'evt_3', 'email.sent', 'em_z', 'https://hooks.example.net/c', ?3, 'pending', 0, '{}', ?3, ?3)").bind(app.id, old, now).run();
    const older = new Date(Date.now() - 2 * 3600_000).toISOString();
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, event_at, received_at) VALUES ('evt_o', 'msg-unknown', 'x@example.org', 'email.delivered', ?1, ?1)").bind(older).run();
    await E.DB.prepare("INSERT INTO dead_letters (id, queue, body_json, error, received_at) VALUES ('dl_1', 'ownsend-events', '{}', 'attempts=3', ?1)").bind(now).run();
    await E.DB.prepare("UPDATE settings SET db_size_bytes_last = ?1 WHERE id = 1").bind(7.5 * 1024 ** 3).run();
    const r = await dash("GET", "/api/overview");
    const rows = r.body.needs_attention as { kind: string; chip: [string, string]; href: string; text: string; destination: string }[];
    expect(rows.map((x) => x.kind)).toEqual(["receiving_degraded", "domain_failed", "domain_onboarding", "domain_pending", "app_paused", "budget_exhausted", "webhook_failing", "reconcile_lag", "job_failing", "outbox_stuck", "orphan_events", "dead_letters", "db_size"]);
    const by = Object.fromEntries(rows.map((x) => [x.kind, x]));
    expect(by.domain_failed).toMatchObject({ chip: ["onboarding", "failed"], href: "/app/domains/dom_f/add", destination: "Resume" });
    expect(by.domain_failed.text).toContain("“Drop suppressed recipients”");
    expect(by.domain_pending).toMatchObject({ chip: ["sending", "pending"], href: "/app/domains/dom_p" });
    expect(by.domain_pending.text).toContain("DKIM record not found");
    expect(by.receiving_degraded.href).toBe("/app/domains/dom_a/receiving");
    expect(by.app_paused).toMatchObject({ chip: ["app", "paused"], href: `/app/apps/${app.id}` });
    expect(by.app_paused.text).toContain("bounces");
    expect(by.budget_exhausted.text).toContain("5 of 5");
    expect(by.domain_onboarding).toMatchObject({ chip: ["onboarding", "records_added"], href: "/app/domains/dom_m/add", destination: "Resume" });
    expect(by.webhook_failing).toMatchObject({ chip: ["webhook", "failing"], href: `/app/apps/${app.id}/webhook` });
    expect(by.webhook_failing.text).toContain("1 delivery died");
    expect(by.job_failing.text).toContain("sync");
    expect(by.reconcile_lag).toMatchObject({ chip: ["events", "awaiting"], href: "/app/log" });
    expect(by.reconcile_lag.text).toContain("A send from 45 min ago still has no delivery event");
    expect(by.outbox_stuck.text).toContain("1 webhook delivery waited");
    expect(by.orphan_events.text).toContain("1 event ");
    expect(by.dead_letters.text).toBe("1 background task could not be done; Diagnostics lists it.");
    expect(by.db_size.text).toContain("7.5 GB");
    for (const x of rows) expect(x.href.startsWith("/app/")).toBe(true);
    // Lag under the threshold and an empty cursor: no row.
    await E.DB.prepare("UPDATE jobs SET cursor_json = ?1 WHERE name = 'reconcile'").bind(JSON.stringify({ lag_ms: 5 * 60_000 })).run();
    expect((await dash("GET", "/api/overview")).body.needs_attention.some((x: any) => x.kind === "reconcile_lag")).toBe(false);
  });
});

describe("Account panel", () => {
  it("before a token is connected: nothing read, zero rates, status unknown", async () => {
    const r = await dash("GET", "/api/account");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ as_of: null, account_id: null, token: { connected: false, ok: false, fingerprint: null }, domains: { total: 1, sendable: 1, receiving: 0 }, suppressions: { count: 0, as_of: null }, reputation: { status: "unknown" } });
    expect(r.body.rates).toMatchObject({ window_days: 30, recipients: 0, bounce_rate: 0, complaint_rate: 0, thresholds: THRESHOLDS, min_recipients: MIN_RECIPIENTS_JUDGED });
    expect((await dash("POST", "/api/account/refresh")).body).toMatchObject({ statusCode: 503, name: "not_connected" });
  });

  it("rates count Ownsend's own recipients (system app, suppressed and rejected excluded) and judge against the guidance", async () => {
    await connect(); cfPlan({});
    const { key } = await appWithKey();
    const r1 = await call(key, msg({ to: ["a1@example.org", "a2@example.org", "a3@example.org", "a4@example.org"] }));
    expect(r1.status).toBe(200);
    await E.DB.prepare("UPDATE recipients SET status = 'bounced_hard', terminal = 1 WHERE address_norm = 'a1@example.org'").run();
    await E.DB.prepare("UPDATE recipients SET status = 'suppressed', terminal = 1 WHERE address_norm = 'a2@example.org'").run();
    await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, charged, state, created_at, updated_at) VALUES ('em_SYS', 'app_system', 'dom_a', 'ownsend@a.example.com', 'Test', 1, 1, 'sent', ?1, ?1)").bind(new Date().toISOString()).run();
    await E.DB.prepare("INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, created_at, updated_at) VALUES ('rc_SYS', 'em_SYS', 'o@example.org', 'o@example.org', 'to', 'complained', 1, ?1, ?1)").bind(new Date().toISOString()).run();
    const r = await dash("GET", "/api/account");
    expect(r.body.rates).toMatchObject({ recipients: 3, bounced_hard: 1, complained: 0 });
    expect(r.body.rates.bounce_rate).toBeCloseTo(1 / 3);
    expect(r.body.reputation.status).toBe("unknown"); // too few to judge
    expect(r.body).toMatchObject({ account_id: ACCOUNT, token: { connected: true, ok: true } });
    expect(judge(1000, 0.01, 0.0005)).toBe("healthy");
    expect(judge(1000, 0.02, 0.0005)).toBe("warning");
    expect(judge(1000, 0.01, 0.001)).toBe("warning");
    expect(judge(1000, 0.02, 0.001)).toBe("at_risk");
    expect(judge(1000, 0.04, 0)).toBe("at_risk");
    expect(judge(99, 0.5, 0.5)).toBe("unknown");
  });

  it("refresh syncs the suppression list, stamps the token check and audits; a refused token opens token_failed, a 5xx judges nothing", async () => {
    await connect();
    fakeCf({ suppressions: [{ id: "s1", email: "gone@example.org", reason: "hard_bounce", scope: { type: "account" }, read_only: true }] });
    const r = await dash("POST", "/api/account/refresh");
    expect(r.status).toBe(200);
    expect(r.body.suppressions.count).toBe(1);
    expect(r.body.as_of).not.toBeNull();
    expect(r.body.token).toMatchObject({ ok: true, error: null });
    expect(r.body.token.checked_at).not.toBeNull();
    expect((await audit()).map((a) => a.action)).toEqual(["token.set", "account.refresh"]);
    // Refused: the token is marked failed, the panel says so and since when.
    fakeCf({ deny: /suppressions/ });
    const r2 = await dash("POST", "/api/account/refresh");
    expect(r2.status).toBe(200);
    expect(r2.body.token).toMatchObject({ connected: true, ok: false });
    expect(r2.body.token.error).toContain("403");
    expect(r2.body.token.failing_since).not.toBeNull();
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["token_failed"]);
    // Down: 502, the alert stays as it was.
    fakeCf({ down: /suppressions/ });
    expect((await dash("POST", "/api/account/refresh")).body).toMatchObject({ statusCode: 502, name: "provider_error" });
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["token_failed"]);
    // Back: resolved.
    fakeCf({});
    const r3 = await dash("POST", "/api/account/refresh");
    expect(r3.body.token.ok).toBe(true);
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    // An alert opened by a permission test (a required group missing) is not cleared by a refresh that only read suppressions.
    fakeCf({ deny: /dns_records/ });
    await dash("POST", "/api/settings/token/test");
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["token_failed"]);
    fakeCf({});
    const r4 = await dash("POST", "/api/account/refresh");
    expect(r4.status).toBe(200);
    expect(r4.body.token.ok).toBe(false);
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["token_failed"]);
    await dash("POST", "/api/settings/token/test");
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    // No token any more: not connected, no stale failure shown.
    await E.KV.delete("token:v1");
    await E.DB.prepare("INSERT INTO alerts (id, kind, scope, state, opened_at, detail_json) VALUES ('al_s', 'token_failed', 'token', 'open', '2026-12-01T00:00:00.000Z', '{\"error\":\"403\"}')").run();
    expect((await dash("GET", "/api/account")).body.token).toMatchObject({ connected: false, ok: false, error: null, failing_since: null });
  });
});

describe("Settings", () => {
  it("reads the row as the screen expects, with the uninstall checklist and the about links", async () => {
    await E.DB.prepare("UPDATE settings SET token_permissions_json = '{\"fingerprint\":\"x\",\"checks\":[]}' WHERE id = 1").run(); // stale results from a forgotten token stay hidden
    const r = await dash("GET", "/api/settings");
    expect(r.status).toBe(200);
    const s = r.body.settings;
    expect(s.owner).toEqual({ email: OWNER.email, sub: OWNER.sub, team: expect.any(String), set_at: "2026-12-01T00:00:00.000Z" });
    expect(s.token).toMatchObject({ connected: false, fingerprint: null, permissions: null, last_tested_at: null });
    expect(s.kill_switch).toEqual({ on: false, reason: null, set_at: null });
    expect(s.retention).toEqual({ metadata_days: 90, bodies_days: 7, inbound_days: 30, inbound_size_cap_mb: 25, db_size_bytes: null });
    expect(s.alerts).toMatchObject({ bounce_rate_pct: 5, min_recipients_per_hour: 20, cooldown_hours: 6, quota_pct: 80, send_to: "", complaint_rate_pct: 0.3, webhook_url: "", webhook_secret_set: false, quiet_hours: null });
    expect(s.alerts.kinds.every((k: { on: boolean }) => k.on)).toBe(true);
    expect(s.about).toMatchObject({ releases_url: expect.stringContaining("ownsend-dev/ownsend/releases"), contract_url: "https://ownsend.dev/docs/api/" });
    expect(s.uninstall).toMatchObject({ d1: "ownsend", kv: "ownsend", r2: "ownsend", queues: ["ownsend-events", "ownsend-jobs", "ownsend-events-dlq", "ownsend-jobs-dlq"], domains_left: 1, token_fingerprint: null });
    expect(typeof s.uninstall.worker_name).toBe("string");
    // A deploy-button install: the checklist. One the OAuth installer made (bootstrap marker in KV): the installer's page.
    expect(s.uninstall).toMatchObject({ installer: false, uninstall_url: "https://install.ownsend.dev/uninstall/" });
    await E.KV.put(BOOTSTRAP_KEY, "{}");
    try { expect((await dash("GET", "/api/settings")).body.settings.uninstall.installer).toBe(true); }
    finally { await E.KV.delete(BOOTSTRAP_KEY); }
  });

  it("validates each section by field and writes nothing on a refused patch", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ retention: { bodies_days: 8 } }, "bodies_days is at most 7"],
      [{ retention: { metadata_days: 6 } }, "metadata_days is at least 7"],
      [{ retention: { inbound_size_cap_mb: 26 } }, "inbound_size_cap_mb is at most 25"],
      [{ retention: { inbound_days: "30" } }, "inbound_days must be an integer"],
      [{ retention: "x" }, "retention must be an object"],
      [{ alerts: { bounce_rate_pct: 0 } }, "bounce_rate_pct is at least 1"],
      [{ alerts: { quota_pct: 101 } }, "quota_pct is at most 100"],
      [{ alerts: { send_to: "not an address" } }, "send_to must be one email address"],
      [{ alerts: { send_to: "Ops <ops@example.org>" } }, "send_to must be one email address"],
      [{ kill_switch: { on: true } }, "kill_switch.reason is required"],
      [{ kill_switch: { reason: "x" } }, "kill_switch.on is required"],
      [{ kill_switch: { on: "yes" } }, "kill_switch.on must be true or false"],
      [{ token: { value: "short" } }, "Paste the whole token"],
    ];
    for (const [body, m] of cases) {
      const r = await dash("PATCH", "/api/settings", body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.body.message, JSON.stringify(body)).toContain(m);
    }
    expect(await audit()).toEqual([]);
    expect((await settingsRow()).retention_bodies_days).toBe(7);
    // A refused section refuses the whole patch: the valid alerts part is not written either, with or without a token.
    let r = await dash("PATCH", "/api/settings", { alerts: { cooldown_hours: 12 }, retention: { bodies_days: 9 } });
    expect(r.status).toBe(422);
    expect((await settingsRow()).alert_cooldown_hours).toBe(6);
    r = await dash("PATCH", "/api/settings", { kill_switch: { on: false }, retention: { bodies_days: 1 }, token: { value: "short" } });
    expect(r.status).toBe(422);
    expect((await settingsRow()).retention_bodies_days).toBe(7);
    r = await dash("PATCH", "/api/settings", { alerts: { cooldown_hours: 12 }, token: "x" });
    expect(r.status).toBe(422);
    expect((await settingsRow()).alert_cooldown_hours).toBe(6);
    expect(await audit()).toEqual([]);
  });

  it("the kill switch refuses sends from apps (not the system app) and lifts again; each change is audited with its reason", async () => {
    await connect(); cfPlan({});
    const { key } = await appWithKey();
    let r = await dash("PATCH", "/api/settings", { kill_switch: { on: true, reason: "incident 42" } });
    expect(r.status).toBe(200);
    expect(r.body.settings.kill_switch).toMatchObject({ on: true, reason: "incident 42" });
    expect(r.body.settings.kill_switch.set_at).not.toBeNull();
    expect((await call(key, msg())).body).toMatchObject({ statusCode: 503, name: "sending_disabled" });
    r = await dash("PATCH", "/api/settings", { kill_switch: { on: false, reason: "stale reason ignored" } });
    expect(r.body.settings.kill_switch).toEqual({ on: false, reason: null, set_at: null });
    expect((await call(key, msg())).status).toBe(200);
    const a = (await audit()).filter((x) => x.action === "settings.update").map((x) => JSON.parse(x.detail_json));
    expect(a).toEqual([{ kill_switch: { on: true, reason: "incident 42" } }, { kill_switch: { on: false, reason: null } }]);
  });

  it("retention and alerts save in their storage units and come back as sent; send_to clears with empty or null", async () => {
    let r = await dash("PATCH", "/api/settings", { retention: { metadata_days: 30, bodies_days: 0, inbound_days: 7, inbound_size_cap_mb: 10 }, alerts: { bounce_rate_pct: 10, min_recipients_per_hour: 50, cooldown_hours: 12, quota_pct: 90, send_to: "Ops@Example.org" } });
    expect(r.status).toBe(200);
    expect(r.body.settings.retention).toMatchObject({ metadata_days: 30, bodies_days: 0, inbound_days: 7, inbound_size_cap_mb: 10 });
    expect(r.body.settings.alerts).toMatchObject({ bounce_rate_pct: 10, min_recipients_per_hour: 50, cooldown_hours: 12, quota_pct: 90, send_to: "Ops@example.org" });
    const row = await settingsRow();
    expect(row).toMatchObject({ inbound_size_cap_bytes: 10 * 1024 * 1024, alert_to: "Ops@example.org", retention_bodies_days: 0 });
    r = await dash("PATCH", "/api/settings", { alerts: { send_to: "" } });
    expect(r.body.settings.alerts.send_to).toBe("");
    expect((await settingsRow()).alert_to).toBeNull();
    r = await dash("PATCH", "/api/settings", { alerts: { send_to: null } });
    expect(r.status).toBe(200);
    // A patch of nothing changes nothing and audits nothing.
    const before = (await audit()).length;
    r = await dash("PATCH", "/api/settings", { retention: {} });
    expect(r.status).toBe(200);
    expect((await audit()).length).toBe(before);
    // Mutations need the dashboard Origin.
    expect((await dash("PATCH", "/api/settings", { retention: { bodies_days: 1 } }, { origin: null })).status).toBe(403);
  });

  it("token test: needs a token, stores the probe results on the token's fingerprint, audits, opens and resolves token_failed", async () => {
    expect((await dash("POST", "/api/settings/token/test")).body).toMatchObject({ statusCode: 503, name: "not_connected" });
    await connect();
    fakeCf({});
    let r = await dash("POST", "/api/settings/token/test");
    expect(r.status).toBe(200);
    expect(r.body.token).toMatchObject({ connected: true, account_id: ACCOUNT });
    expect(r.body.token.last_tested_at).not.toBeNull();
    const names = r.body.token.permissions.map((p: any) => p.name);
    expect(names).toContain("Zone: Read"); expect(names).toContain("Account Analytics: Read");
    expect(r.body.token.permissions.every((p: any) => p.ok)).toBe(true);
    const stored = JSON.parse((await settingsRow()).token_permissions_json);
    expect(stored.fingerprint).toBe(r.body.token.fingerprint);
    expect((await dash("GET", "/api/settings")).body.settings.token.permissions).toHaveLength(names.length);
    // A required group refused: the row fails, the alert opens; passing again resolves it.
    fakeCf({ deny: /\/email\/routing\/addresses$/ });
    r = await dash("POST", "/api/settings/token/test");
    expect(r.status).toBe(200);
    const row = r.body.token.permissions.find((p: any) => p.name === "Email Routing Addresses: Read");
    expect(row).toMatchObject({ ok: false, required: true });
    expect(row.detail).toContain("403");
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["token_failed"]);
    fakeCf({});
    await dash("POST", "/api/settings/token/test");
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    // The optional Analytics probe failing: the row fails, no alert.
    fakeCf({});
    onOther(async () => new Response("no", { status: 403 }));
    r = await dash("POST", "/api/settings/token/test");
    expect(r.body.token.permissions.find((p: any) => p.name === "Account Analytics: Read")).toMatchObject({ ok: false, required: false });
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    // Cloudflare down on a required probe: 502, the stored results are the previous ones.
    fakeCf({ down: /dns_records/ });
    expect((await dash("POST", "/api/settings/token/test")).body).toMatchObject({ statusCode: 502 });
    expect((await audit()).filter((x) => x.action === "token.test")).toHaveLength(4);
  });

  it("rotating the token goes through the wizard's verify-and-store on the same account", async () => {
    await connect();
    fakeCf({});
    const before = (await E.KV.get("token:v1", "json")) as { fingerprint: string };
    const r = await dash("PATCH", "/api/settings", { token: { value: "cf-rotated-token-value-0123456789" } });
    expect(r.status).toBe(200);
    const after = (await E.KV.get("token:v1", "json")) as { fingerprint: string; account_id: string };
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.account_id).toBe(ACCOUNT);
    expect(r.body.settings.token).toMatchObject({ fingerprint: after.fingerprint, account_id: ACCOUNT });
    expect(r.body.settings.token.permissions?.length).toBeGreaterThan(5);
    expect((await audit()).map((a) => a.action)).toEqual(["token.set", "token.set"]);
    // A token that reaches no account is refused and nothing changes.
    onCf(async (input) => (new URL(String(input)).pathname.endsWith("/accounts") ? ok([], { total_count: 0 }) : ok([])));
    const bad = await dash("PATCH", "/api/settings", { token: { value: "cf-another-token-value-0123456789" } });
    expect(bad.body).toMatchObject({ statusCode: 422, name: "token_invalid" });
    expect(((await E.KV.get("token:v1", "json")) as { fingerprint: string }).fingerprint).toBe(after.fingerprint);
    fakeCf({});
    // A token that failed earlier: connecting a working one clears the alert and the account panel.
    await E.DB.prepare("INSERT INTO alerts (id, kind, scope, state, opened_at, detail_json) VALUES ('al_t', 'token_failed', 'token', 'open', '2026-12-01T00:00:00.000Z', '{\"error\":\"403\"}')").run();
    expect((await dash("GET", "/api/account")).body.token.ok).toBe(false);
    expect((await dash("PATCH", "/api/settings", { token: { value: "cf-third-token-value-0123456789ab" } })).status).toBe(200);
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    expect((await dash("GET", "/api/account")).body.token).toMatchObject({ ok: true, error: null, failing_since: null });
  });
});

describe("Diagnostics", () => {
  it("jobs: the four seeded jobs, a lease only while it holds, errors and cursors; queue counts", async () => {
    const r = await dash("GET", "/api/jobs");
    expect(r.status).toBe(200);
    expect(r.body.jobs.map((j: any) => j.name)).toEqual(["outbox", "reconcile", "retention", "sync"]);
    expect(r.body.jobs[0]).toEqual({ name: "outbox", last_run_at: null, last_ok_at: null, last_error: null, lease: null, runs: 0, detail: null });
    expect(r.body.queue).toEqual({ dead_letters: 0, orphan_events: 0, outbox_backlog: 0 });
    const future = new Date(Date.now() + 60_000).toISOString(), past = new Date(Date.now() - 60_000).toISOString();
    await E.DB.prepare("UPDATE jobs SET lease_until = ?1, last_run_at = ?2, last_error = 'GraphQL 500', cursor_json = '{\"lag_ms\": 1000}', runs = 3 WHERE name = 'reconcile'").bind(future, past).run();
    await E.DB.prepare("UPDATE jobs SET lease_until = ?1 WHERE name = 'sync'").bind(past).run();
    const older = new Date(Date.now() - 120_000).toISOString();
    await E.DB.prepare("INSERT INTO dead_letters (id, queue, body_json, error, received_at) VALUES ('dl_1', 'ownsend-events', '{\"type\":\"email.delivered\"}', 'attempts=3', ?1), ('dl_2', 'ownsend-jobs', '{}', 'x', ?2)").bind(past, older).run();
    await E.DB.prepare("UPDATE dead_letters SET replayed_at = ?1 WHERE id = 'dl_2'").bind(past).run();
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, event_at, received_at) VALUES ('evt_o', 'm', 'x@example.org', 'email.delivered', ?1, ?1)").bind(past).run();
    const r2 = await dash("GET", "/api/jobs");
    const rec = r2.body.jobs.find((j: any) => j.name === "reconcile");
    expect(rec).toMatchObject({ lease: future, last_error: "GraphQL 500", runs: 3, detail: { lag_ms: 1000 } });
    expect(r2.body.jobs.find((j: any) => j.name === "sync").lease).toBeNull();
    expect(r2.body.queue).toEqual({ dead_letters: 1, orphan_events: 1, outbox_backlog: 0 });
    const d = await dash("GET", "/api/dead-letters");
    expect(d.body.dead_letters.map((x: any) => x.id)).toEqual(["dl_1", "dl_2"]); // newest first
    expect(d.body.dead_letters[0]).toMatchObject({ queue: "ownsend-events", at: past, error: "attempts=3", body_excerpt: '{"type":"email.delivered"}', replayed_at: null });
  });

  it("the diagnostics download is a JSON attachment without secrets, addresses or the owner identity", async () => {
    await connect();
    await E.DB.prepare("UPDATE settings SET alert_to = 'ops-private@example.org' WHERE id = 1").run();
    await E.DB.prepare("INSERT INTO alerts (id, kind, scope, state, opened_at, detail_json) VALUES ('al_f', 'forward_failed', 'dom_a', 'open', '2026-12-01T00:00:00.000Z', ?1)").bind(JSON.stringify({ target: "owner-inbox@example.org", inbound_id: "in_1", error: "550 refused" })).run();
    await E.DB.prepare("UPDATE domains SET onboarding_error = 'refused for owner-inbox@example.org', receiving_reason = 'catch-all points at someone@example.org' WHERE id = 'dom_a'").run();
    await E.DB.prepare("UPDATE jobs SET last_error = 'notices: recipient ops-private@example.org suppressed' WHERE name = 'sync'").run();
    const res = await dash("GET", "/api/diagnostics");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="ownsend-diagnostics-/);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = res.body;
    expect(body.settings.alerts).toMatchObject({ bounce_rate_pct: 5, min_recipients_per_hour: 20, cooldown_hours: 6, quota_pct: 80, webhook_set: false });
    expect(body.settings.alerts).not.toHaveProperty("webhook_url");
    expect(body.alerts).toEqual([{ id: "al_f", kind: "forward_failed", scope: "dom_a", state: "open", opened_at: "2026-12-01T00:00:00.000Z", resolved_at: null, acknowledged_at: null }]);
    expect(body.jobs.find((j: any) => j.name === "sync").last_error).toBe("notices: recipient <address> suppressed");
    expect(body).toMatchObject({ host: "ownsend.example.com", version: expect.any(String), queue: { dead_letters: 0 } });
    expect(body.settings.owner).toEqual({ team: expect.anything(), set_at: "2026-12-01T00:00:00.000Z" });
    expect(body.domains.map((d: any) => d.name)).toEqual(["a.example.com"]);
    expect(body.apps.map((a: any) => a.id)).toEqual(["app_system"]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("cf-test-token-value");
    expect(text).not.toContain(OWNER.email);
    expect(text).not.toContain(OWNER.sub);
    expect(text).not.toMatch(/example\.org/);
    expect(text).not.toContain("refused for");
  });
});
