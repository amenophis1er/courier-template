import { describe, it, expect, beforeEach } from "vitest";
import { E, IP, MESSAGE_ID, call, connect, appWithKey, msg, resetFake, cfPlan, onOther } from "./send";
import { dash, resetDb, seedDomain } from "./dash";
import { handleEvent, deadLetterStatement, parseEvent } from "../src/events";
import { RUNNERS } from "../src/jobs/scheduled";
import { onEvent, onJob, queue, MAX_RETRIES } from "../src/jobs/queue";
import { replayDelivery, deliverWebhook, outboxRun, enqueueDeliveries, deliveryInsert, listDeliveries } from "../src/webhooks";
import { reconcile } from "../src/jobs/reconcile";
import { lastEvent } from "../src/log";
import { eventTypeFor, evidenceFromEvent } from "../src/send/apply";

const now = () => new Date().toISOString();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
function event(over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) {
  return {
    type: "cf.email.sending.message.delivered",
    source: { type: "email.sending", zoneId: "zone1", domain: "a.example.com" },
    payload: { eventId: "0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f", messageId: MESSAGE_ID, sender: "orders@a.example.com", recipient: "ann@example.org", subject: "Order 1", terminal: true,
      delivery: { status: "delivered", provider: "gmail", deliveryTimeMs: 1234, smtpStatusCode: "250", smtpResponse: "250 2.0.0 OK" }, ...payload },
    metadata: { accountId: "acct", eventSubscriptionId: "sub1", eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
    ...over,
  };
}
const bounced = (recipient = "ann@example.org", eventId = "evt-bounce-1") => event({ type: "cf.email.sending.message.bounced" }, { eventId, recipient, terminal: true, delivery: { status: "bounced", provider: "external_smtp", smtpResponse: "550 5.1.1 User unknown" }, bounce: { type: "hard", classification: "permanent_failure", reason: "550 5.1.1 User unknown" } });
const deferred = (recipient = "ann@example.org", eventId = "evt-defer-1", at = new Date().toISOString()) => ({ ...event({ type: "cf.email.sending.message.deferred" }, { eventId, recipient, terminal: false, delivery: { status: "deferred", smtpResponse: "451 4.2.0 Temporary mailbox error" }, bounce: { type: "soft", classification: "temporary_failure", reason: "451 4.2.0 Temporary mailbox error" } }), metadata: { eventTimestamp: at } });
function fakeMessage<T>(body: T) {
  const m = { body, id: "m1", timestamp: new Date(), attempts: 1, acked: false, retried: false, ack() { this.acked = true; }, retry() { this.retried = true; } };
  return m as unknown as Message<T> & { acked: boolean; retried: boolean };
}
let key: string; let appId: string;
async function sent(over: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const r = await call(key, msg(over), headers);
  if (r.status !== 202 && r.status !== 200) throw new Error(`send ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const recipient = (id: string, addr = "ann@example.org") => E.DB.prepare("SELECT * FROM recipients WHERE attempt_id = ?1 AND address_norm = ?2").bind(id, addr).first<any>();
const deliveries = () => E.DB.prepare("SELECT * FROM deliveries ORDER BY created_at, id").all<any>().then((r) => r.results);
const seen = async () => (await E.DB.prepare("SELECT events_last_seen_at AS s FROM domains WHERE id = 'dom_a'").first<any>()).s as string;
const throwingDb = { prepare() { throw new Error("D1 down"); }, batch() { throw new Error("D1 down"); } };

beforeEach(async () => {
  await resetDb(); await E.KV.delete("token:v1"); resetFake(); await connect(); await seedDomain("dom_a", "a.example.com");
  const a = await appWithKey(); key = a.key; appId = a.app.id;
});

describe("events.ts survivors", () => {
  it("E3b: events_last_seen_at is coalesced to one write per minute; an old stamp is bumped", async () => {
    await sent();
    await handleEvent(E, deferred("ann@example.org", "e-1"));
    const first = await seen();
    await new Promise((r) => setTimeout(r, 5));
    await handleEvent(E, event({}, { eventId: "e-2" }));
    expect(await seen()).toBe(first);
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?1 WHERE id = 'dom_a'").bind(ago(120_000)).run();
    await handleEvent(E, event({ type: "cf.email.sending.message.complained" }, { eventId: "e-3", delivery: { status: "complained" }, complaint: { type: "abuse" } }));
    expect(Date.now() - Date.parse(await seen())).toBeLessThan(5000);
  });

  it("E9: the event's recipient is matched case-insensitively", async () => {
    const id = await sent();
    const r = await handleEvent(E, event({}, { recipient: "Ann@EXAMPLE.org" }));
    expect(r).toMatchObject({ attached: true, applied: true });
    expect((await recipient(id)).status).toBe("delivered");
  });

  it("E11: dead-letter bodies are capped at 64 KiB", async () => {
    await deadLetterStatement(E, "courier-events", { junk: "x".repeat(100_000) }, "malformed: test").run();
    const dl = await E.DB.prepare("SELECT length(body_json) AS n FROM dead_letters").first<any>();
    expect(dl.n).toBeLessThanOrEqual(65536);
  });

  it("E13/S2: webhook payloads list only the To recipients; cc and bcc addresses never appear in another recipient's payload", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    const id = await sent({ to: ["ann@example.org"], cc: ["bob@example.org"], bcc: ["cat@example.org"] });
    const batchC = await deliveries();
    expect(batchC).toHaveLength(3);
    for (const d of batchC) expect(JSON.parse(d.payload_json).data.email.to).toEqual(["ann@example.org"]);
    await handleEvent(E, event({}, { eventId: "e-cat", recipient: "cat@example.org" }));
    const later = (await deliveries()).find((d) => d.event_type === "email.delivered")!;
    const p = JSON.parse(later.payload_json);
    expect(p.data.email.to).toEqual(["ann@example.org"]);
    expect(p.data.recipient.address).toBe("cat@example.org");
    expect(id).toBeTruthy();
  });

  it("E14: the payload's email.from carries the display name", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    await sent();
    const [d] = await deliveries();
    expect(JSON.parse(d.payload_json).data.email.from).toBe("Shop <orders@a.example.com>");
  });
});

describe("webhooks.ts survivors", () => {
  let hits: { url: string; headers: Headers; body: string; init: RequestInit | undefined }[];
  let answer: () => Response | Promise<Response>;
  beforeEach(async () => {
    hits = []; answer = () => new Response("ok", { status: 200 });
    onOther(async (input, init) => { hits.push({ url: String(input), headers: new Headers(init?.headers as HeadersInit), body: String(init?.body), init }); return answer(); });
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
  });

  it("W2/W3: deliveryInsert writes nothing for an app whose webhook is off or that is archived, even with a URL", async () => {
    const id = await sent();
    const insert = () => deliveryInsert(E, { app_id: appId, subject_id: id, recipient_id: "rc_x", status: "deferred", now: now(), payload: { x: 1 } }).stmt.run();
    await E.DB.prepare("UPDATE apps SET webhook_state = 'off' WHERE id = ?1").bind(appId).run();
    expect((await insert()).meta.changes).toBe(0);
    await E.DB.prepare("UPDATE apps SET webhook_state = 'active', archived_at = ?2 WHERE id = ?1").bind(appId, now()).run();
    expect((await insert()).meta.changes).toBe(0);
    await E.DB.prepare("UPDATE apps SET archived_at = NULL WHERE id = ?1").bind(appId).run();
    expect((await insert()).meta.changes).toBe(1);
  });

  it("W5: a state applied twice (two deferrals) yields one delivery per event id and does not throw", async () => {
    await sent();
    await handleEvent(E, deferred("ann@example.org", "df-1", new Date(Date.now() + 1000).toISOString()));
    await expect(handleEvent(E, deferred("ann@example.org", "df-2", new Date(Date.now() + 2000).toISOString()))).resolves.toMatchObject({ applied: true });
    const d = (await deliveries()).filter((x) => x.event_type === "email.delivery_delayed");
    expect(d).toHaveLength(1);
  });

  it("W6/W9/W8: the outbox enqueues due pending and retrying rows (state → queued) and skips leased rows", async () => {
    await sent({ to: ["ann@example.org", "bob@example.org"] });
    const [a, b] = await deliveries();
    await E.DB.prepare("UPDATE deliveries SET state = 'pending', next_at = NULL, lease_until = NULL WHERE id = ?1").bind(a.id).run();
    await E.DB.prepare("UPDATE deliveries SET state = 'retrying', attempts = 1, next_at = ?2, lease_until = NULL WHERE id = ?1").bind(b.id, ago(1000)).run();
    expect(await outboxRun(E)).toBe(2);
    const rows = await deliveries();
    expect(rows.map((r) => r.state)).toEqual(["queued", "queued"]);
    // Leased (a consumer holds it): not re-enqueued. Expired lease: picked up.
    await E.DB.prepare("UPDATE deliveries SET state = 'pending', lease_until = ?2 WHERE id = ?1").bind(a.id, new Date(Date.now() + 60_000).toISOString()).run();
    expect(await outboxRun(E)).toBe(0);
    await E.DB.prepare("UPDATE deliveries SET lease_until = ?2 WHERE id = ?1").bind(a.id, ago(1000)).run();
    expect(await outboxRun(E)).toBe(1);
  });

  it("W7/W27: when JOBS.send fails the row goes back to pending/retrying with a next_at; next_retry_at shows only for retrying", async () => {
    await sent({ to: ["ann@example.org", "bob@example.org"] });
    const [a, b] = await deliveries();
    await E.DB.prepare("UPDATE deliveries SET state = 'pending', next_at = NULL WHERE id = ?1").bind(a.id).run();
    await E.DB.prepare("UPDATE deliveries SET state = 'retrying', attempts = 1, next_at = NULL WHERE id = ?1").bind(b.id).run();
    const broken = { ...E, JOBS: { send: async () => { throw new Error("queue down"); } } } as unknown as typeof E;
    await enqueueDeliveries(broken, [a.id, b.id]);
    const ra = await E.DB.prepare("SELECT state, next_at FROM deliveries WHERE id = ?1").bind(a.id).first<any>();
    const rb = await E.DB.prepare("SELECT state, next_at FROM deliveries WHERE id = ?1").bind(b.id).first<any>();
    expect(ra.state).toBe("pending"); expect(ra.next_at).toBeTruthy();
    expect(rb.state).toBe("retrying"); expect(rb.next_at).toBeTruthy();
    const view = (await listDeliveries(E, appId, {})).deliveries;
    expect(view.find((v) => v.id === a.id)!.next_retry_at).toBeNull();
    expect(view.find((v) => v.id === b.id)!.next_retry_at).toBe(rb.next_at);
  });

  it("W10/W11: the signature is HMAC-SHA256 over `<t>.<body>` and the POST never follows redirects", async () => {
    const rot = await dash("POST", `/api/apps/${appId}/webhook/rotate`);
    const secret = rot.body.secret as string;
    await sent();
    const [d] = await deliveries();
    await deliverWebhook(E, d.id);
    const [h] = hits;
    expect(h.init?.redirect).toBe("manual");
    const parts = h.headers.get("Courier-Signature")!.split(",");
    const t = parts[0].slice(2);
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${t}.${h.body}`))), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(parts.slice(1)).toContain(`v1=${mac}`);
  });

  it("W12: any 2xx is a success", async () => {
    await sent();
    const [d] = await deliveries();
    answer = () => new Response(null, { status: 204 });
    expect((await deliverWebhook(E, d.id)).outcome).toBe("delivered");
  });

  it("W15/W16: a delivery past its deadline dies without a POST; a backoff that would cross the deadline dies instead of retrying", async () => {
    await sent({ to: ["ann@example.org", "bob@example.org"] });
    const [a, b] = await deliveries();
    await E.DB.prepare("UPDATE deliveries SET deadline_at = ?2 WHERE id = ?1").bind(a.id, ago(1000)).run();
    expect(await deliverWebhook(E, a.id)).toMatchObject({ outcome: "dead", error: "deadline passed" });
    expect(hits).toHaveLength(0);
    await E.DB.prepare("UPDATE deliveries SET deadline_at = ?2 WHERE id = ?1").bind(b.id, new Date(Date.now() + 30_000).toISOString()).run();
    answer = () => new Response("nope", { status: 503 });
    expect((await deliverWebhook(E, b.id)).outcome).toBe("dead");
    expect((await E.DB.prepare("SELECT state FROM deliveries WHERE id = ?1").bind(b.id).first<any>()).state).toBe("dead");
  });

  it("W17: webhook_state stays failing while another recent delivery of the app is retrying", async () => {
    await sent({ to: ["ann@example.org", "bob@example.org"] });
    const [a, b] = await deliveries();
    answer = () => new Response("nope", { status: 503 });
    await deliverWebhook(E, a.id);
    answer = () => new Response("ok");
    await deliverWebhook(E, b.id);
    const st = () => E.DB.prepare("SELECT webhook_state FROM apps WHERE id = ?1").bind(appId).first<any>().then((r) => r.webhook_state);
    expect(await st()).toBe("failing");
    await E.DB.prepare("UPDATE deliveries SET lease_until = NULL, next_at = NULL WHERE id = ?1").bind(a.id).run();
    await deliverWebhook(E, a.id);
    expect(await st()).toBe("active");
  });

  it("W21/W22/W23: replay snapshots the app's current URL; refuses when the webhook is off; a 409 leaves no audit row", async () => {
    await sent();
    const [d] = await deliveries();
    await deliverWebhook(E, d.id);
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/v2" });
    const rp = await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`);
    expect(rp.status).toBe(201);
    expect(rp.body.delivery.endpoint).toBe("https://hooks.example.net/v2");
    expect((await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`)).status).toBe(409);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'delivery.replay'").first<any>()).n).toBe(1);
    await E.DB.prepare("UPDATE apps SET webhook_state = 'off' WHERE id = ?1").bind(appId).run();
    await E.DB.prepare("UPDATE deliveries SET state = 'delivered' WHERE replay_of = ?1").bind(d.id).run();
    const off = await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`);
    expect(off.status).toBe(409);
    expect(off.body.name).toBe("no_webhook");
  });

  it("S4/S5: Batch C enqueues its deliveries (queued, not pending) and stamps them with the response time", async () => {
    const id = await sent();
    const [d] = await deliveries();
    expect(d.state).toBe("queued");
    const a = await E.DB.prepare("SELECT created_at, finished_at FROM attempts WHERE id = ?1").bind(id).first<any>();
    const p = JSON.parse(d.payload_json);
    expect(p.created_at).toBe(a.finished_at);
    expect(p.data.recipient.at).toBe(a.finished_at);
    expect(p.data.email.created_at).toBe(a.created_at);
  });

  it("S3: suppressed recipients (not charged) get no delivery", async () => {
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, synced_at, created_at) VALUES ('bob@example.org', 'account', 'hard bounce', 'test', ?1, ?1)").bind(now()).run();
    await sent({ to: ["ann@example.org", "bob@example.org"] });
    const d = await deliveries();
    expect(d).toHaveLength(1);
    expect(JSON.parse(d[0].payload_json).data.recipient.address).toBe("ann@example.org");
  });

  it("A5/A6: event types for deferred and bounced deliveries", async () => {
    expect(eventTypeFor("deferred")).toBe("email.delivery_delayed");
    expect(eventTypeFor("bounced_soft")).toBe("email.bounced");
    expect(eventTypeFor("bounced_hard")).toBe("email.bounced");
    await sent();
    await handleEvent(E, deferred("ann@example.org", "df", new Date(Date.now() + 1000).toISOString()));
    await handleEvent(E, bounced());
    expect((await deliveries()).map((d) => d.event_type).sort()).toEqual(["email.bounced", "email.delivery_delayed", "email.sent"]);
  });
});

describe("reconcile.ts survivors", () => {
  it("R7: terminal recipients are never checked, even with a stale next_check_at", async () => {
    const id = await sent();
    await E.DB.prepare("UPDATE recipients SET terminal = 1, status = 'delivered', rank = 5, next_check_at = ?2 WHERE attempt_id = ?1").bind(id, ago(1000)).run();
    onOther(async () => { throw new Error("GraphQL must not be called"); });
    const r = await reconcile(E);
    expect(r).toMatchObject({ checked: 0, graphql_error: null });
  });

  it("R10: inbound rows stuck in `received` for 10 min become unknown; fresh ones are left alone", async () => {
    const ins = (id: string, at: string) => E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, size_bytes, created_at, updated_at) VALUES (?1, 'dom_a', 'received', 'x@y.example', 'in@a.example.com', 10, ?2, ?2)").bind(id, at).run();
    await ins("in_old", ago(11 * 60_000));
    await ins("in_new", ago(60_000));
    await reconcile(E);
    expect((await E.DB.prepare("SELECT outcome, reason FROM inbound WHERE id = 'in_old'").first<any>())).toMatchObject({ outcome: "unknown", reason: "processing did not finish" });
    expect((await E.DB.prepare("SELECT outcome FROM inbound WHERE id = 'in_new'").first<any>()).outcome).toBeNull();
  });

  it("R12: evidence found by reconciliation produces a webhook delivery", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    const id = await sent();
    onOther(async () => Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [{ datetime: "2026-12-06T03:00:00Z", status: "delivered", to: "ann@example.org", errorCause: null, errorDetail: null, isLastEvent: 1 }] }] } } }));
    await E.DB.prepare("UPDATE recipients SET next_check_at = ?2 WHERE attempt_id = ?1").bind(id, ago(1000)).run();
    expect((await reconcile(E)).applied).toBe(1);
    const d = await E.DB.prepare("SELECT event_type, payload_json FROM deliveries WHERE event_type = 'email.delivered'").first<any>();
    expect(d).toBeTruthy();
    expect(JSON.parse(d.payload_json).data.recipient).toMatchObject({ address: "ann@example.org", status: "delivered", at: "2026-12-06T03:00:00.000Z" });
  });
});

describe("queue.ts survivors", () => {
  it("Q1/Q5: storage errors retry (never ack) for both consumers", async () => {
    const broken = { ...E, DB: throwingDb } as unknown as typeof E;
    const m = fakeMessage(event() as never);
    await onEvent(m, broken);
    expect(m).toMatchObject({ acked: false, retried: true });
    const j = fakeMessage({ kind: "webhook.deliver", delivery_id: "dl_x" } as never);
    await onJob(j, broken);
    expect(j).toMatchObject({ acked: false, retried: true });
  });

  it("Q5: queues renamed by the deploy form dispatch by kind, and dead letters keep the real queue's name", async () => {
    const bad = fakeMessage({} as never);
    await queue({ queue: "courier-acme-jobs", messages: [bad], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, E);
    expect(bad.acked).toBe(true);
    const dl = await E.DB.prepare("SELECT queue FROM dead_letters ORDER BY rowid DESC").first<any>();
    expect(dl.queue).toBe("courier-acme-jobs");
  });

  it("a failing message is retried, and on its last delivery recorded as a dead letter and acked; no DLQ in the config", async () => {
    const cfg = JSON.parse((E as any).TEST_CONSUMER_CONFIG);
    expect(cfg).toEqual({ max_retries: [MAX_RETRIES, MAX_RETRIES], dead_letter_queue: false });
    // A webhook delivery that throws (its row is missing a column the code reads: force a storage error).
    const failing = () => { const m = fakeMessage({ kind: "domain.probe", domain_id: "dom_missing", app_id: appId }); return m; };
    const realPrepare = E.DB.prepare.bind(E.DB);
    let broken = true;
    (E.DB as any).prepare = (sql: string) => { if (broken && /FROM domains/.test(sql)) throw new Error("D1 is down"); return realPrepare(sql); };
    try {
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        const m = failing(); (m as any).attempts = attempt;
        await queue({ queue: "courier-acme-jobs", messages: [m], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, E);
        expect([m.retried, m.acked]).toEqual([true, false]);
      }
      expect(await E.DB.prepare("SELECT count(*) AS n FROM dead_letters").first<number>("n")).toBe(0);
      const last = failing(); (last as any).attempts = MAX_RETRIES + 1;
      await queue({ queue: "courier-acme-jobs", messages: [last], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, E);
      expect([last.retried, last.acked]).toEqual([false, true]);
      const dl = await E.DB.prepare("SELECT queue, app_id, error, body_json FROM dead_letters").first<any>();
      expect(dl).toMatchObject({ queue: "courier-acme-jobs", app_id: appId, error: `failed after ${MAX_RETRIES + 1} attempts: D1 is down` });
      expect(JSON.parse(dl.body_json)).toEqual({ kind: "domain.probe", domain_id: "dom_missing", app_id: appId });
      // When the dead letter cannot be written either, the message is retried rather than acked and lost silently.
      (E.DB as any).prepare = (sql: string) => { if (/FROM domains|INSERT INTO dead_letters/.test(sql)) throw new Error("D1 is down"); return realPrepare(sql); };
      const worst = failing(); (worst as any).attempts = MAX_RETRIES + 1;
      await queue({ queue: "courier-acme-jobs", messages: [worst], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, E);
      expect([worst.retried, worst.acked]).toEqual([true, false]);
    } finally { broken = false; (E.DB as any).prepare = realPrepare; }
  });

  it("a null job whose dead letter cannot be written is retried, and the rest of the batch still runs", async () => {
    const realPrepare = E.DB.prepare.bind(E.DB);
    (E.DB as any).prepare = (sql: string) => { if (/INSERT INTO dead_letters/.test(sql)) throw new Error("D1 is down"); return realPrepare(sql); };
    const bad = fakeMessage(null);
    const good = fakeMessage({ kind: "nonsense" });
    try { await queue({ queue: "courier-jobs", messages: [bad, good], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, E); }
    finally { (E.DB as any).prepare = realPrepare; }
    expect([bad.retried, bad.acked]).toEqual([true, false]);
    expect(good.retried || good.acked).toBe(true);
  });

  it("Q4: DLQ batches are recorded under the source queue's name, with the app id, and acked", async () => {
    const m = fakeMessage({ kind: "webhook.deliver", delivery_id: "dl_x", app_id: appId });
    (m as any).attempts = 3;
    await queue({ queue: "courier-jobs-dlq", messages: [m], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, E);
    expect(m.acked).toBe(true);
    const dl = await E.DB.prepare("SELECT * FROM dead_letters").first<any>();
    expect(dl).toMatchObject({ queue: "courier-jobs", app_id: appId, error: "attempts=3" });
  });
});

describe("log.ts / routes.ts survivors", () => {
  it("L4: an unknown recipient maps to last_event unknown", async () => {
    expect(lastEvent([{ status: "unknown", rank: 2, last_event_at: null } as any])).toBe("unknown");
  });

  it("L8/T6/L22: domain and app filters apply to every row kind", async () => {
    await seedDomain("dom_b", "b.example.com");
    await dash("POST", `/api/apps/${appId}/grants`, { domain_id: "dom_b" });
    await sent();
    await sent({ from: "Shop <orders@b.example.com>" });
    await call(key, msg({ to: [] }));
    expect((await dash("GET", "/api/log?direction=out&domain=dom_a")).body.rows.map((x: any) => x.sender)).toEqual(["orders@a.example.com"]);
    expect((await dash("GET", "/api/log?direction=out&domain=dom_b")).body.rows.map((x: any) => x.sender)).toEqual(["orders@b.example.com"]);
    expect((await dash("GET", "/api/log?direction=out&domain=dom_x")).body.rows).toHaveLength(0);
    expect((await dash("GET", "/api/log?direction=rejected&app=app_nope")).body.rows).toHaveLength(0);
    expect((await dash("GET", `/api/log?direction=rejected&app=${appId}`)).body.rows).toHaveLength(1);
  });

  it("L13/L14/L15b/T7: inbound rows list with their envelope, outcome filter and message-id search", async () => {
    const ins = (id: string, outcome: string | null, mid: string) => E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, outcome, rfc_message_id, envelope_from, envelope_to, subject, size_bytes, created_at, updated_at) VALUES (?1, 'dom_a', 'done', ?2, ?3, 'x@y.example', 'in@a.example.com', 'Hello', 10, ?4, ?4)").bind(id, outcome, mid, now()).run();
    await ins("in_1", "forwarded", "<in1@y.example>");
    await ins("in_2", "dropped", "<in2@y.example>");
    await sent();
    const r = await dash("GET", "/api/log?direction=in");
    expect(r.body.rows).toHaveLength(2);
    expect(r.body.rows.find((x: any) => x.id === "in_1")).toMatchObject({ kind: "inbound", direction: "in", recipient: "in@a.example.com", sender: "x@y.example", subject: "Hello", state: ["inbound", "forwarded"], recipients: 1 });
    expect((await dash("GET", "/api/log?direction=in&inbound_outcome=dropped")).body.rows.map((x: any) => x.id)).toEqual(["in_2"]);
    expect((await dash("GET", "/api/log?direction=in&domain=dom_x")).body.rows).toHaveLength(0);
    expect((await dash("GET", "/api/log?inbound_outcome=nope")).status).toBe(400);
    expect((await dash("GET", `/api/log?direction=in&q_type=message_id&q=${encodeURIComponent("<in2@y.example>")}`)).body.rows.map((x: any) => x.id)).toEqual(["in_2"]);
    expect((await dash("GET", "/api/log?q=in@a.example.com")).body.rows).toHaveLength(2);
    expect((await dash("GET", "/api/log")).body.rows).toHaveLength(3);
  });

  it("L17: the dashboard detail lists only this email's deliveries", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    const id1 = await sent();
    const id2 = await sent({ to: ["bob@example.org"] });
    const r = await dash("GET", `/api/emails/${id1}`);
    expect(r.body.deliveries).toHaveLength(1);
    expect(r.body.deliveries[0].subject_id).toBe(id1);
    expect(id2).toBeTruthy();
  });

  it("L18/L19: recipients of a refused attempt are not submitted; the Response evidence shows a status only while it is the latest word", async () => {
    const id = await sent({ to: ["ann@example.org", "bob@example.org"] });
    await handleEvent(E, bounced("bob@example.org"));
    const r = await dash("GET", `/api/emails/${id}`);
    const ann = r.body.recipients.find((x: any) => x.address === "ann@example.org");
    const bob = r.body.recipients.find((x: any) => x.address === "bob@example.org");
    expect(ann.evidence[0]).toMatchObject({ source: "Response", status: "sent" });
    expect(bob.evidence[0]).toMatchObject({ source: "Response", status: "sent" });
    cfPlan({ errors: [{ code: 10202, message: "no" }], status: 400 });
    const bad = await call(key, msg());
    const failedId = (await E.DB.prepare("SELECT id FROM attempts WHERE state = 'failed'").first<any>()).id;
    const f = await dash("GET", `/api/emails/${failedId}`);
    expect(f.body.recipients[0].submitted).toBe(false);
    expect(bad.status).toBeGreaterThanOrEqual(400);
  });

  it("T5: an unknown q_type is 400", async () => {
    expect((await dash("GET", "/api/log?q_type=bogus&q=x")).status).toBe(400);
  });

  it("A8: the bounce reason wins over the SMTP response when both are present", () => {
    const ev = evidenceFromEvent("cf.email.sending.message.bounced", 1, now(), JSON.stringify({ delivery: { status: "bounced", smtpResponse: "550 raw" }, bounce: { type: "hard", reason: "mailbox does not exist" } }));
    expect(ev?.reason).toBe("mailbox does not exist");
  });
});

describe("scheduled.ts / parseEvent / routes (untested surfaces)", () => {
  it("SC1/SC2: the cron runners: reconcile records its cursor and surfaces a GraphQL failure as the job error; outbox enqueues pending rows", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    const id = await sent();
    const lease = { name: "reconcile", token: "t", until: now(), stopAt: Date.now() + 60_000 };
    await E.DB.prepare("UPDATE recipients SET next_check_at = ?2 WHERE attempt_id = ?1").bind(id, ago(1000)).run();
    onOther(async () => new Response("boom", { status: 500 }));
    await expect(RUNNERS.reconcile(E, lease)).rejects.toThrow(/GraphQL HTTP 500/);
    const job = await E.DB.prepare("SELECT cursor_json FROM jobs WHERE name = 'reconcile'").first<any>();
    expect(JSON.parse(job.cursor_json)).toMatchObject({ checked: 0, applied: 0 }); expect(typeof JSON.parse(job.cursor_json).lag_ms).toBe("number");
    await E.DB.prepare("UPDATE deliveries SET state = 'pending'").run();
    await RUNNERS.outbox(E, { ...lease, name: "outbox" });
    expect((await E.DB.prepare("SELECT state FROM deliveries").first<any>()).state).toBe("queued");
  });

  it("PE1/PE2: parseEvent accepts only string event ids and boolean terminal flags; bad timestamps fall back to now", () => {
    expect(parseEvent({ type: "t", payload: { eventId: 123 } })).toEqual({ malformed: "missing eventId" });
    expect(parseEvent({ type: "t", payload: { eventId: "" } })).toEqual({ malformed: "missing eventId" });
    expect(parseEvent({ type: "t", payload: "str" })).toEqual({ malformed: "missing type or payload" });
    expect(parseEvent(null)).toEqual({ malformed: "body is not an object" });
    const ok = parseEvent({ type: "t", payload: { eventId: "e", terminal: "yes", messageId: "", recipient: "A@B" }, metadata: { eventTimestamp: "garbage" } });
    expect(ok).toMatchObject({ terminal: null, messageId: null, recipient: "A@B" });
    expect(Date.now() - Date.parse((ok as { eventAt: string }).eventAt)).toBeLessThan(5000);
  });

  it("routes: a dead delivery can be replayed (201, new row queued); deliveries of an unknown app → 404", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    await sent();
    const d = (await E.DB.prepare("SELECT id FROM deliveries").first<any>()).id;
    await E.DB.prepare("UPDATE deliveries SET state = 'dead', dead_at = ?1 WHERE id = ?2").bind(now(), d).run();
    const rp = await dash("POST", `/api/apps/${appId}/deliveries/${d}/replay`);
    expect(rp.status).toBe(201);
    expect(rp.body.delivery).toMatchObject({ state: "queued", replay_of: d, attempts: 0 });
    // Documented current behaviour (no 404 for an unknown app id on this route).
    expect((await dash("GET", "/api/apps/app_nope/deliveries")).status).toBe(404);
  });

  it("D18: replay-dead replays each event whose latest delivery is dead, once; skips events delivered since; unknown app → 404", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    await sent({ subject: "one" }); await sent({ subject: "two", to: ["bob@example.org"] });
    const ds = (await E.DB.prepare("SELECT id, event_id FROM deliveries ORDER BY created_at, id").all<any>()).results;
    expect(ds.length).toBeGreaterThanOrEqual(2);
    await E.DB.prepare("UPDATE deliveries SET state = 'dead', dead_at = ?1").bind(now()).run();
    // The first event was replayed by hand and delivered: its old dead row must not be replayed again.
    const by = await dash("POST", `/api/apps/${appId}/deliveries/${ds[0].id}/replay`);
    await E.DB.prepare("UPDATE deliveries SET state = 'delivered' WHERE id = ?1").bind(by.body.delivery.id).run();
    expect((await dash("GET", `/api/apps/${appId}/deliveries/replayable`)).body).toEqual({ dead_events: ds.length - 1, more: false });
    const r = await dash("POST", `/api/apps/${appId}/deliveries/replay-dead`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ replayed: ds.length - 1, skipped: 0, more: false });
    const queued = (await E.DB.prepare("SELECT replay_of FROM deliveries WHERE state = 'queued' ORDER BY replay_of").all<any>()).results.map((x) => x.replay_of);
    expect(queued).toEqual(ds.slice(1).map((d: any) => d.id).sort());
    // Again: every dead event now has a newer delivery in flight, so nothing is replayed twice.
    expect((await dash("POST", `/api/apps/${appId}/deliveries/replay-dead`)).body).toEqual({ replayed: 0, skipped: 0, more: false });
    // Replayed originals stay dead, but no longer count as replayable: the button goes away.
    expect((await dash("GET", `/api/apps/${appId}/deliveries/replayable`)).body).toEqual({ dead_events: 0, more: false });
    expect((await dash("POST", "/api/apps/app_nope/deliveries/replay-dead")).status).toBe(404);
    // The guard sits in the insert itself: a dead row with a newer delivered one (a concurrent replay that already
    // succeeded) is refused even when the caller picked it earlier.
    await expect(replayDelivery(E, appId, ds[0].id, { sub: "test", ip: "192.0.2.1" }, { onlyIfLatest: true })).rejects.toMatchObject({ statusCode: 409, name: "replay_in_flight" });
  });

  it("BUG (fails on the original): kind-specific filters must not leak other row kinds", async () => {
    await sent();
    await call(key, msg({ to: [] }));
    await E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, outcome, envelope_from, envelope_to, size_bytes, created_at, updated_at) VALUES ('in_1', 'dom_a', 'done', 'dropped', 'x@y.example', 'in@a.example.com', 10, ?1, ?1)").bind(now()).run();
    expect((await dash("GET", "/api/log?attempt=sent")).body.rows.map((x: any) => x.kind)).toEqual(["email"]);
    expect((await dash("GET", "/api/log?recipient_outcome=sent")).body.rows.map((x: any) => x.kind)).toEqual(["email"]);
    expect((await dash("GET", "/api/log?inbound_outcome=dropped")).body.rows.map((x: any) => x.kind)).toEqual(["inbound"]);
    expect((await dash("GET", "/api/log?domain=dom_a")).body.rows.map((x: any) => x.kind).sort()).toEqual(["email", "inbound"]);
  });
});
