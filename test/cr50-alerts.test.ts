import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, onOther, calls, call, appWithKey, msg } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { sendAlertNotices, inQuietHours, HOOK_GIVE_UP_MS, DIGEST_MIN } from "../src/notices";
import { openAlert, resolveAlert } from "../src/alerts";
import { complaintRateAlerts, webhookFailingAlerts, budgetAlerts, keyGraceAlerts } from "../src/jobs/sync";
import { systemGrantsSync } from "../src/domains";
import { plusMs, nowIso } from "../src/ids";

/** alert notices by webhook as well as email, muted kinds, quiet hours with a digest, and four new triggers. */
const HOOK = "https://hooks.example.net/ownsend";
type Hit = { url: string; body: any; sig: string | null; event: string | null };
let hits: Hit[] = [];
let hookStatus = 200;
const sentMails = () => calls.filter((c) => /\/email\/sending\/send$/.test(new URL(c.url).pathname)).map((c) => c.body);
const alertRow = (kind: string, scope: string) => E.DB.prepare("SELECT * FROM alerts WHERE kind = ?1 AND scope = ?2 ORDER BY opened_at DESC LIMIT 1").bind(kind, scope).first<any>();
const audit = (action: string) => E.DB.prepare("SELECT * FROM audit WHERE action = ?1 ORDER BY created_at").bind(action).all<any>().then((r) => r.results);

async function hmacHex(secret: string, data: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data))), (x) => x.toString(16).padStart(2, "0")).join("");
}
/** Sets the webhook through the API, as the dashboard does; returns the secret shown once. */
async function setHook(url = HOOK) {
  const r = await dash("PATCH", "/api/settings", { alerts: { webhook_url: url } });
  expect(r.status).toBe(200);
  return r.body.alert_webhook_secret as string;
}

beforeEach(async () => {
  await resetDb();
  resetFake();
  const cf = new FakeCloudflare();
  onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await systemGrantsSync(E);
  await E.DB.prepare("UPDATE settings SET owner_email = ?1, alert_to = 'alerts@example.net', alert_cooldown_hours = 6, alert_bounce_min_recipients = 20 WHERE id = 1").bind(OWNER.email).run();
  hits = []; hookStatus = 200;
  onOther(async (input, init) => {
    const h = new Headers(init?.headers);
    hits.push({ url: String(input), body: JSON.parse(String(init?.body)), sig: h.get("Ownsend-Signature"), event: h.get("Ownsend-Event-Id") });
    return new Response("ok", { status: hookStatus });
  });
});

describe("settings", () => {
  it("a webhook URL issues a signing secret once; the audit and the diagnostics never hold the URL; the MCP view shows its origin", async () => {
    const secret = await setHook("https://hooks.example.net/services/T000/B000/tokenpart");
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const again = await dash("PATCH", "/api/settings", { alerts: { webhook_url: "https://hooks.example.net/services/T000/B000/other" } });
    expect(again.body.alert_webhook_secret).toBeUndefined(); // same secret kept
    expect(again.body.settings.alerts).toMatchObject({ webhook_secret_set: true, webhook_url: "https://hooks.example.net/services/T000/B000/other" });
    const rot = await dash("PATCH", "/api/settings", { alerts: { rotate_webhook_secret: true } });
    expect(rot.body.alert_webhook_secret).toMatch(/^whsec_/); expect(rot.body.alert_webhook_secret).not.toBe(secret);
    const log = JSON.stringify(await audit("settings.update"));
    expect(log).not.toContain("tokenpart"); expect(log).not.toContain("/other");
    expect(log).not.toContain("whsec_");
    const diag = JSON.stringify((await dash("GET", "/api/diagnostics")).body);
    expect(diag).not.toContain("hooks.example.net"); expect(diag).toContain('"webhook_set":true');
    const { alertSettingsView } = await import("../src/settings");
    expect((await alertSettingsView(E)).webhook_url).toBe("https://hooks.example.net/…");
    // Removing the URL removes the secret.
    const off = await dash("PATCH", "/api/settings", { alerts: { webhook_url: "" } });
    expect(off.body.settings.alerts).toMatchObject({ webhook_url: "", webhook_secret_set: false });
  });

  it("refuses a bad URL, unknown kinds, a bad time zone and equal quiet hours, naming the field", async () => {
    for (const [alerts, msgPart] of [
      [{ webhook_url: "http://hooks.example.net/x" }, "alerts.webhook_url"],
      [{ webhook_url: "https://127.0.0.1/x" }, "alerts.webhook_url"],
      [{ kinds_off: ["nope"] }, "alerts.kinds_off"],
      [{ quiet_hours: { start: 22, end: 7, tz: "Mars/Olympus" } }, "alerts.quiet_hours.tz"],
      [{ quiet_hours: { start: 7, end: 7 } }, "alerts.quiet_hours.end"],
      [{ quiet_hours: { start: 24, end: 7 } }, "alerts.quiet_hours.start"],
      [{ complaint_rate_pct: 0.05 }, "alerts.complaint_rate_pct"],
      [{ complaint_rate_pct: 0.25 }, "alerts.complaint_rate_pct"],
      [{ rotate_webhook_secret: true }, "alerts.rotate_webhook_secret"],
    ] as const) {
      const r = await dash("PATCH", "/api/settings", { alerts });
      expect(r.status, JSON.stringify(alerts)).toBe(422);
      expect(r.body.message).toContain(msgPart);
    }
    const ok = await dash("PATCH", "/api/settings", { alerts: { kinds_off: ["db_size", "db_size"], quiet_hours: { start: 22, end: 7, tz: "Europe/Paris" }, complaint_rate_pct: 0.5 } });
    expect(ok.status).toBe(200);
    expect(ok.body.settings.alerts).toMatchObject({ quiet_hours: { start: 22, end: 7, tz: "Europe/Paris" }, complaint_rate_pct: 0.5 });
    expect(ok.body.settings.alerts.kinds.find((k: any) => k.kind === "db_size").on).toBe(false);
  });

  it("quiet hours run over midnight in the chosen time zone", () => {
    const s = { alert_quiet_start: 22, alert_quiet_end: 7, alert_quiet_tz: "Europe/Paris" };
    expect(inQuietHours(new Date("2026-12-10T21:30:00Z"), s)).toBe(true); // 22:30 in Paris
    expect(inQuietHours(new Date("2026-12-11T05:59:00Z"), s)).toBe(true); // 06:59
    expect(inQuietHours(new Date("2026-12-11T06:00:00Z"), s)).toBe(false); // 07:00
    expect(inQuietHours(new Date("2026-12-10T20:59:00Z"), s)).toBe(false); // 21:59
    expect(inQuietHours(new Date("2026-12-10T12:00:00Z"), { alert_quiet_start: 9, alert_quiet_end: 17, alert_quiet_tz: "UTC" })).toBe(true);
    expect(inQuietHours(new Date("2026-12-10T12:00:00Z"), { alert_quiet_start: null, alert_quiet_end: null, alert_quiet_tz: "UTC" })).toBe(false);
  });
});

describe("webhook notices", () => {
  it("an alert posts a signed payload Slack and Discord can show, once for the opening and once for the recovery", async () => {
    const secret = await setHook();
    await openAlert(E, "domain_failed", "dom_a", { domain: "a.example.com", failed_stage: "dns_ready", error: "DNS not ready" });
    let r = await sendAlertNotices(E, "ownsend.example.com");
    expect(r).toMatchObject({ sent: 1, hooks: 1 });
    expect(hits).toHaveLength(1);
    const h = hits[0];
    expect(h.url).toBe(HOOK);
    expect(h.body).toMatchObject({ type: "alert.opened", text: expect.stringContaining("a.example.com"), content: expect.stringContaining("a.example.com"), data: { kind: "domain_failed", scope: "dom_a", state: "open", link: "https://ownsend.example.com/app/domains/dom_a", ownsend: "ownsend.example.com" } });
    const [t, v1] = h.sig!.split(",").map((p) => p.split("=")[1]);
    expect(v1).toBe(await hmacHex(secret, `${t}.${JSON.stringify(h.body)}`));
    expect(h.event).toMatch(/^alert_al_.+_opened$/);
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    expect(hits).toHaveLength(1);
    await resolveAlert(E, "domain_failed", "dom_a");
    r = await sendAlertNotices(E, "ownsend.example.com");
    expect(r).toMatchObject({ sent: 1, hooks: 1 });
    expect(hits[1].body).toMatchObject({ type: "alert.resolved", data: { state: "resolved" } });
  });

  it("works when email cannot: no sendable domain, the webhook still goes", async () => {
    await setHook();
    await E.DB.prepare("UPDATE domains SET sending_state = 'pending'").run();
    await openAlert(E, "token_failed", "token", { error: "401" });
    const r = await sendAlertNotices(E);
    expect(r).toMatchObject({ sent: 0, hooks: 1, waiting: "no sendable domain for the system app" });
    expect(hits).toHaveLength(1);
    expect(sentMails()).toHaveLength(0);
  });

  it("a failing endpoint is tried every run, then given up after 24 hours; the email is not held back by it", async () => {
    await setHook();
    hookStatus = 500;
    await openAlert(E, "token_failed", "token", { error: "401" });
    let r = await sendAlertNotices(E);
    expect(r).toMatchObject({ sent: 1, hook_errors: [expect.stringContaining("HTTP 500")] });
    r = await sendAlertNotices(E);
    expect(r.sent).toBe(0); expect(r.hook_errors).toHaveLength(1);
    expect(await alertRow("token_failed", "token")).toMatchObject({ hook_attempts: 2, hook_error: "HTTP 500", hook_notified_at: null });
    r = await sendAlertNotices(E, undefined, undefined, Infinity, new Date(Date.now() + HOOK_GIVE_UP_MS + 1000));
    expect(await alertRow("token_failed", "token")).toMatchObject({ hook_attempts: 3, hook_error: "given up: HTTP 500", hook_notified_at: expect.any(String) });
    expect(hits).toHaveLength(3);
    hookStatus = 200;
    await sendAlertNotices(E);
    expect(hits).toHaveLength(3);
  });

  it("alerts from before the webhook was set are not replayed to it", async () => {
    await openAlert(E, "token_failed", "token", { error: "401" });
    await sendAlertNotices(E);
    await setHook();
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    expect(hits).toHaveLength(0);
    await resolveAlert(E, "token_failed", "token");
    await sendAlertNotices(E);
    expect(hits).toHaveLength(0); // its opening never went there, so neither does its recovery
  });

  it("the cooldown holds the webhook too", async () => {
    await setHook();
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "x" });
    await sendAlertNotices(E); await resolveAlert(E, "events_silent", "dom_a"); await sendAlertNotices(E);
    expect(hits).toHaveLength(2);
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "y" });
    expect(await sendAlertNotices(E)).toMatchObject({ held: 1, sent: 0 });
    expect(hits).toHaveLength(2);
  });
});

describe("review fixes", () => {
  it("rows waiting for email (no sendable domain) never starve the webhook", async () => {
    await setHook();
    await E.DB.prepare("UPDATE domains SET sending_state = 'pending'").run();
    for (let i = 0; i < 25; i++) await openAlert(E, "forward_failed", `dom_${String(i).padStart(2, "0")}`, { domain: `d${i}.example.com`, error: "x" });
    await sendAlertNotices(E); await sendAlertNotices(E);
    expect(hits).toHaveLength(25);
  });

  it("a digest whose stamps were lost is answered from the first send within the hour, not mailed twice; it waits past the lease's cut-off", async () => {
    for (const k of ["token_failed", "db_size", "events_silent"] as const) await openAlert(E, k, k === "events_silent" ? "dom_a" : k, { domain: "a.example.com", size: "4 GB", error: "401" });
    expect(await sendAlertNotices(E, undefined, "2026-12-11T07", Date.now() - 1)).toMatchObject({ sent: 0 });
    expect(sentMails()).toHaveLength(0);
    expect((await sendAlertNotices(E, undefined, "2026-12-11T07")).digest).toBe(3);
    expect(sentMails()).toHaveLength(1);
    // As if the Worker stopped after the send, before the stamps.
    await E.DB.prepare("UPDATE alerts SET last_notified_at = NULL").run();
    expect((await sendAlertNotices(E, undefined, "2026-12-11T07")).digest).toBe(3);
    expect(sentMails()).toHaveLength(1);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM alerts WHERE last_notified_at IS NULL").first<number>("n")).toBe(0);
  });

  it("an opening given up on the webhook gives up its recovery too", async () => {
    await setHook();
    hookStatus = 500;
    await openAlert(E, "token_failed", "token", { error: "401" });
    await sendAlertNotices(E, undefined, undefined, Infinity, new Date(Date.now() + HOOK_GIVE_UP_MS + 1000));
    hookStatus = 200;
    await resolveAlert(E, "token_failed", "token");
    await sendAlertNotices(E);
    expect(hits.map((h) => h.body.type)).toEqual(["alert.opened"]); // the failed attempt only; no lone "resolved"
  });

  it("a notice that reached only the webhook starts the cooldown too", async () => {
    await setHook();
    await E.DB.prepare("UPDATE domains SET sending_state = 'pending'").run();
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "x" });
    await sendAlertNotices(E); await resolveAlert(E, "events_silent", "dom_a"); await sendAlertNotices(E);
    expect(hits).toHaveLength(2);
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "y" });
    expect(await sendAlertNotices(E)).toMatchObject({ held: 1 });
    expect(hits).toHaveLength(2);
  });

  it("key grace needs use after the rotation, not before it", async () => {
    const { app } = await appWithKey({ name: "rotated" });
    const k = await E.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(app.id).first<string>("id");
    const now = nowIso();
    await E.DB.prepare("UPDATE keys SET state = 'grace', grace_until = ?2, last_used_at = ?3, updated_at = ?4 WHERE id = ?1").bind(k, plusMs(now, 3 * 3_600_000), plusMs(now, -10 * 60_000), plusMs(now, -5 * 60_000)).run();
    expect(await keyGraceAlerts(E)).toEqual({ opened: 0, resolved: 0 }); // used at -10 min, rotated at -5 min: switched
    await E.DB.prepare("UPDATE keys SET last_used_at = ?2 WHERE id = ?1").bind(k, now).run();
    expect(await keyGraceAlerts(E)).toEqual({ opened: 1, resolved: 0 });
  });

  it("key grace: the rotation time is kept apart from later edits (a rename does not hide the use)", async () => {
    const { app } = await appWithKey({ name: "renamed" });
    const k = await E.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(app.id).first<string>("id");
    expect((await dash("POST", `/api/apps/${app.id}/keys/${k}/rotate`, { grace_hours: 6 })).status).toBe(201);
    const rot = await E.DB.prepare("SELECT rotated_at FROM keys WHERE id = ?1").bind(k).first<string>("rotated_at");
    expect(rot).toEqual(expect.any(String));
    await E.DB.prepare("UPDATE keys SET last_used_at = ?2 WHERE id = ?1").bind(k, plusMs(rot!, 1000)).run();
    expect((await dash("POST", `/api/apps/${app.id}/keys/${k}/rename`, { name: "old one" })).status).toBe(200);
    await E.DB.prepare("UPDATE keys SET updated_at = ?2 WHERE id = ?1").bind(k, plusMs(rot!, 5000)).run(); // the rename's time, after the use
    expect(await keyGraceAlerts(E, plusMs(rot!, 10_000))).toEqual({ opened: 1, resolved: 0 });
  });
});

describe("muted kinds, quiet hours and the digest", () => {
  it("a muted kind opens in the dashboard but nobody is told, nor of its recovery", async () => {
    await setHook();
    await dash("PATCH", "/api/settings", { alerts: { kinds_off: ["events_silent"] } });
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "x" });
    await openAlert(E, "token_failed", "token", { error: "401" });
    const r = await sendAlertNotices(E);
    expect(r).toMatchObject({ sent: 1, muted: 1, hooks: 1 });
    expect(sentMails().map((m) => m.subject)).toEqual([expect.stringContaining("API token")]);
    await resolveAlert(E, "events_silent", "dom_a");
    await sendAlertNotices(E);
    expect(sentMails()).toHaveLength(1); expect(hits).toHaveLength(1);
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["token_failed"]);
  });

  it("during quiet hours notices wait; afterwards several go out as one digest email (the webhook stays one post each)", async () => {
    await setHook();
    await dash("PATCH", "/api/settings", { alerts: { quiet_hours: { start: 22, end: 7, tz: "UTC" } } });
    const night = new Date("2026-12-10T23:00:00Z");
    await openAlert(E, "token_failed", "token", { error: "401" });
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "x" });
    await openAlert(E, "db_size", "db", { size: "4.1 GB" });
    // One opens and resolves during the night: never announced.
    await openAlert(E, "forward_failed", "dom_a", { domain: "a.example.com", error: "z" });
    await resolveAlert(E, "forward_failed", "dom_a");
    const q = await sendAlertNotices(E, undefined, undefined, Infinity, night);
    expect(q.quiet).toContain("quiet hours");
    expect(sentMails()).toHaveLength(0); expect(hits).toHaveLength(0);
    const r = await sendAlertNotices(E, "ownsend.example.com", "2026-12-11T07", Infinity, new Date("2026-12-11T07:05:00Z"));
    expect(r).toMatchObject({ sent: DIGEST_MIN, digest: DIGEST_MIN, hooks: 3 });
    expect(sentMails()).toHaveLength(1);
    expect(sentMails()[0].subject).toBe("[Ownsend] 3 alerts opened");
    expect(sentMails()[0].text).toContain("API token"); expect(sentMails()[0].text).toContain("4.1 GB");
    expect(hits).toHaveLength(3);
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
  });
});

describe("triggers", () => {
  it("complaint rate: per app and domain over 24 hours, above the minimum, resolved when it falls", async () => {
    const { app, key } = await appWithKey({ name: "shop" });
    const to = Array.from({ length: 25 }, (_, i) => `u${i}@example.org`);
    const r = await call(key, msg({ to: to.slice(0, 25).map((a) => a) }));
    expect(r.status).toBe(200);
    await E.DB.prepare("UPDATE recipients SET status = 'delivered' WHERE attempt_id = ?1").bind(r.body.id).run();
    expect(await complaintRateAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    await E.DB.prepare("UPDATE recipients SET status = 'complained' WHERE attempt_id = ?1 AND address = 'u0@example.org'").bind(r.body.id).run();
    expect(await complaintRateAlerts(E)).toEqual({ opened: 2, resolved: 0 }); // 1 of 25 = 4 % over 0.3 %: the app and the domain
    expect((await alertRow("complaint_rate", `app:${app.id}`)).detail_json).toContain('"rate_pct":4');
    await E.DB.prepare("UPDATE settings SET alert_complaint_rate_pct = 5 WHERE id = 1").run();
    expect(await complaintRateAlerts(E)).toEqual({ opened: 0, resolved: 2 });
  });

  it("webhook failing: opens for an app whose webhook is failing, resolves when it answers again", async () => {
    const { app } = await appWithKey({ name: "hooks", patch: { webhook_url: "https://hooks.example.org/in" } });
    expect(await webhookFailingAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    await E.DB.prepare("UPDATE apps SET webhook_state = 'failing' WHERE id = ?1").bind(app.id).run();
    expect(await webhookFailingAlerts(E)).toEqual({ opened: 1, resolved: 0 });
    expect(await webhookFailingAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    await E.DB.prepare("UPDATE apps SET webhook_state = 'active' WHERE id = ?1").bind(app.id).run();
    expect(await webhookFailingAlerts(E)).toEqual({ opened: 0, resolved: 1 });
  });

  it("budget near: an app at the threshold share of today's budget; the next day resolves it", async () => {
    const { app } = await appWithKey({ name: "budgeted" });
    const today = nowIso().slice(0, 10);
    await E.DB.prepare("INSERT INTO budgets (app_id, day, limit_recipients, used) VALUES (?1, ?2, 100, 79)").bind(app.id, today).run();
    expect(await budgetAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    await E.DB.prepare("UPDATE budgets SET used = 80 WHERE app_id = ?1").bind(app.id).run();
    expect(await budgetAlerts(E)).toEqual({ opened: 1, resolved: 0 });
    expect((await alertRow("budget_near", `app:${app.id}`)).detail_json).toContain('"pct":80');
    expect(await budgetAlerts(E, plusMs(nowIso(), 24 * 3_600_000))).toEqual({ opened: 0, resolved: 1 });
  });

  it("key grace: an old key used in the last day whose grace ends within a day", async () => {
    const { app } = await appWithKey({ name: "rotating" });
    const k = await E.DB.prepare("SELECT id FROM keys WHERE app_id = ?1").bind(app.id).first<string>("id");
    const now = nowIso();
    await E.DB.prepare("UPDATE keys SET state = 'grace', grace_until = ?2, last_used_at = ?3, updated_at = ?4 WHERE id = ?1").bind(k, plusMs(now, 48 * 3_600_000), now, plusMs(now, -60_000)).run();
    expect(await keyGraceAlerts(E)).toEqual({ opened: 0, resolved: 0 }); // two days left
    await E.DB.prepare("UPDATE keys SET grace_until = ?2 WHERE id = ?1").bind(k, plusMs(now, 3 * 3_600_000)).run();
    expect(await keyGraceAlerts(E)).toEqual({ opened: 1, resolved: 0 });
    const v = (await dash("GET", "/api/alerts")).body.alerts[0];
    expect(v.text).toContain("rotating: the old key"); expect(v.link).toBe(`/app/apps/${app.id}/keys`);
    await E.DB.prepare("UPDATE keys SET last_used_at = ?2 WHERE id = ?1").bind(k, plusMs(now, -30 * 3_600_000)).run();
    expect(await keyGraceAlerts(E)).toEqual({ opened: 0, resolved: 1 }); // not used any more
  });
});

describe("test alert", () => {
  it("sends one test on each channel and says how each went", async () => {
    await setHook();
    const r = await dash("POST", "/api/settings/alerts/test");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ webhook: { ok: true, status: 200 }, email: { ok: true, to: "alerts@example.net" } });
    expect(hits[0].body.type).toBe("alert.test");
    expect(sentMails()[0].subject).toBe("[Ownsend] Test alert");
    hookStatus = 404;
    expect((await dash("POST", "/api/settings/alerts/test")).body.webhook).toMatchObject({ ok: false, status: 404, error: "HTTP 404" });
    expect(await audit("alerts.test")).toHaveLength(2);
  });
});
