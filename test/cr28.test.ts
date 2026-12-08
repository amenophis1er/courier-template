import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, calls, appWithKey, cfPlan } from "./send";

/** a test message sent as an app with its key (GET/POST /app/api/apps/:id/test), the add-app wizard's last step. */
const view = async (id: string) => (await dash("GET", `/api/apps/${id}/test`)).body;
const attempts = () => E.DB.prepare("SELECT id, app_id, key_id, idem_key, from_addr, subject FROM attempts ORDER BY created_at").all<any>().then((r) => r.results);
const audits = (action: string) => E.DB.prepare("SELECT detail_json FROM audit WHERE action = ?1").bind(action).all<any>().then((r) => r.results.map((x) => JSON.parse(x.detail_json)));
const unlock = async (id: string) => { const s = (await E.KV.get(`apptest:v1:${id}`, "json")) as any; s.lock_until = null; await E.KV.put(`apptest:v1:${id}`, JSON.stringify(s)); };

beforeEach(async () => {
  await resetDb(); resetFake(); await connect();
  await seedDomain("dom_a", "a.example.com"); await seedDomain("dom_b", "b.example.com"); await seedDomain("dom_p", "p.example.com", false);
  await E.KV.delete("apptest:v1:x");
});

describe("the view", () => {
  it("derives the sender from the app name and its first sendable grant, prefers a default from on a granted domain, names the live key", async () => {
    const { app, key } = await appWithKey({ name: "Shop Mail", grants: ["dom_b", "dom_a"] });
    let v = await view(app.id);
    expect(v.app).toEqual({ id: app.id, name: "Shop Mail", state: "active" });
    expect(v.from).toEqual({ address: "shop-mail@a.example.com", name: "Shop Mail" }); // grants come back sorted by name
    expect(v.key).toMatchObject({ prefix: key.slice(0, 16), state: "active" });
    expect(v.test).toEqual({ to: null, sent_at: null, idempotency_key: null, pending: false, lock_until: null, outcome: null });
    await dash("PATCH", `/api/apps/${app.id}`, { default_from: "Receipts <receipts@b.example.com>" });
    v = await view(app.id);
    expect(v.from).toEqual({ address: "receipts@b.example.com", name: "Receipts" });
    // A default from off the granted domains is not used (it could not send anyway).
    await E.DB.prepare("UPDATE apps SET default_from = 'x@elsewhere.example' WHERE id = ?1").bind(app.id).run();
    expect((await view(app.id)).from.address).toBe("shop-mail@a.example.com");
    expect(JSON.stringify(v)).not.toContain(key);
  });

  it("404 for the system app, an unknown or an archived app; no sendable grant and no live key show as null", async () => {
    expect((await dash("GET", "/api/apps/app_system/test")).status).toBe(404);
    expect((await dash("GET", "/api/apps/app_nope/test")).status).toBe(404);
    const { app } = await appWithKey({ name: "old", grants: ["dom_a"] });
    await dash("POST", `/api/apps/${app.id}/archive`);
    expect((await dash("GET", `/api/apps/${app.id}/test`)).status).toBe(404);
    const { app: b } = await appWithKey({ name: "bare", grants: ["dom_b"] });
    await E.DB.prepare("UPDATE domains SET sending_state = 'pending' WHERE id = 'dom_b'").run();
    const keys = (await dash("GET", `/api/apps/${b.id}`)).body.keys;
    await dash("POST", `/api/apps/${b.id}/keys/${keys[0].id}/revoke`);
    const v = await view(b.id);
    expect(v.from).toBeNull(); expect(v.key).toBeNull();
  });
});

describe("the send", () => {
  it("validates the recipient; refuses a paused app, no live key, no sendable domain", async () => {
    const { app } = await appWithKey({ name: "Billing", grants: ["dom_a"] });
    expect((await dash("POST", `/api/apps/${app.id}/test`, { to: "nope" })).status).toBe(422);
    expect((await dash("POST", `/api/apps/${app.id}/test`, { to: "Me <me@example.org>" })).status).toBe(422);
    expect((await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" }, { origin: null })).status).toBe(403);
    await dash("POST", `/api/apps/${app.id}/pause`, { reason: "hold" });
    let r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("app_paused");
    await dash("POST", `/api/apps/${app.id}/resume`);
    const keys = (await dash("GET", `/api/apps/${app.id}`)).body.keys;
    await dash("POST", `/api/apps/${app.id}/keys/${keys[0].id}/revoke`);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("no_live_key");
    await dash("POST", `/api/apps/${app.id}/keys`, {});
    await E.DB.prepare("UPDATE domains SET sending_state = 'pending' WHERE id = 'dom_a'").run();
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("no_sendable_domain");
    expect(calls).toHaveLength(0);
    expect((await dash("POST", "/api/apps/app_system/test", { to: "me@example.org" })).status).toBe(404);
  });

  it("sends as the app with its newest live key, records the attempt under app and key, audits, locks 60 s; the same address replays after the lock", async () => {
    const { app, key } = await appWithKey({ name: "Billing", grants: ["dom_a"] });
    await E.DB.prepare("UPDATE keys SET created_at = '2026-01-01T00:00:00.000Z' WHERE app_id = ?1").bind(app.id).run(); // the first key is older by more than a millisecond
    const second = (await dash("POST", `/api/apps/${app.id}/keys`, {})).body;
    let r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.from).toEqual({ address: "billing@a.example.com", name: "Billing" });
    expect(calls[0].body.subject).toBe("Courier test message from Billing");
    expect(calls[0].body.text).toContain("sent by the app Billing with its key");
    const t = r.body.test;
    expect(t.to).toBe("me@example.org"); expect(t.idempotency_key).toMatch(/^app-test-[0-9a-f]{24}-0$/); expect(t.lock_until).toBeTruthy();
    expect(t.outcome).toMatchObject({ address: "me@example.org", status: "sent" });
    const rows = await attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ app_id: app.id, key_id: second.row.id, idem_key: t.idempotency_key, from_addr: "billing@a.example.com" });
    expect(await audits("app.test")).toEqual([{ app: "Billing", to: "me@example.org", from: "billing@a.example.com", key_prefix: second.key.slice(0, 16) }]);
    expect(JSON.stringify(r.body)).not.toContain(key); expect(JSON.stringify(r.body)).not.toContain(second.key);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("too_soon");
    await unlock(app.id);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(1); expect(r.body.test.sent_at).toBe(t.sent_at);
    expect(await audits("app.test")).toHaveLength(1);
    // Another address is a new message; the view follows the latest.
    await unlock(app.id);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "other@example.org" });
    expect(calls).toHaveLength(2); expect(r.body.test.to).toBe("other@example.org");
    expect((await view(app.id)).test.to).toBe("other@example.org");
  });

  it("a refused send releases the lock, burns the key and is not audited; the next try is a new generation; a failed outcome is resent", async () => {
    const { app } = await appWithKey({ name: "Billing", grants: ["dom_a"] });
    cfPlan({ status: 400, code: 10203, message: "invalid" } as any);
    let r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(502); expect(r.body.name).toBe("provider_error");
    let v = await view(app.id);
    expect(v.test.lock_until).toBeNull(); expect(v.test.pending).toBe(false);
    expect(await audits("app.test")).toHaveLength(0);
    cfPlan({} as any);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(200); expect(r.body.test.idempotency_key).toMatch(/-1$/);
    await E.DB.prepare("UPDATE recipients SET status = 'bounced_hard', terminal = 1 WHERE address = 'me@example.org'").run();
    await unlock(app.id);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(200); expect(r.body.test.idempotency_key).toMatch(/-2$/);
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("a changed sender is a new message, not a replay conflict", async () => {
    const { app } = await appWithKey({ name: "Billing", grants: ["dom_a", "dom_b"] });
    let r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(1);
    await dash("PATCH", `/api/apps/${app.id}`, { default_from: "Receipts <receipts@b.example.com>" });
    await unlock(app.id);
    r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(200); expect(calls).toHaveLength(2);
    expect(calls[1].body.from).toEqual({ address: "receipts@b.example.com", name: "Receipts" });
    expect(r.body.test.idempotency_key).not.toBe((await attempts())[0].idem_key);
  });

  it("the test counts against the app like any send: a recipient outside the allow list is refused with the app's own reason", async () => {
    const { app } = await appWithKey({ name: "Billing", grants: ["dom_a"], patch: { recipient_allow: ["@example.net"] } });
    const r = await dash("POST", `/api/apps/${app.id}/test`, { to: "me@example.org" });
    expect(r.status).toBe(403); expect(r.body.name).toBe("recipient_not_allowed");
    expect(calls).toHaveLength(0);
    expect((await view(app.id)).test.lock_until).toBeNull();
  });
});
