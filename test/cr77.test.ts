import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, appWithKey, call, calls, msg, cfPlan } from "./send";
import { mime, mail } from "./inbound-fake";
import { handleInbound } from "../src/inbound";
import { dispatchQueued } from "../src/send/queued";
import { retention } from "../src/jobs/retention";
import { tokenStatus } from "../src/token";

/** behaviours the dashboard, the tools or the docs described and the code did not do. */
let key: string;
let appId: string;
const realSendBatch = E.JOBS.sendBatch.bind(E.JOBS);
const send = (over: Record<string, unknown> = {}) => call(key, msg(over));
const attempt = (id: string) => E.DB.prepare("SELECT state, reason, charged, refunded_at FROM attempts WHERE id = ?1").bind(id).first<any>();
const used = async () => (await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")) ?? 0;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const comeDue = (id: string) => E.DB.prepare("UPDATE attempts SET queued_at = ?2, scheduled_at = ?2 WHERE id = ?1").bind(id, ago(1000)).run();
const keyId = async () => (await E.DB.prepare("SELECT id FROM keys WHERE app_id = ?1 AND state = 'active'").bind(appId).first<string>("id"))!;
const DAY = 86_400_000;

afterEach(() => { (E.JOBS as any).sendBatch = realSendBatch; });
beforeEach(async () => {
  (E.JOBS as any).sendBatch = async () => {};
  await resetDb(); resetFake(); await connect();
  await E.DB.prepare("UPDATE settings SET token_permissions_json = NULL, db_size_bytes_last = NULL, retention_bodies_days = 7, retention_inbound_days = 30 WHERE id = 1").run();
  await seedDomain("dom_a", "a.example.com");
  ({ app: { id: appId }, key } = await appWithKey({ patch: { daily_budget_recipients: 100 } }));
});

describe("a scheduled email, when it is due", () => {
  it("is failed and refunded when its key was revoked meanwhile", async () => {
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    expect(await used()).toBe(1);
    expect((await dash("POST", `/api/apps/${appId}/keys/${await keyId()}/revoke`)).status).toBe(200);
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("failed");
    expect(calls).toHaveLength(0);
    expect(await attempt(id)).toMatchObject({ state: "failed", reason: "key_revoked", refunded_at: expect.any(String) });
    expect(await used()).toBe(0);
  });

  it("still leaves after a rotation, with no grace or once the grace is over: the app is the same", async () => {
    const a = (await send({ scheduled_at: "in 1 hour" })).body.id;
    const old = await keyId();
    const r0 = await dash("POST", `/api/apps/${appId}/keys/${old}/rotate`, { grace_hours: 0 });
    expect(r0.status).toBe(201);
    expect(await E.DB.prepare("SELECT state, revoked_at = rotated_at AS same FROM keys WHERE id = ?1").bind(old).first()).toEqual({ state: "revoked", same: 1 });
    await comeDue(a);
    expect(await dispatchQueued(E, a)).toBe("sent");
    // With a grace that has run out: the row still says grace, the key no longer works, the email leaves.
    key = r0.body.key;
    const b = (await send({ scheduled_at: "in 1 hour", subject: "Order 2" })).body.id;
    const second = await keyId();
    expect((await dash("POST", `/api/apps/${appId}/keys/${second}/rotate`, { grace_hours: 1 })).status).toBe(201);
    await E.DB.prepare("UPDATE keys SET grace_until = ?2 WHERE id = ?1").bind(second, ago(1000)).run();
    await comeDue(b);
    expect(await dispatchQueued(E, b)).toBe("sent");
    expect(calls).toHaveLength(2);
  });

  it("a key in grace that is then revoked by hand stops what it had waiting", async () => {
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    const old = await keyId();
    await dash("POST", `/api/apps/${appId}/keys/${old}/rotate`, { grace_hours: 24 });
    await new Promise((r) => setTimeout(r, 3));
    expect((await dash("POST", `/api/apps/${appId}/keys/${old}/revoke`)).status).toBe(200);
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("failed");
    expect(await attempt(id)).toMatchObject({ state: "failed", reason: "key_revoked" });
  });

  it("is failed and refunded when a recipient is outside the allowed list as it is now", async () => {
    const id = (await send({ scheduled_at: "in 1 hour", to: ["ann@example.org", "bob@example.org"] })).body.id;
    const kept = (await send({ scheduled_at: "in 1 hour", to: ["ann@example.org"], subject: "Order 2" })).body.id;
    expect(await used()).toBe(3);
    expect((await dash("PATCH", `/api/apps/${appId}`, { recipient_allow: ["ann@example.org"] })).status).toBe(200);
    await comeDue(id); await comeDue(kept);
    expect(await dispatchQueued(E, id)).toBe("failed");
    const a = await attempt(id);
    expect(a).toMatchObject({ state: "failed", reason: "recipient_not_allowed", refunded_at: expect.any(String) });
    expect(calls).toHaveLength(0);
    expect(await dispatchQueued(E, kept)).toBe("sent");
    expect(await used()).toBe(1);
    // The list lifted again: nothing is held back.
    await dash("PATCH", `/api/apps/${appId}`, { recipient_allow: null });
    const c = (await send({ scheduled_at: "in 1 hour", to: ["zed@example.org"], subject: "Order 3" })).body.id;
    await comeDue(c);
    expect(await dispatchQueued(E, c)).toBe("sent");
  });
});

describe("the budget", () => {
  it("gives back a recipient Cloudflare turns down as suppressed at send time", async () => {
    cfPlan({ result: { queued: ["ann@example.org"], suppressed_recipients: ["sup@example.org"] } });
    const r = await send({ to: ["ann@example.org", "sup@example.org"] });
    expect(r.status).toBe(200);
    expect(await used()).toBe(1);
    expect(await attempt(r.body.id)).toMatchObject({ charged: 1, refunded_at: null });
    // Every recipient sent: nothing given back.
    cfPlan({});
    const r2 = await send({ to: ["ann@example.org", "bob@example.org"], subject: "Order 2" });
    expect(await attempt(r2.body.id)).toMatchObject({ charged: 2, refunded_at: null });
    expect(await used()).toBe(3);
  });
});

describe("receiving switched off", () => {
  const to = "sales@a.example.com";
  const deliver = (n: number) => { const m = mail(mime({ to, messageId: `<m${n}@sender.example>` }), { to }); return handleInbound(E, m).then((r) => ({ r, m })); };
  beforeEach(async () => {
    await E.DB.prepare("INSERT INTO rules (id, domain_id, position, name, match_type, match_value, action, enabled, created_at, updated_at) VALUES ('rule_1', 'dom_a', 0, 'keep', 'exact', 'sales', 'store', 1, ?1, ?1)").bind(ago(0)).run();
  });

  it("mail for the domain is refused and its rules do not run; enabled or degraded, they do", async () => {
    await E.DB.prepare("UPDATE domains SET receiving_state = 'off' WHERE id = 'dom_a'").run();
    const off = await deliver(1);
    expect(off.r.outcome).toBe("rejected");
    expect(off.m.rejected).toBe("no mailbox here");
    expect(await E.DB.prepare("SELECT outcome, reason, rule_id, raw_r2_key FROM inbound WHERE id = ?1").bind(off.r.id).first()).toEqual({ outcome: "rejected", reason: "receiving is off for a.example.com", rule_id: null, raw_r2_key: null });
    // While receiving is being turned on (the run holds the domain, the state is written last), mail is not turned away.
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?1 WHERE id = 'dom_a'").bind(new Date(Date.now() + 60_000).toISOString()).run();
    expect((await deliver(4)).r.outcome).toBe("stored");
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?1 WHERE id = 'dom_a'").bind(ago(1000)).run();
    expect((await deliver(5)).r.outcome).toBe("rejected");
    for (const [n, state] of [[2, "enabled"], [3, "degraded"]] as const) {
      await E.DB.prepare("UPDATE domains SET receiving_state = ?1 WHERE id = 'dom_a'").bind(state).run();
      const on = await deliver(n);
      expect(on.r.outcome, state).toBe("stored");
      expect(on.m.rejected, state).toBeNull();
    }
  });
});

describe("Overview", () => {
  const perms = async (d1: boolean) => {
    const fp = (await tokenStatus(E)).fingerprint;
    await E.DB.prepare("UPDATE settings SET token_fingerprint = ?2, token_permissions_json = ?1 WHERE id = 1").bind(JSON.stringify({ fingerprint: fp, checks: [{ name: "Email Sending: Edit", ok: true, required: true }, { name: "D1: Read", ok: d1, required: false }] }), fp).run();
  };
  const kinds = async () => (await dash("GET", "/api/overview")).body.needs_attention.map((x: any) => x.kind);

  it("says the storage limits do not apply when the token cannot read D1; silent when it can or was never tested", async () => {
    expect(await kinds()).toEqual([]);
    await perms(true);
    expect(await kinds()).toEqual([]);
    await perms(false);
    const rows = (await dash("GET", "/api/overview")).body.needs_attention;
    expect(rows).toEqual([{ kind: "db_unmeasured", chip: ["storage", "unmeasured"], text: expect.stringMatching(/D1: Read.*do not apply\.$/), href: "/app/settings/account#token", destination: "Settings › Cloudflare token" }]);
    // A size measured with an earlier token is still what the limits use: the row says so instead.
    await E.DB.prepare("UPDATE settings SET db_size_bytes_last = ?1 WHERE id = 1").bind(2.5 * 1024 ** 3).run();
    expect((await dash("GET", "/api/overview")).body.needs_attention[0].text).toMatch(/keep using the last size measured, 2\.5 GB\.$/);
  });
});

describe("retention", () => {
  const inbound = (id: string, expires: string, created = ago(0)) => E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, size_bytes, outcome, expires_at, created_at, updated_at) VALUES (?1, 'dom_a', 'done', 'a@b.example', 'sales@a.example.com', 10, 'webhook_delivered', ?2, ?3, ?3)").bind(id, expires, created).run();
  const delivery = (id: string, subject: string, r2: string | null) => E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, payload_json, payload_r2_key, endpoint_url, state, deadline_at, created_at, updated_at) VALUES (?1, ?2, ?1, 'inbound.received', ?3, ?4, ?5, 'https://hooks.example.com/x', 'delivered', ?6, ?6, ?6)").bind(id, appId, subject, r2 ? null : "{\"text\":\"secret\"}", r2, ago(0)).run();

  it("an inbound message takes its webhook deliveries with it, payload objects included", async () => {
    await inbound("in_old", ago(1000)); await inbound("in_new", new Date(Date.now() + DAY).toISOString());
    await E.R2.put("payloads/big", "{\"html\":\"secret\"}");
    await E.R2.put("payloads/keep", "{}");
    await delivery("dl_1", "in_old", null); await delivery("dl_2", "in_old", "payloads/big"); await delivery("dl_3", "in_new", "payloads/keep");
    await retention(E);
    expect((await E.DB.prepare("SELECT id FROM inbound ORDER BY id").all()).results).toEqual([{ id: "in_new" }]);
    expect((await E.DB.prepare("SELECT id FROM deliveries ORDER BY id").all()).results).toEqual([{ id: "dl_3" }]);
    expect(await E.R2.get("payloads/big")).toBeNull();
    expect(await E.R2.get("payloads/keep")).not.toBeNull();
  });

  it("shortened: what is already stored gets the shorter date; lengthened or unchanged: dates stay", async () => {
    const at = (await send()).body.id;
    const iso = (ms: number) => new Date(ms).toISOString();
    const made = Date.now() - 3 * DAY;
    await E.DB.prepare("UPDATE attempts SET created_at = ?2, finished_at = ?2, body_r2_key = 'bodies/x', body_expires_at = ?3 WHERE id = ?1").bind(at, iso(made), iso(made + 5 * DAY)).run();
    await E.DB.prepare("UPDATE settings SET retention_bodies_days = 5 WHERE id = 1").run();
    await inbound("in_1", iso(made + 30 * DAY), iso(made));
    const dates = async () => ({ body: (await E.DB.prepare("SELECT body_expires_at AS d FROM attempts WHERE id = ?1").bind(at).first<any>()).d, inbound: (await E.DB.prepare("SELECT expires_at AS d FROM inbound WHERE id = 'in_1'").first<any>()).d });
    // Longer, or the same: untouched.
    expect((await dash("PATCH", "/api/settings", { retention: { bodies_days: 7, inbound_days: 30 } })).status).toBe(200);
    expect(await dates()).toEqual({ body: iso(made + 5 * DAY), inbound: iso(made + 30 * DAY) });
    // Shorter: counted from when each was stored.
    expect((await dash("PATCH", "/api/settings", { retention: { bodies_days: 4, inbound_days: 10 } })).status).toBe(200);
    expect(await dates()).toEqual({ body: iso(made + 4 * DAY), inbound: iso(made + 10 * DAY) });
    // Shorter than their age: due now, the daily run deletes them.
    expect((await dash("PATCH", "/api/settings", { retention: { bodies_days: 1, inbound_days: 1 } })).status).toBe(200);
    expect(await dates()).toEqual({ body: iso(made + DAY), inbound: iso(made + DAY) });
    await retention(E);
    expect(await E.DB.prepare("SELECT id FROM inbound WHERE id = 'in_1'").first()).toBeNull();
    expect((await E.DB.prepare("SELECT body_r2_key AS k FROM attempts WHERE id = ?1").bind(at).first<any>()).k).toBeNull();
  });
});
