import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, appWithKey, call, calls, msg, onCf } from "./send";
import { reconcile } from "../src/jobs/reconcile";
import { silentSince } from "../src/domains";
import { dispatchQueued } from "../src/send/queued";
import { retention } from "../src/jobs/retention";

/** sandbox keys (cr_test_…). Checked and recorded like any send; never sent to Cloudflare, never charged. */
let live: string; let test: string; let appId: string;
const realSendBatch = E.JOBS.sendBatch.bind(E.JOBS);
const used = async () => (await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")) ?? 0;
const attempt = (id: string) => E.DB.prepare("SELECT state, sandbox, charged, budget_day FROM attempts WHERE id = ?1").bind(id).first<any>();
const statuses = async (id: string) => (await E.DB.prepare("SELECT address, status FROM recipients WHERE attempt_id = ?1 ORDER BY address").bind(id).all<any>()).results.map((r) => `${r.address}:${r.status}`);

afterEach(() => { (E.JOBS as any).sendBatch = realSendBatch; });
beforeEach(async () => {
  (E.JOBS as any).sendBatch = async () => {};
  await E.DB.prepare("UPDATE settings SET kill_switch = 0 WHERE id = 1").run();
  await resetDb(); resetFake(); await connect();
  await seedDomain("dom_a", "a.example.com");
  await seedDomain("dom_b", "b.example.com");
  ({ app: { id: appId }, key: live } = await appWithKey({ patch: { daily_budget_recipients: 2, body_retention: false } }));
  const r = await dash("POST", `/api/apps/${appId}/keys`, { name: "CI", mode: "test" });
  expect(r.status).toBe(201);
  test = r.body.key;
});

describe("test keys", () => {
  it("are minted as cr_test_…, say so on the Keys list and in the audit log, and keep their mode when rotated", async () => {
    expect(test).toMatch(/^cr_test_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(live).toMatch(/^cr_live_/);
    const keys = (await dash("GET", `/api/apps/${appId}`)).body.keys;
    const k = keys.find((x: any) => x.name === "CI");
    expect(k).toMatchObject({ mode: "test", prefix: test.slice(0, 16) });
    expect(keys.find((x: any) => x.name !== "CI").mode).toBe("live");
    const au = await E.DB.prepare("SELECT detail_json FROM audit WHERE action = 'key.create' ORDER BY created_at DESC LIMIT 1").first<string>("detail_json");
    expect(JSON.parse(au!)).toMatchObject({ mode: "test", name: "CI" });
    const rot = await dash("POST", `/api/apps/${appId}/keys/${k.id}/rotate`, { grace_hours: 0 });
    expect(rot.body.key).toMatch(/^cr_test_/); expect(rot.body.row.mode).toBe("test");
    expect((await dash("POST", `/api/apps/${appId}/keys`, { mode: "staging" })).status).toBe(422);
  });
});

describe("sending with a test key", () => {
  it("never calls Cloudflare: every recipient is recorded delivered, with a sandbox message id", async () => {
    const r = await call(test, msg({ to: ["ann@example.org", "bob@example.org"], cc: ["cc@example.org"] }));
    expect(r.status).toBe(200);
    expect(r.body.message_id).toMatch(/^<em_[0-9a-z]{26}@sandbox\.courier\.invalid>$/);
    expect(calls).toEqual([]);
    expect(await attempt(r.body.id)).toMatchObject({ state: "sent", sandbox: 1, charged: 0, budget_day: null });
    expect(await statuses(r.body.id)).toEqual(["ann@example.org:delivered", "bob@example.org:delivered", "cc@example.org:delivered"]);
    const got = await call(test, undefined, {}, "GET", `/api/emails/${r.body.id}`);
    expect(got.body).toMatchObject({ id: r.body.id, sandbox: true, last_event: "delivered" });
    expect((await call(live, undefined, {}, "GET", `/api/emails/${r.body.id}`)).body.sandbox).toBe(true); // the app's email, whichever key reads it
    // Its body is kept for the preview even though this app keeps no bodies; a live send's is not.
    expect(got.body.text).toBe("hi");
    const l = await call(live, msg({ subject: "live one" }));
    expect((await call(live, undefined, {}, "GET", `/api/emails/${l.body.id}`)).body.text).toBeNull();
  });
  it("is not charged to the daily budget, so an exhausted budget does not stop it; a live key still is", async () => {
    for (let i = 0; i < 3; i++) expect((await call(test, msg({ subject: `t${i}`, to: ["a@example.org", "b@example.org"] }))).status).toBe(200);
    expect(await used()).toBe(0);
    expect((await call(live, msg({ subject: "l1", to: ["a@example.org", "b@example.org"] }))).status).toBe(200);
    expect(await used()).toBe(2);
    expect(calls).toHaveLength(1);
    expect((await call(live, msg({ subject: "l2" }))).status).toBe(429);
    expect((await call(test, msg({ subject: "t9" }))).status).toBe(200);
  });
  it("the same body, or the same Idempotency-Key, from a test key and a live key are two sends: a live email is never answered from a sandbox one", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: null });
    const s = await call(test, msg());
    const l = await call(live, msg());
    expect(l.status).toBe(200); expect(l.body.id).not.toBe(s.body.id);
    expect(calls).toHaveLength(1);
    const sk = await call(test, msg({ subject: "k" }), { "Idempotency-Key": "order-7" });
    const lk = await call(live, msg({ subject: "k" }), { "Idempotency-Key": "order-7" });
    expect(lk.body.id).not.toBe(sk.body.id);
    expect(calls).toHaveLength(2);
    // Each still replays itself.
    expect((await call(test, msg({ subject: "k" }), { "Idempotency-Key": "order-7" })).body.id).toBe(sk.body.id);
    expect((await call(live, msg({ subject: "k" }), { "Idempotency-Key": "order-7" })).body.id).toBe(lk.body.id);
  });
  it("is checked like a live send: an ungranted domain, a bad request and a suppressed recipient behave the same", async () => {
    for (const k of [live, test]) {
      const r = await call(k, msg({ from: "x@b.example.com" }));
      expect(r.body.name).toBe("forbidden_sender");
      expect(r.status).toBe(403);
      expect((await call(k, msg({ to: [] }))).status).toBe(422);
    }
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, synced_at, created_at) VALUES ('gone@example.org', 'account', 'hard bounce', 'test', ?1, ?1)").bind(new Date().toISOString()).run();
    const r = await call(test, msg({ to: ["gone@example.org", "ann@example.org"] }));
    expect(await statuses(r.body.id)).toEqual(["ann@example.org:delivered", "gone@example.org:suppressed"]);
    expect(calls).toEqual([]);
  });
  it("keeps to the per-minute burst limit", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { burst_per_minute: 1, daily_budget_recipients: null });
    expect((await call(test, msg({ subject: "b1" }))).status).toBe(200);
    expect((await call(test, msg({ subject: "b2" }))).status).toBe(429);
  });
  it("a scheduled send and a batch made with a test key leave without Cloudflare too", async () => {
    const s = await call(test, msg({ scheduled_at: new Date(Date.now() + 3600_000).toISOString() }));
    expect(s.status).toBe(200);
    await E.DB.prepare("UPDATE attempts SET queued_at = ?2, scheduled_at = ?2 WHERE id = ?1").bind(s.body.id, new Date(Date.now() - 1000).toISOString()).run();
    expect(await dispatchQueued(E, s.body.id)).toBe("sent");
    expect(await attempt(s.body.id)).toMatchObject({ state: "sent", sandbox: 1 });
    // A batch bigger than the budget is still admitted (its budget pre-check skips sandbox sends).
    const b = await call(test, [msg({ to: ["a@example.org", "b@example.org"] }), msg({ to: ["c@example.org"] })], {}, "POST", "/api/emails/batch");
    expect(b.status).toBe(200);
    for (const { id } of b.body.data) { expect(await dispatchQueued(E, id)).toBe("sent"); expect((await attempt(id)).sandbox).toBe(1); }
    expect(calls).toEqual([]);
    expect(await used()).toBe(0);
  });
});

describe("interrupted sandbox sends", () => {
  it("reconciliation finishes one as delivered, never unknown, and never asks Cloudflare's analytics about it", async () => {
    const graph: string[] = [];
    onCf(async (input) => { graph.push(String(input)); return Response.json({ data: { viewer: { accounts: [] } } }); });
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/c" });
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, synced_at, created_at) VALUES ('gone@example.org', 'account', 'hard bounce', 'test', ?1, ?1)").bind(new Date().toISOString()).run();
    const r = await call(test, msg({ to: ["ann@example.org", "bob@example.org"], cc: ["gone@example.org"] }));
    await E.DB.prepare("DELETE FROM deliveries").run();
    // As if the Worker had died before writing the outcome: accepted, recipients pending, a recheck due, the key claimed.
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    await E.DB.prepare("UPDATE attempts SET state = 'accepted', finished_at = NULL, created_at = ?2 WHERE id = ?1").bind(r.body.id, old).run();
    await E.DB.prepare("UPDATE recipients SET status = 'accepted', terminal = 0, rank = 0, next_check_at = ?2 WHERE attempt_id = ?1 AND status <> 'suppressed'").bind(r.body.id, old).run();
    await E.DB.prepare("UPDATE idem SET state = 'claimed', response_json = NULL WHERE attempt_id = ?1").bind(r.body.id).run();
    await reconcile(E);
    expect(await attempt(r.body.id)).toMatchObject({ state: "partial", sandbox: 1 }); // as deliver() would have: one suppressed
    expect(await statuses(r.body.id)).toEqual(["ann@example.org:delivered", "bob@example.org:delivered", "gone@example.org:suppressed"]);
    const hooks = (await E.DB.prepare("SELECT event_type, recipient_id FROM deliveries WHERE subject_id = ?1").bind(r.body.id).all<any>()).results;
    expect(hooks.map((h: any) => h.event_type)).toEqual(["email.delivered", "email.delivered"]);
    expect(JSON.parse((await E.DB.prepare("SELECT response_json FROM idem WHERE attempt_id = ?1").bind(r.body.id).first<string>("response_json"))!)).toMatchObject({ id: r.body.id });
    // A sandbox recipient left waiting for a recheck is not looked up either.
    await E.DB.prepare("UPDATE recipients SET status = 'unknown', terminal = 0, next_check_at = ?2 WHERE attempt_id = ?1").bind(r.body.id, old).run();
    await reconcile(E);
    expect(graph.filter((u) => u.includes("graphql"))).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("and the events_silent alert", () => {
  it("a sandbox send never makes a domain look silent: Cloudflare sends no events for it", async () => {
    const r = await call(test, msg());
    const two = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await E.DB.prepare("UPDATE attempts SET created_at = ?2 WHERE id = ?1").bind(r.body.id, two).run();
    const dom = await E.DB.prepare("SELECT d.* FROM domains d JOIN attempts a ON a.domain_id = d.id WHERE a.id = ?1").bind(r.body.id).first<any>();
    expect(await silentSince(E, { ...dom, events_last_seen_at: null })).toBeNull();
    await E.DB.prepare("UPDATE attempts SET sandbox = 0 WHERE id = ?1").bind(r.body.id).run(); // the same send, live, would be
    expect(await silentSince(E, { ...dom, events_last_seen_at: null })).toBe(two);
  });
  it("Overview's totals and the domain's sending numbers count only real sends", async () => {
    const before = (await dash("GET", "/api/overview")).body.totals["24h"];
    const r = await call(test, msg());
    const after = (await dash("GET", "/api/overview")).body.totals["24h"];
    expect(after).toMatchObject({ attempts: before.attempts, delivered: before.delivered });
    const domainId = await E.DB.prepare("SELECT domain_id FROM attempts WHERE id = ?1").bind(r.body.id).first<string>("domain_id");
    const d = (await dash("GET", `/api/domains/${domainId}`)).body;
    expect(d.sending).toMatchObject({ sent_24h: 0, delivered_24h: 0, last_send_at: null });
  });
});

describe("in the log and retention", () => {
  it("log rows carry sandbox, and the sandbox filter shows only them or hides them", async () => {
    const s = await call(test, msg({ subject: "sandboxed" }));
    const l = await call(live, msg({ subject: "real" }));
    const rows = async (q = "") => (await dash("GET", `/api/log?direction=out${q}`)).body.rows;
    const all = await rows();
    expect(all.find((r: any) => r.id === s.body.id).sandbox).toBe(true);
    expect(all.find((r: any) => r.id === l.body.id).sandbox).toBeUndefined();
    expect((await rows("&sandbox=only")).map((r: any) => r.id)).toEqual([s.body.id]);
    expect((await rows("&sandbox=hide")).map((r: any) => r.id)).toEqual([l.body.id]);
    expect((await dash("GET", "/api/log?sandbox=only")).body.rows.map((r: any) => r.id)).toEqual([s.body.id]); // no inbound, no rejections
    expect((await dash("GET", "/api/log?sandbox=maybe")).status).toBe(400);
    expect((await dash("GET", `/api/emails/${s.body.id}`)).body.attempt.sandbox).toBe(true);
    // The Log drawer tells "the app keeps no bodies" from "this message has none" by the app's current setting.
    expect((await dash("GET", `/api/emails/${l.body.id}`)).body.email.app).toMatchObject({ id: appId, body_retention: false });
    await dash("PATCH", `/api/apps/${appId}`, { body_retention: true });
    expect((await dash("GET", `/api/emails/${l.body.id}`)).body).toMatchObject({ email: { app: { body_retention: true } }, body: { state: "not_retained" } });
  });
  it("retention removes sandbox emails after a week, live ones of the same age stay", async () => {
    const s = await call(test, msg({ subject: "s" }));
    const l = await call(live, msg({ subject: "l" }));
    const old = new Date(Date.now() - 8 * 86400_000).toISOString();
    await E.DB.prepare("UPDATE attempts SET created_at = ?1").bind(old).run();
    await retention(E);
    expect(await attempt(s.body.id)).toBeNull();
    expect(await attempt(l.body.id)).not.toBeNull();
  });
});
