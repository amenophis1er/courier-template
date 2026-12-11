import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, onCf, onOther } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { mime, mail } from "./inbound-fake";
import { handleInbound, adoptUnownedInbound } from "../src/inbound";
import { api } from "../src/api";
import { Hono } from "hono";
import { errorResponse } from "../src/http";

// an app lists the inbound mail routed to it, webhook or not, and a poller sees each message once.
const pub = new Hono<any>();
pub.use("*", async (c: any, next: any) => { c.set("requestId", "req"); await next(); });
pub.onError((e: any, c: any) => errorResponse(c, e));
pub.route("/api", api);

let hookKey: string; let pollId: string; let pollKey: string;
const get = async (path: string, k: string) => { const r = await pub.request(`https://courier.example.com${path}`, { headers: { Authorization: `Bearer ${k}` } }, E); return { status: r.status, body: (await r.json()) as any }; };
let n = 0;
async function receive(to: string, subject = `m${++n}`) {
  const r = await handleInbound(E, mail(mime({ to, subject, messageId: `<${subject}.${n}@sender.example>`, text: "hi" }), { to }));
  return { ...r, id: r.id as string };
}
/** Polls with after= until nothing is new, as a client would: returns every id seen, in order, and the cursor to keep. */
async function pollAll(key: string, cursor: string, limit = 2) {
  const seen: string[] = [];
  for (let i = 0; i < 50; i++) {
    const r = await get(`/api/inbound?after=${cursor}&limit=${limit}`, key);
    expect(r.status).toBe(200);
    seen.push(...r.body.data.map((m: any) => m.id));
    cursor = r.body.next_after;
    if (!r.body.has_more) break;
  }
  return { seen, cursor };
}

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake();
  onCf(new FakeCloudflare().handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE domains SET receiving_state = 'enabled' WHERE id = 'dom_a'").run();
  const hook = await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  hookKey = hook.body.key;
  await dash("PATCH", `/api/apps/${hook.body.app.id}`, { webhook_url: "https://hooks.example.net/in" });
  const poll = await dash("POST", "/api/apps", { name: "poller", grants: ["dom_a"] });
  pollId = poll.body.app.id; pollKey = poll.body.key;
  const rules = await dash("PUT", "/api/domains/dom_a/rules", { rules: [
    { name: "to-shop", match: "exact", local_part: "sales", action: "webhook", target: "shop" },
    { name: "to-poller", match: "exact", local_part: "jobs", action: "webhook", target: "poller" },
  ] });
  expect(rules.status).toBe(200);
  onOther(async () => new Response("ok", { status: 200 }));
});

describe("routing to an app without a webhook", () => {
  it("the rule is accepted; the message is stored as the app's, with no delivery, and the app reads it", async () => {
    const r = await dash("GET", "/api/domains/dom_a/rules");
    expect(r.body.apps.map((a: any) => [a.name, a.webhook])).toEqual([["poller", false], ["shop", true]]);
    const m = await receive("jobs@a.example.com");
    expect(m.outcome).toBe("stored");
    const row = await E.DB.prepare("SELECT app_id, app_seq, outcome, reason FROM inbound WHERE id = ?1").bind(m.id).first<any>();
    expect(row).toMatchObject({ app_id: pollId, app_seq: 1, outcome: "stored" });
    expect(row.reason).toMatch(/collect over the API/);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM deliveries").first<number>("n")).toBe(0);
    expect((await get(`/api/inbound/${m.id}`, pollKey)).body).toMatchObject({ id: m.id, text: expect.stringContaining("hi") });
    const raw = await pub.request(`https://courier.example.com/api/inbound/${m.id}/raw`, { headers: { Authorization: `Bearer ${pollKey}` } }, E);
    expect(raw.status).toBe(200); expect(await raw.text()).toMatch(/Subject: m\d+/);
    expect((await get(`/api/inbound/${m.id}`, hookKey)).status).toBe(404);
  });
  it("an app whose webhook was turned off after the rule still gets its mail, listed", async () => {
    const shop = (await dash("GET", "/api/apps")).body.apps.find((a: any) => a.name === "shop");
    await E.DB.prepare("UPDATE apps SET webhook_state = 'off' WHERE id = ?1").bind(shop.id).run();
    const m = await receive("sales@a.example.com");
    expect(m.outcome).toBe("stored");
    expect((await get("/api/inbound", hookKey)).body.data.map((x: any) => x.id)).toEqual([m.id]);
  });
  it("a rule's unknown app is still refused", async () => {
    const r = await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "x", match: "exact", local_part: "x", action: "webhook", target: "nosuch" }] });
    expect(r.status).toBe(422); expect(r.body.name).toBe("app_no_webhook");
  });
});

describe("GET /api/inbound", () => {
  it("lists only this app's messages, newest first, as summaries, with webhook apps included", async () => {
    const a = await receive("jobs@a.example.com", "first");
    const s = await receive("sales@a.example.com", "shop one");
    const b = await receive("jobs@a.example.com", "second");
    expect(s.outcome).toBe("webhook_queued");
    const mine = await get("/api/inbound", pollKey);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ object: "list", has_more: false, next_before: null });
    expect(mine.body.data.map((x: any) => x.id)).toEqual([b.id, a.id]);
    expect(mine.body.data[0]).toMatchObject({ object: "inbound", subject: "second", envelope: { from: "ann@sender.example", to: "jobs@a.example.com" }, domain: "a.example.com", state: "stored", attachments: 0, cursor: "ic_3" });
    expect(mine.body.data[0].text).toBeUndefined(); // summaries: read one with GET /api/inbound/{id}
    expect((await get("/api/inbound", hookKey)).body.data.map((x: any) => x.id)).toEqual([s.id]);
  });
  it("pages backwards with before, ending on has_more false", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await receive("jobs@a.example.com")).id);
    const p1 = await get("/api/inbound?limit=2", pollKey);
    expect(p1.body.data.map((x: any) => x.id)).toEqual([ids[4], ids[3]]);
    expect(p1.body.has_more).toBe(true);
    const p2 = await get(`/api/inbound?limit=2&before=${p1.body.next_before}`, pollKey);
    expect(p2.body.data.map((x: any) => x.id)).toEqual([ids[2], ids[1]]);
    const p3 = await get(`/api/inbound?limit=2&before=${p2.body.next_before}`, pollKey);
    expect(p3.body).toMatchObject({ has_more: false, next_before: null });
    expect(p3.body.data.map((x: any) => x.id)).toEqual([ids[0]]);
    // An inbound id works as a cursor too.
    expect((await get(`/api/inbound?before=${ids[2]}`, pollKey)).body.data.map((x: any) => x.id)).toEqual([ids[1], ids[0]]);
  });
  it("a poller with after sees every message exactly once, across pages and new arrivals; nothing new hands the cursor back", async () => {
    const first: string[] = [];
    for (let i = 0; i < 5; i++) first.push((await receive("jobs@a.example.com")).id);
    let p = await pollAll(pollKey, "ic_0");
    expect(p.seen).toEqual(first); // oldest first
    const empty = await get(`/api/inbound?after=${p.cursor}`, pollKey);
    expect(empty.body).toMatchObject({ data: [], has_more: false, next_after: p.cursor });
    await receive("sales@a.example.com"); // another app's: never shows
    const later = [(await receive("jobs@a.example.com")).id, (await receive("jobs@a.example.com")).id];
    p = await pollAll(pollKey, p.cursor);
    expect(p.seen).toEqual(later);
  });
  it("orders by when a message became the app's, not when it was received: a late finisher is not skipped", async () => {
    const b = await receive("jobs@a.example.com");
    const p = await pollAll(pollKey, "ic_0");
    expect(p.seen).toEqual([b.id]);
    // A message received before b but stored after the poll (a slow parse, a retried handler).
    const a = await receive("jobs@a.example.com");
    await E.DB.prepare("UPDATE inbound SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1").bind(a.id).run();
    expect((await pollAll(pollKey, p.cursor)).seen).toEqual([a.id]);
  });
  it("expired messages are not listed (nor readable), and an expired message's id still works as a cursor", async () => {
    const old = await receive("jobs@a.example.com");
    const live = await receive("jobs@a.example.com");
    await E.DB.prepare("UPDATE inbound SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1").bind(old.id).run();
    expect((await get("/api/inbound", pollKey)).body.data.map((x: any) => x.id)).toEqual([live.id]);
    expect((await get(`/api/inbound/${old.id}`, pollKey)).status).toBe(404);
    expect((await get(`/api/inbound?after=${old.id}`, pollKey)).body.data.map((x: any) => x.id)).toEqual([live.id]);
  });
  it("refuses bad parameters: both cursors, a foreign or unknown id, garbage, a bad limit", async () => {
    const s = await receive("sales@a.example.com");
    const bad = async (q: string) => { const r = await get(`/api/inbound?${q}`, pollKey); expect(r.status, q).toBe(400); return r.body.message as string; };
    expect(await bad("before=ic_1&after=ic_1")).toMatch(/not both/);
    expect(await bad(`after=${s.id}`)).toMatch(/no inbound message of this app/);
    expect(await bad("after=in_00000000000000000000000000")).toMatch(/no inbound message of this app/);
    expect(await bad("after=yesterday")).toMatch(/cursor/);
    expect(await bad("after=ic_-1")).toMatch(/cursor/);
    expect(await bad("limit=0")).toMatch(/limit/);
    expect(await bad("limit=101")).toMatch(/limit/);
    expect(await bad("limit=2.5")).toMatch(/limit/);
    expect((await get("/api/inbound?limit=100", pollKey)).status).toBe(200);
  });
});

describe("order and ownership hold under retention, stalled handlers and upgrades", () => {
  it("after retention deletes the newest messages, new mail still numbers above a poller's cursor", async () => {
    for (let i = 0; i < 3; i++) await receive("jobs@a.example.com");
    const p = await pollAll(pollKey, "ic_0");
    expect(p.cursor).toBe("ic_3");
    await E.DB.prepare("DELETE FROM inbound").run(); // what the retention sweep does once they expire
    const fresh = await receive("jobs@a.example.com");
    expect(await E.DB.prepare("SELECT app_seq FROM inbound WHERE id = ?1").bind(fresh.id).first<number>("app_seq")).toBe(4);
    expect((await pollAll(pollKey, p.cursor)).seen).toEqual([fresh.id]);
  });
  it("a stalled run that finishes after another app took the message changes nothing: no new owner, no delivery", async () => {
    const m = await receive("jobs@a.example.com"); // the winning run: the poller's, seq 1
    // The stale run resumes the row (as if it had never been finished) while the rule now points at shop.
    await E.DB.prepare("UPDATE inbound SET stage = 'received', outcome = NULL, updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1").bind(m.id).run();
    await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "to-shop", match: "exact", local_part: "jobs", action: "webhook", target: "shop" }] });
    const again = await handleInbound(E, mail(mime({ to: "jobs@a.example.com", subject: `m${n}`, messageId: `<m${n}.${n}@sender.example>`, text: "hi" }), { to: "jobs@a.example.com" }));
    expect(again.outcome).toBe("lost_race");
    expect(await E.DB.prepare("SELECT app_id, app_seq FROM inbound WHERE id = ?1").bind(m.id).first()).toEqual({ app_id: pollId, app_seq: 1 });
    expect(await E.DB.prepare("SELECT count(*) AS n FROM deliveries").first<number>("n")).toBe(0);
    expect((await get("/api/inbound", hookKey)).body.data).toEqual([]);
  });
  it("mail an older Worker finished during the upgrade is adopted by reconciliation, with a fresh number", async () => {
    const hooked = await receive("sales@a.example.com");
    const stored = await receive("jobs@a.example.com");
    // As a pre-0008 Worker leaves them: no owner, and the old wording for a rule whose app has no webhook.
    await E.DB.prepare("UPDATE inbound SET app_id = NULL, app_seq = NULL").run();
    await E.DB.prepare("UPDATE inbound SET reason = 'the rule''s app has no active webhook; the message was stored' WHERE id = ?1").bind(stored.id).run();
    const p = await pollAll(pollKey, "ic_0");
    expect(p.seen).toEqual([]);
    // Unadoptable rows ahead of it (dropped mail, store-only) do not starve the one that can be adopted.
    for (let i = 0; i < 101; i++) await E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, size_bytes, outcome, created_at, updated_at) VALUES (?1, 'dom_a', 'done', 'x@example.org', 'drop@a.example.com', 1, 'dropped', ?2, ?2)").bind(`in_DROP${String(i).padStart(22, "0")}`, new Date(Date.now() - 60_000).toISOString()).run();
    expect(await adoptUnownedInbound(E)).toBe(1);
    expect(await adoptUnownedInbound(E)).toBe(0);
    expect((await get("/api/inbound", hookKey)).body.data.map((x: any) => x.id)).toEqual([hooked.id]);
    // The stored one has no delivery to prove whose it was (the rule may point elsewhere now): it stays the owner's.
    await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "to-shop", match: "exact", local_part: "jobs", action: "webhook", target: "shop" }] });
    expect(await adoptUnownedInbound(E)).toBe(0);
    expect((await get("/api/inbound", hookKey)).body.data.map((x: any) => x.id)).toEqual([hooked.id]);
    // Older than a day, or still being received: left alone.
    const late = await receive("sales@a.example.com");
    await E.DB.prepare("UPDATE inbound SET app_id = NULL, app_seq = NULL, created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1").bind(late.id).run();
    expect(await adoptUnownedInbound(E)).toBe(0);
  });
});

describe("migration 0008", () => {
  it("backfills the app from the webhook delivery, numbering in receive order", async () => {
    const mig = ((E as any).TEST_MIGRATIONS as { name: string; queries: string[] }[]).find((m) => m.name.startsWith("0008"))!;
    const shopId = (await dash("GET", "/api/apps")).body.apps.find((a: any) => a.name === "shop").id;
    const s1 = await receive("sales@a.example.com"); const s2 = await receive("sales@a.example.com");
    const st = await receive("jobs@a.example.com"); // no delivery: stays unowned in a pre-0008 install
    await E.DB.prepare("UPDATE inbound SET app_id = NULL, app_seq = NULL").run();
    await E.DB.prepare("UPDATE inbound SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = ?1").bind(s1.id).run();
    await E.DB.prepare("UPDATE inbound SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(s2.id).run();
    for (const q of mig.queries.filter((q) => /^\s*(UPDATE|INSERT)/i.test(q))) await E.DB.prepare(q).run();
    const rows = (await E.DB.prepare("SELECT id, app_id, app_seq FROM inbound ORDER BY app_seq").all<any>()).results;
    expect(rows).toEqual([{ id: st.id, app_id: null, app_seq: null }, { id: s2.id, app_id: shopId, app_seq: 1 }, { id: s1.id, app_id: shopId, app_seq: 2 }]);
    // And new messages carry on after the backfilled numbers.
    const s3 = await receive("sales@a.example.com");
    expect(await E.DB.prepare("SELECT app_seq FROM inbound WHERE id = ?1").bind(s3.id).first<number>("app_seq")).toBe(3);
  });
});
