import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { E, IP, MESSAGE_ID, call, connect, appWithKey, msg, resetFake, cfPlan, onOther } from "./send";
import { dash, resetDb, seedDomain } from "./dash";
import { handleEvent, applyAttachedEvents } from "../src/events";
import { onEvent, onJob } from "../src/jobs/queue";
import { deliverWebhook, outboxRun, signPayload, RETRY_DELAYS_MS } from "../src/webhooks";
import { reconcile, graphEvidence, fetchEvents } from "../src/jobs/reconcile";
import { queryLog, lastEvent } from "../src/log";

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
const complained = (recipient = "ann@example.org", eventId = "evt-compl-1") => event({ type: "cf.email.sending.message.complained" }, { eventId, recipient, terminal: true, delivery: { status: "complained" }, complaint: { type: "abuse" } });

function fakeMessage<T>(body: T) {
  const m = { body, id: "m1", timestamp: new Date(), attempts: 1, acked: false, retried: false, ack() { this.acked = true; }, retry() { this.retried = true; } };
  return m as unknown as Message<T> & { acked: boolean; retried: boolean };
}

let key: string;
let appId: string;
async function sent(over: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const r = await call(key, msg(over), headers);
  if (r.status !== 202 && r.status !== 200) throw new Error(`send ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const recipient = (id: string, addr = "ann@example.org") => E.DB.prepare("SELECT * FROM recipients WHERE attempt_id = ?1 AND address_norm = ?2").bind(id, addr).first<any>();
const attempt = (id: string) => E.DB.prepare("SELECT * FROM attempts WHERE id = ?1").bind(id).first<any>();

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1");
  resetFake();
  await connect();
  await seedDomain("dom_a", "a.example.com");
  const a = await appWithKey({ patch: { body_retention: false } }); // these tests read an app that keeps no bodies
  key = a.key; appId = a.app.id;
});

describe("event consumer §6.1", () => {
  it("stores the event, applies it to the recipient, touches the domain's last-seen", async () => {
    const id = await sent();
    const r = await handleEvent(E, event());
    expect(r).toMatchObject({ stored: true, attached: true, applied: true, orphan: false });
    const rec = await recipient(id);
    expect(rec).toMatchObject({ status: "delivered", terminal: 1, rank: 5, provider: "gmail", delivery_ms: 1234 });
    expect(Date.now() - Date.parse(rec.last_event_at)).toBeLessThan(5000);
    const ev = await E.DB.prepare("SELECT * FROM events WHERE id = ?1").bind("0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f").first<any>();
    expect(ev).toMatchObject({ attempt_id: id, recipient_id: rec.id, type: "cf.email.sending.message.delivered", terminal: 1 });
    const d = await E.DB.prepare("SELECT events_last_seen_at FROM domains WHERE id = 'dom_a'").first<any>();
    expect(d.events_last_seen_at).toBeTruthy();
  });

  it("duplicate event id changes nothing (ON CONFLICT DO NOTHING guards every side write)", async () => {
    const id = await sent();
    await handleEvent(E, event());
    const before = await recipient(id);
    await new Promise((r) => setTimeout(r, 3));
    // Same event id with a different (worse) body must not apply.
    const r = await handleEvent(E, bounced("ann@example.org", "0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f"));
    expect(r.stored).toBe(false);
    const after = await recipient(id);
    expect(after).toEqual(before);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM events").first<any>()).n).toBe(1);
  });

  it("complained supersedes delivered; an older non-terminal does not downgrade", async () => {
    const id = await sent();
    await handleEvent(E, event());
    await handleEvent(E, deferred("ann@example.org", "evt-late-defer"));
    expect((await recipient(id)).status).toBe("delivered");
    await handleEvent(E, event({ type: "cf.email.sending.message.complained" }, { eventId: "evt-c", terminal: true, delivery: { status: "complained" }, complaint: { type: "abuse" } }));
    expect((await recipient(id))).toMatchObject({ status: "complained", rank: 7 });
  });

  it("a non-terminal event older than the recipient's last evidence is ignored (stored, not applied)", async () => {
    const id = await sent();
    const r = await handleEvent(E, { ...deferred(), metadata: { eventTimestamp: "2026-12-06T02:48:57.132Z" } });
    expect(r).toMatchObject({ stored: true, applied: false });
    expect((await recipient(id)).status).toBe("sent");
  });

  it("reconciliation re-applies an attached event the consumer stored but did not apply (crash between phases)", async () => {
    const id = await sent();
    await handleEvent(E, bounced());
    // What a lost guard leaves behind: the event stored (unseen), the recipient untouched.
    await E.DB.prepare("UPDATE recipients SET status = 'sent', rank = 1, terminal = 0, last_event_at = NULL, reason = NULL WHERE attempt_id = ?1").bind(id).run();
    await E.DB.prepare("UPDATE events SET applied_at = NULL").run();
    await reconcile(E);
    expect((await recipient(id))).toMatchObject({ status: "bounced_hard", terminal: 1 });
  });

  it("soft bounce → bounced_soft (non-terminal, rescheduled)", async () => {
    const id = await sent();
    await handleEvent(E, deferred());
    const r = await recipient(id);
    expect(r).toMatchObject({ status: "deferred", terminal: 0, reason: "451 4.2.0 Temporary mailbox error" });
    expect(r.next_check_at > now()).toBe(true);
  });

  it("unknown message id is stored as an orphan and attached by Batch C of a later send", async () => {
    const r = await handleEvent(E, event({}, { messageId: "<later@example.com>" }));
    expect(r).toMatchObject({ stored: true, attached: false, orphan: true });
    cfPlan({ result: { message_id: "<later@example.com>" } });
    const id = await sent();
    const ev = await E.DB.prepare("SELECT attempt_id, recipient_id FROM events WHERE id = ?1").bind("0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f").first<any>();
    expect(ev.attempt_id).toBe(id);
    expect((await recipient(id)).status).toBe("delivered");
  });

  it("recipient the attempt does not have: event stored and attached to the attempt, nothing applied", async () => {
    const id = await sent();
    const r = await handleEvent(E, event({}, { recipient: "stranger@example.org" }));
    expect(r).toMatchObject({ stored: true, attached: true, applied: false });
    const ev = await E.DB.prepare("SELECT attempt_id, recipient_id FROM events WHERE id = ?1").bind("0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f").first<any>();
    expect(ev).toMatchObject({ attempt_id: id, recipient_id: null });
  });

  it("malformed messages are dead-lettered and acked; storage errors retry", async () => {
    const m = fakeMessage({ type: "x" } as never);
    await onEvent(m, E);
    expect(m.acked).toBe(true);
    const dl = await E.DB.prepare("SELECT * FROM dead_letters").all<any>();
    expect(dl.results).toHaveLength(1);
    expect(dl.results[0].error).toMatch(/^malformed/);
    expect(dl.results[0].queue).toBe("courier-events");
    const m2 = fakeMessage(event({}, { eventId: "x".repeat(200) }) as never);
    await onEvent(m2, E);
    expect(m2.acked).toBe(true);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM dead_letters").first<any>()).n).toBe(2);
  });

  it("oversized payloads are truncated, not refused; the essential fields survive", async () => {
    const id = await sent();
    const r = await handleEvent(E, bounced("ann@example.org", "evt-big").valueOf() && { ...bounced("ann@example.org", "evt-big"), payload: { ...bounced("ann@example.org", "evt-big").payload, junk: "x".repeat(40_000) } });
    expect(r.applied).toBe(true);
    const ev = await E.DB.prepare("SELECT payload_truncated, length(payload_json) AS n FROM events WHERE id = 'evt-big'").first<any>();
    expect(ev.payload_truncated).toBe(1);
    expect(ev.n).toBeLessThanOrEqual(16 * 1024);
    expect((await recipient(id))).toMatchObject({ status: "bounced_hard", reason: "550 5.1.1 User unknown" });
  });

  it("the ack stamp uses the event's own timestamp, falls back to now when absent", async () => {
    await sent();
    await handleEvent(E, { ...event({}, { eventId: "evt-nots" }), metadata: {} });
    const ev = await E.DB.prepare("SELECT event_at FROM events WHERE id = 'evt-nots'").first<any>();
    expect(Date.now() - Date.parse(ev.event_at)).toBeLessThan(5000);
  });
});

describe("webhook outbox §3.7 / §6.2", () => {
  let hits: { url: string; headers: Headers; body: string }[];
  let answer: () => Response | Promise<Response>;
  beforeEach(async () => {
    hits = []; answer = () => new Response("ok", { status: 200 });
    onOther(async (input, init) => { hits.push({ url: String(input), headers: new Headers(init?.headers as HeadersInit), body: String(init?.body) }); return answer(); });
    const p = await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
    expect(p.status).toBe(200);
  });
  const deliveries = (state?: string) => E.DB.prepare(`SELECT * FROM deliveries${state ? " WHERE state = ?1" : ""} ORDER BY created_at`).bind(...(state ? [state] : [])).all<any>().then((r) => r.results);

  it("Batch C writes one pending delivery per charged recipient, with a stable event id and the snapshotted URL", async () => {
    const id = await sent({ to: ["ann@example.org", "bob@example.org"] });
    const d = await deliveries();
    expect(d).toHaveLength(2);
    expect(d.map((x) => x.event_type)).toEqual(["email.sent", "email.sent"]);
    expect(d[0].endpoint_url).toBe("https://hooks.example.net/courier");
    expect(d[0].subject_id).toBe(id);
    expect(d[0].event_id).toMatch(new RegExp(`^evt_${id}_rc_[0-9A-Z]+_sent$`));
    expect(d[0].state).toBe("queued");
    const payload = JSON.parse(d[0].payload_json);
    expect(payload).toMatchObject({ type: "email.sent", api_version: "2026-12-01", data: { email: { id, subject: "Order 1", to: ["ann@example.org", "bob@example.org"] }, recipient: { status: "sent", terminal: false } } });
  });

  it("no webhook URL → no deliveries", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: null });
    await sent();
    expect(await deliveries()).toHaveLength(0);
  });

  it("delivers with Ownsend-Signature over t.body for every live secret; marks delivered", async () => {
    await sent();
    const [d] = await deliveries();
    const r = await deliverWebhook(E, d.id);
    expect(r).toMatchObject({ outcome: "delivered", status: 200 });
    expect(hits).toHaveLength(1);
    const sig = hits[0].headers.get("Ownsend-Signature")!;
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(hits[0].headers.get("Ownsend-Event-Id")).toBe(d.event_id);
    expect(hits[0].headers.get("Content-Type")).toBe("application/json");
    // renamed outright in 0.1.36, the old names are not sent alongside.
    expect(hits[0].headers.get("User-Agent")).toMatch(/^Ownsend\//);
    expect([...hits[0].headers.keys()].filter((k) => k.includes("courier"))).toEqual([]);
    // Verify with the secret the dashboard showed at creation (rotate to get one in hand).
    const rot = await dash("POST", `/api/apps/${appId}/webhook/rotate`);
    expect(rot.status).toBe(200);
    const secret = rot.body.secret as string;
    await sent({ to: ["bob@example.org"] });
    const d2 = (await deliveries()).find((x) => x.id !== d.id)!;
    await deliverWebhook(E, d2.id);
    const h = hits[1];
    const parts = h.headers.get("Ownsend-Signature")!.split(",");
    const t = Number(parts[0].slice(2));
    const expected = await signPayload([secret], h.body, t);
    // Two live secrets (old retiring + new active): the new one's v1 must be among them.
    expect(parts.slice(1)).toContain(expected.split(",")[1]);
    expect(parts).toHaveLength(3);
    const row = await E.DB.prepare("SELECT * FROM deliveries WHERE id = ?1").bind(d.id).first<any>();
    expect(row).toMatchObject({ state: "delivered", attempts: 1, last_status: 200 });
    expect(row.delivered_at).toBeTruthy();
  });

  it("5xx → retrying with the first backoff, app webhook_state failing; recovery flips it back to active", async () => {
    await sent();
    const [d] = await deliveries();
    answer = () => new Response("nope", { status: 503 });
    const r = await deliverWebhook(E, d.id);
    expect(r).toMatchObject({ outcome: "retrying", status: 503 });
    const row = await E.DB.prepare("SELECT * FROM deliveries WHERE id = ?1").bind(d.id).first<any>();
    expect(row).toMatchObject({ state: "retrying", attempts: 1, last_status: 503, last_error: "HTTP 503" });
    expect(Date.parse(row.next_at) - Date.now()).toBeGreaterThan(RETRY_DELAYS_MS[0] - 5000);
    expect((await E.DB.prepare("SELECT webhook_state FROM apps WHERE id = ?1").bind(appId).first<any>()).webhook_state).toBe("failing");
    // Not due yet: the consumer skips it (lease is clear, but next_at is in the future: outbox decides, consumer trusts the queue).
    answer = () => new Response("ok");
    await E.DB.prepare("UPDATE deliveries SET next_at = ?2 WHERE id = ?1").bind(d.id, ago(1000)).run();
    expect(await outboxRun(E)).toBe(1);
    await deliverWebhook(E, d.id);
    const row2 = await E.DB.prepare("SELECT * FROM deliveries WHERE id = ?1").bind(d.id).first<any>();
    expect(row2).toMatchObject({ state: "delivered", attempts: 2 });
    expect((await E.DB.prepare("SELECT webhook_state FROM apps WHERE id = ?1").bind(appId).first<any>()).webhook_state).toBe("active");
  });

  it("after the last backoff or past the deadline the delivery is dead; the lease prevents a concurrent second POST", async () => {
    await sent();
    const [d] = await deliveries();
    answer = () => new Response("nope", { status: 500 });
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
      await E.DB.prepare("UPDATE deliveries SET next_at = NULL, lease_until = NULL WHERE id = ?1").bind(d.id).run();
      await deliverWebhook(E, d.id);
    }
    await E.DB.prepare("UPDATE deliveries SET lease_until = NULL, next_at = NULL WHERE id = ?1").bind(d.id).run();
    const r = await deliverWebhook(E, d.id);
    expect(r.outcome).toBe("dead");
    expect(hits).toHaveLength(RETRY_DELAYS_MS.length + 1);
    const row = await E.DB.prepare("SELECT * FROM deliveries WHERE id = ?1").bind(d.id).first<any>();
    expect(row.state).toBe("dead");
    expect(row.dead_at).toBeTruthy();
    // Dead rows are never retried.
    expect((await deliverWebhook(E, d.id)).outcome).toBe("skipped");
    // Concurrent: two claims, one POST.
    await sent({ to: ["bob@example.org"] });
    const d2 = (await deliveries()).find((x) => x.id !== d.id)!;
    answer = () => new Response("ok");
    hits.length = 0;
    const [a, b] = await Promise.all([deliverWebhook(E, d2.id), deliverWebhook(E, d2.id)]);
    expect([a.outcome, b.outcome].sort()).toEqual(["delivered", "skipped"]);
    expect(hits).toHaveLength(1);
  });

  it("timeouts and network errors retry; a redirect is a failure (never followed); refused URLs die", async () => {
    await sent();
    const [d] = await deliveries();
    answer = () => new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } });
    expect((await deliverWebhook(E, d.id)).outcome).toBe("retrying");
    // Not due yet: a duplicate queue message does not burn an attempt.
    await E.DB.prepare("UPDATE deliveries SET lease_until = NULL WHERE id = ?1").bind(d.id).run();
    expect((await deliverWebhook(E, d.id)).outcome).toBe("skipped");
    await E.DB.prepare("UPDATE deliveries SET lease_until = NULL, next_at = NULL WHERE id = ?1").bind(d.id).run();
    answer = () => { throw new TypeError("fetch failed"); };
    const r = await deliverWebhook(E, d.id);
    expect(r.outcome).toBe("retrying");
    expect(r.error).toMatch(/network error/);
    // Endpoint snapshot that fails the policy now (e.g. resolves to a private host later is runtime; a literal one is refused).
    await E.DB.prepare("UPDATE deliveries SET lease_until = NULL, next_at = NULL, endpoint_url = 'http://127.0.0.1/hook' WHERE id = ?1").bind(d.id).run();
    const r2 = await deliverWebhook(E, d.id);
    expect(r2.outcome).toBe("dead");
    expect(hits).toHaveLength(2);
  });

  it("events arriving later create their own deliveries; the same (event id) is never queued twice", async () => {
    const id = await sent();
    await handleEvent(E, event());
    const d = await deliveries();
    expect(d.map((x) => x.event_type).sort()).toEqual(["email.delivered", "email.sent"]);
    // Replaying the same event (different event id, same outcome) → no second email.delivered.
    await handleEvent(E, event({}, { eventId: "evt-dup-delivered" }));
    expect(await deliveries()).toHaveLength(2);
    // The payload's id is the delivery's event id (what the Ownsend-Event-Id header carries).
    for (const x of d) expect(JSON.parse(x.payload_json).id).toBe(x.event_id);
    expect(d[1].event_id).toBe(`evt_${id}_${(await recipient(id)).id}_delivered`);
  });

  it("job consumer: webhook.deliver acks; unknown kinds retry; malformed → dead letter", async () => {
    await sent();
    const [d] = await deliveries();
    const m = fakeMessage({ kind: "webhook.deliver", delivery_id: d.id } as never);
    await onJob(m, E);
    expect(m.acked).toBe(true);
    expect(hits).toHaveLength(1);
    const m2 = fakeMessage({ kind: "domain.probe", domain_id: "x", try: 1 } as never);
    await onJob(m2, E);
    expect(m2.acked).toBe(true); // a domain that does not exist is not a retryable message
    const m3 = fakeMessage({ nope: 1 } as never);
    await onJob(m3, E);
    expect(m3.acked).toBe(true);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM dead_letters WHERE queue = 'courier-jobs'").first<any>()).n).toBe(1);
  });

  it("dashboard: list deliveries (filter, keyset), replay creates a new row with replay_of and audits; 404/409 paths", async () => {
    await sent({ to: ["ann@example.org", "bob@example.org", "cat@example.org"] });
    const all = await dash("GET", `/api/apps/${appId}/deliveries?limit=2`);
    expect(all.status).toBe(200);
    expect(all.body.deliveries).toHaveLength(2);
    expect(all.body.next_cursor).toBeTruthy();
    const page2 = await dash("GET", `/api/apps/${appId}/deliveries?limit=2&cursor=${encodeURIComponent(all.body.next_cursor)}`);
    expect(page2.body.deliveries).toHaveLength(1);
    expect(page2.body.next_cursor).toBeNull();
    const ids = new Set([...all.body.deliveries, ...page2.body.deliveries].map((d: any) => d.id));
    expect(ids.size).toBe(3);
    expect(all.body.deliveries[0]).toMatchObject({ event_type: "email.sent", state: "queued", attempts: 0, endpoint: "https://hooks.example.net/courier", replay_of: null });
    expect((await dash("GET", `/api/apps/${appId}/deliveries?state=dead`)).body.deliveries).toHaveLength(0);
    expect((await dash("GET", `/api/apps/${appId}/deliveries?state=bogus`)).status).toBe(400);
    expect((await dash("GET", `/api/apps/${appId}/deliveries?cursor=%%%`)).status).toBe(400);

    const target = all.body.deliveries[0];
    await deliverWebhook(E, target.id);
    const rp = await dash("POST", `/api/apps/${appId}/deliveries/${target.id}/replay`);
    expect(rp.status).toBe(201);
    expect(rp.body.delivery).toMatchObject({ event_id: target.event_id, replay_of: target.id, attempts: 0 });
    expect(rp.body.delivery.state).toBe("queued");
    const au = await E.DB.prepare("SELECT * FROM audit WHERE action = 'delivery.replay'").all<any>();
    expect(au.results).toHaveLength(1);
    // A second replay while the first is in flight → 409.
    expect((await dash("POST", `/api/apps/${appId}/deliveries/${target.id}/replay`)).status).toBe(409);
    expect((await dash("POST", `/api/apps/${appId}/deliveries/dl_nope/replay`)).status).toBe(404);
    // Another app's delivery id → 404.
    const other = await appWithKey({ name: "other" });
    expect((await dash("POST", `/api/apps/${other.app.id}/deliveries/${target.id}/replay`)).status).toBe(404);
    expect((await dash("GET", `/api/apps/${other.app.id}/deliveries`)).body.deliveries).toHaveLength(0);
    // Webhook removed → 409.
    await dash("PATCH", `/api/apps/${appId}/webhook/rotate`).catch(() => {});
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: null });
    expect((await dash("POST", `/api/apps/${appId}/deliveries/${page2.body.deliveries[0].id}/replay`)).status).toBe(409);
  });
});

describe("reconciliation §6.3", () => {
  it("(a) accepted attempts older than 2 min become unknown, their recipients too, the idempotency claim is finished", async () => {
    const id = await sent({}, { "Idempotency-Key": "k-stuck" });
    await E.DB.batch([
      E.DB.prepare("UPDATE attempts SET state = 'accepted', created_at = ?2, cf_message_id = NULL, finished_at = NULL WHERE id = ?1").bind(id, ago(3 * 60_000)),
      E.DB.prepare("UPDATE recipients SET status = 'accepted', rank = 0 WHERE attempt_id = ?1").bind(id),
      E.DB.prepare("UPDATE idem SET state = 'claimed', response_json = NULL WHERE attempt_id = ?1").bind(id),
    ]);
    const r = await reconcile(E);
    expect(r.finished_attempts).toBe(1);
    expect((await attempt(id)).state).toBe("unknown");
    expect((await recipient(id))).toMatchObject({ status: "unknown", rank: 2 });
    expect((await E.DB.prepare("SELECT state FROM idem WHERE attempt_id = ?1").bind(id).first<any>()).state).toBe("done");
    // Replay now answers 202 with the current state instead of 409.
    const again = await call(key, msg(), { "Idempotency-Key": "k-stuck" });
    expect(again.status).toBe(202);
    expect(again.body.id).toBe(id);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    // A fresh accepted attempt is left alone.
    const id2 = await sent();
    await E.DB.prepare("UPDATE attempts SET state = 'accepted' WHERE id = ?1").bind(id2).run();
    await reconcile(E);
    expect((await attempt(id2)).state).toBe("accepted");
  });

  it("(b) due recipients are checked through GraphQL, evidence applied, rescheduled; no evidence after 24 h → stale", async () => {
    const id = await sent({ to: ["ann@example.org", "bob@example.org"] });
    const graphCalls: any[] = [];
    onOther(async (input, init) => {
      graphCalls.push({ url: String(input), auth: new Headers(init?.headers as HeadersInit).get("Authorization"), body: JSON.parse(String(init?.body)) });
      return Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [
        { datetime: "2026-12-06T03:00:00Z", status: "delivered", to: "ann@example.org", errorCause: null, errorDetail: null, isLastEvent: 1 },
        { datetime: "2026-12-06T03:00:01Z", status: "weird_new_status", to: "bob@example.org", errorCause: null, errorDetail: null, isLastEvent: 0 },
      ] }] } } });
    });
    await E.DB.prepare("UPDATE recipients SET next_check_at = ?2, created_at = ?3 WHERE attempt_id = ?1").bind(id, ago(1000), ago(25 * 3600_000)).run();
    const r = await reconcile(E);
    expect(r).toMatchObject({ checked: 2, applied: 1, stale: 1, graphql_error: null });
    expect(graphCalls).toHaveLength(1);
    expect(graphCalls[0].url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(graphCalls[0].auth).toBe("Bearer cf-test-token-value");
    expect(graphCalls[0].body.variables).toMatchObject({ accountTag: "acct0123456789abcdef", mid: MESSAGE_ID });
    expect(graphCalls[0].body.query).toContain("emailSendingAdaptive");
    const ann = await recipient(id);
    expect(ann).toMatchObject({ status: "delivered", terminal: 1, next_check_at: null, stale: 0, last_event_at: "2026-12-06T03:00:00.000Z" });
    const bob = await recipient(id, "bob@example.org");
    expect(bob).toMatchObject({ status: "sent", stale: 1, terminal: 0 });
    expect(Date.parse(bob.next_check_at) - Date.now()).toBeGreaterThan(3600_000);
  });

  it("(b) rows are matched on envelopeTo; `to` is the whole recipient list (Cloudflare's live shape)", async () => {
    const gql = (rows: { status: string; to: string; envelopeTo?: string; errorCause?: string }[]) => onOther(async (_input, init) => {
      expect(JSON.parse(String(init?.body)).query).toContain("envelopeTo");
      return Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive:
        rows.map((r, i) => ({ datetime: `2026-12-06T03:00:0${i}Z`, status: r.status, to: r.to, envelopeTo: r.envelopeTo, errorCause: r.errorCause ?? "", errorDetail: null, isLastEvent: 1 })) }] } } });
    });
    // Each case its own message id, and only the case under test due.
    const due = async (id: string) => E.DB.batch([
      E.DB.prepare("UPDATE recipients SET next_check_at = NULL WHERE attempt_id <> ?1").bind(id),
      E.DB.prepare("UPDATE attempts SET cf_message_id = ?2 WHERE id = ?1").bind(id, `<${id}@example.org>`),
      E.DB.prepare("UPDATE recipients SET next_check_at = ?2 WHERE attempt_id = ?1 AND terminal = 0").bind(id, ago(1000)),
    ]);

    // The domain probe: the owner and a suppressed address, as recorded on 12 Dec 2026.
    const both = "owner@example.org, suppressed-probe@example.org";
    const probe = await sent({ subject: "Probe case", to: ["owner@example.org", "suppressed-probe@example.org"] });
    await E.DB.prepare("UPDATE recipients SET status = 'suppressed', terminal = 1, next_check_at = NULL WHERE attempt_id = ?1 AND address_norm = 'suppressed-probe@example.org'").bind(probe).run();
    await due(probe);
    gql([{ status: "rejected", errorCause: "suppressed", to: both, envelopeTo: "suppressed-probe@example.org" }, { status: "delivered", to: both, envelopeTo: "Owner@Example.org" }]);
    expect(await reconcile(E)).toMatchObject({ checked: 1, applied: 1 });
    expect(await recipient(probe, "owner@example.org")).toMatchObject({ status: "delivered", terminal: 1, next_check_at: null, last_event_at: "2026-12-06T03:00:01.000Z" });
    expect(await recipient(probe, "suppressed-probe@example.org")).toMatchObject({ status: "suppressed" });

    // Two real recipients, one delivered and one bounced: each gets its own row.
    const two = await sent({ subject: "Two recipients case", to: ["ann@example.org", "bob@example.org"] });
    await due(two);
    const ab = "ann@example.org, bob@example.org";
    gql([{ status: "delivered", to: ab, envelopeTo: "ann@example.org" }, { status: "deliveryFailed", to: ab, envelopeTo: "bob@example.org", errorCause: "bounce" }]);
    expect(await reconcile(E)).toMatchObject({ checked: 2, applied: 2 });
    expect(await recipient(two, "ann@example.org")).toMatchObject({ status: "delivered", terminal: 1 });
    expect((await recipient(two, "bob@example.org")).status).not.toBe("delivered");

    // No envelopeTo: a `to` naming one address still counts; one naming several is nobody's.
    const old = await sent({ subject: "Fallback case", to: ["cy@example.org", "di@example.org"] });
    await due(old);
    gql([{ status: "delivered", to: "cy@example.org" }, { status: "delivered", to: "cy@example.org, di@example.org" }]);
    expect(await reconcile(E)).toMatchObject({ checked: 2, applied: 1 });
    expect(await recipient(old, "cy@example.org")).toMatchObject({ status: "delivered" });
    expect(await recipient(old, "di@example.org")).toMatchObject({ status: "sent", terminal: 0 });
  });

  it("(b) GraphQL failure: last_error set, next_check_at untouched; not connected → same", async () => {
    const id = await sent();
    const due = ago(1000);
    await E.DB.prepare("UPDATE recipients SET next_check_at = ?2 WHERE attempt_id = ?1").bind(id, due).run();
    onOther(async () => new Response("boom", { status: 500 }));
    const r = await reconcile(E);
    expect(r.graphql_error).toMatch(/GraphQL HTTP 500/);
    expect((await recipient(id)).next_check_at).toBe(due);
    onOther(async () => Response.json({ errors: [{ message: "quota" }] }));
    expect((await reconcile(E)).graphql_error).toMatch(/quota/);
    await E.KV.delete("token:v1");
    expect((await reconcile(E)).graphql_error).toMatch(/not connected|token/i);
    expect((await recipient(id)).next_check_at).toBe(due);
  });

  it("(c) orphan events are attached and applied; (b) then skips them because they are terminal", async () => {
    await handleEvent(E, bounced("ann@example.org", "evt-orph"));
    // Simulate the orphan landing before the attempt row got its message id.
    const id = await sent();
    await E.DB.prepare("UPDATE events SET attempt_id = NULL, recipient_id = NULL, applied_at = NULL WHERE id = 'evt-orph'").run();
    await E.DB.prepare("UPDATE recipients SET status = 'sent', rank = 1, terminal = 0, last_event_at = NULL WHERE attempt_id = ?1").bind(id).run();
    const r = await reconcile(E);
    expect(r.orphans_attached).toBe(1);
    expect((await recipient(id))).toMatchObject({ status: "bounced_hard", terminal: 1 });
    expect(r.checked).toBe(0);
  });

  it("deliveryFailed is a hard or a soft bounce, from the remote server's reply", () => {
    const ev = (errorDetail: string | null, isLastEvent: number, errorCause: string | null = null) => graphEvidence({ datetime: "2026-12-06T03:00:00Z", status: "deliveryFailed", to: "a@example.org", errorCause, errorDetail, isLastEvent });
    // As recorded on 6 Dec 2026 (Gmail, unknown mailbox).
    expect(ev("Permanent Unknown error: permanent error (550): 5.1.1 The email account that you tried to reach does not exist.", 1, "mailbox_gmail_unknown")).toMatchObject({ status: "bounced_hard", terminal: true });
    // On the last event the reply decides.
    expect(ev("550 5.7.1 rejected", 1)).toMatchObject({ status: "bounced_hard", terminal: true });
    expect(ev(null, 1, "5.2.2")).toMatchObject({ status: "bounced_hard", terminal: true });
    expect(ev("Permanent failure", 1)).toMatchObject({ status: "bounced_hard", terminal: true });
    expect(ev(null, 1, "PermanentFailure")).toMatchObject({ status: "bounced_hard", terminal: true });
    expect(ev("Remote server returned 550.", 1, "temporary")).toMatchObject({ status: "bounced_hard", terminal: true });
    expect(ev("452 4.2.2 mailbox full", 1)).toMatchObject({ status: "bounced_soft", terminal: true });
    expect(ev("temporary failure", 1)).toMatchObject({ status: "bounced_soft", terminal: true });
    expect(ev("TRANSIENT failure", 1)).toMatchObject({ status: "bounced_soft", terminal: true });
    expect(ev("Temporary error (421)", 1, "550")).toMatchObject({ status: "bounced_soft", terminal: true });
    expect(ev("bounce", 1)).toMatchObject({ status: "bounced_hard", terminal: true });
    // While Cloudflare may retry, every bounce is soft and open, 5xx included ("552 mailbox full" is retried).
    expect(ev("552 5.2.2 over quota", 0)).toMatchObject({ status: "bounced_soft", terminal: false });
    expect(ev("Temporary error (421): 4.7.0 try again later", 0)).toMatchObject({ status: "bounced_soft", terminal: false });
    expect(ev("bounce", 0)).toMatchObject({ status: "bounced_soft", terminal: false });
    // The first standalone word or code decides; numbers glued to ids, addresses or units do not count.
    expect(ev("Temporary error (421): 4.7.0 try again later af79cd13be357-94a7f5cc47dsi534228585a.550 - gsmtp", 1)).toMatchObject({ status: "bounced_soft" });
    expect(ev("451 4.7.500 Server busy. Please try again later", 1)).toMatchObject({ status: "bounced_soft" });
    expect(ev("host 10.0.0.550 down; 421 later", 1)).toMatchObject({ status: "bounced_soft" });
    expect(ev("took 5000 ms; 421 later", 1)).toMatchObject({ status: "bounced_soft" });
    expect(ev("id 1550 x-550 at 2026-12-06; 421 later", 1)).toMatchObject({ status: "bounced_soft" });
    expect(ev("550-5.1.1 no such user", 1)).toMatchObject({ status: "bounced_hard" });
    expect(ev("impermanent routing issue; 421 retry later", 1)).toMatchObject({ status: "bounced_soft" });
    expect(ev(null, 1, "mailbox_permanent")).toMatchObject({ status: "bounced_hard" });
  });

  it("(b) a soft bounce keeps the recipient open, and a later delivery still lands", async () => {
    const id = await sent({ subject: "Soft then delivered" });
    const due = async () => E.DB.batch([
      E.DB.prepare("UPDATE recipients SET next_check_at = NULL WHERE attempt_id <> ?1").bind(id),
      E.DB.prepare("UPDATE attempts SET cf_message_id = ?2 WHERE id = ?1").bind(id, `<${id}@example.org>`),
      E.DB.prepare("UPDATE recipients SET next_check_at = ?2 WHERE attempt_id = ?1 AND terminal = 0").bind(id, ago(1000)),
    ]);
    await due();
    // After the send (older non-terminal evidence never overrides newer).
    const t1 = new Date(Date.now() + 60_000).toISOString(), t2 = new Date(Date.now() + 120_000).toISOString();
    const rows = (soft: boolean) => [{ datetime: t1, status: "deliveryFailed", to: "a@example.org", envelopeTo: null, errorCause: null, errorDetail: "Temporary error (421): 4.7.0 try again later", isLastEvent: 0 },
      ...(soft ? [] : [{ datetime: t2, status: "delivered", to: "a@example.org", envelopeTo: null, errorCause: null, errorDetail: null, isLastEvent: 1 }])];
    const addr = (await E.DB.prepare("SELECT address_norm FROM recipients WHERE attempt_id = ?1").bind(id).first<{ address_norm: string }>())!.address_norm;
    const fix = (rs: ReturnType<typeof rows>) => rs.map((r) => ({ ...r, to: addr }));
    onOther(async () => Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: fix(rows(true)) }] } } }));
    await reconcile(E);
    const after = await E.DB.prepare("SELECT status, terminal, next_check_at FROM recipients WHERE attempt_id = ?1").bind(id).first<{ status: string; terminal: number; next_check_at: string | null }>();
    expect(after).toMatchObject({ status: "bounced_soft", terminal: 0 });
    expect(after!.next_check_at).not.toBeNull();
    // The same row on the next pass is nothing new: no write, one trail row.
    await due();
    expect(await reconcile(E)).toMatchObject({ applied: 0 });
    expect((await E.DB.prepare("SELECT count(*) AS n FROM events WHERE attempt_id = ?1 AND type LIKE 'reconciliation.%'").bind(id).first<{ n: number }>())!.n).toBe(1);
    await due();
    onOther(async () => Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: fix(rows(false)) }] } } }));
    await reconcile(E);
    expect(await E.DB.prepare("SELECT status, terminal FROM recipients WHERE attempt_id = ?1").bind(id).first()).toMatchObject({ status: "delivered", terminal: 1 });
  });

  it("graph evidence mapping and lag metric", async () => {
    expect(graphEvidence({ datetime: "2026-12-06T03:00:00Z", status: "deliveryFailed", to: "a@b", errorCause: "550", errorDetail: "no such user", isLastEvent: 1 })).toMatchObject({ status: "bounced_hard", terminal: true, reason: "no such user", source: "reconciliation" });
    expect(graphEvidence({ datetime: "x", status: "failed", to: "a@b", errorCause: "auth", errorDetail: null, isLastEvent: 1 })).toMatchObject({ status: "failed", terminal: true });
    expect(graphEvidence({ datetime: "x", status: "nonsense", to: "a@b", errorCause: null, errorDetail: null, isLastEvent: 0 })).toBeNull();
    const id = await sent();
    await E.DB.prepare("UPDATE recipients SET created_at = ?2 WHERE attempt_id = ?1").bind(id, ago(60_000)).run();
    const r = await reconcile(E);
    expect(r.lag_ms).toBeGreaterThan(50_000);
    // A row already marked stale is not lag: nothing will ever finish it, and it is reported as stale instead.
    await E.DB.prepare("UPDATE recipients SET stale = 1, next_check_at = ?2 WHERE attempt_id = ?1").bind(id, ago(-3_600_000)).run();
    expect((await reconcile(E)).lag_ms).toBeNull();
    onOther(async () => new Response("{", { status: 200 }));
    await expect(fetchEvents({ token: "t", accountId: "a" }, "m", now())).rejects.toThrow();
  });
});

describe("send log and detail", () => {
  it("GET /api/log lists attempts newest first with state and summary; filters by app, attempt, recipient outcome, search", async () => {
    const id1 = await sent({ to: ["ann@example.org", "bob@example.org"], subject: "Alpha" });
    await handleEvent(E, bounced("bob@example.org", "evt-b1"));
    cfPlan({ errors: [{ code: 10202, message: "no" }], status: 400 });
    const bad = await call(key, msg({ subject: "Beta" }));
    expect(bad.status).toBe(422);
    const r = await dash("GET", "/api/log");
    expect(r.status).toBe(200);
    expect(r.body.rows).toHaveLength(2);
    expect(r.body.rows[0]).toMatchObject({ kind: "email", direction: "out", subject: "Beta", attempt_state: "failed", state: ["attempt", "failed"], app: "shop", recipients: 1 });
    expect(r.body.rows[0].summary).toMatch(/10202/);
    expect(r.body.rows[1]).toMatchObject({ id: id1, state: ["recipient", "bounced_hard"], recipient: "ann@example.org", recipients: 2, sender: "orders@a.example.com" });
    expect(r.body.rows[1].summary).toMatch(/1 sent/);
    expect(r.body.rows[1].summary).toMatch(/1 bounced hard/);
    expect(r.body.as_of).toBeTruthy();
    expect((await dash("GET", "/api/log?attempt=failed")).body.rows.map((x: any) => x.subject)).toEqual(["Beta"]);
    expect((await dash("GET", "/api/log?recipient_outcome=bounced_hard")).body.rows.map((x: any) => x.id)).toEqual([id1]);
    expect((await dash("GET", `/api/log?app=${appId}`)).body.rows).toHaveLength(2);
    expect((await dash("GET", "/api/log?app=app_nope")).body.rows).toHaveLength(0);
    expect((await dash("GET", "/api/log?q=bob@example.org")).body.rows.map((x: any) => x.id)).toEqual([id1]);
    expect((await dash("GET", "/api/log?q_type=sender&q=ORDERS@a.example.com")).body.rows).toHaveLength(2);
    expect((await dash("GET", `/api/log?q=${id1}`)).body.rows).toHaveLength(1);
    expect((await dash("GET", `/api/log?q_type=message_id&q=${encodeURIComponent(MESSAGE_ID)}`)).body.rows.map((x: any) => x.id)).toEqual([id1]);
    expect((await dash("GET", "/api/log?q_type=subject&q=Al")).status).toBe(400); // no window
    const from = ago(86400_000), to = now();
    expect((await dash("GET", `/api/log?q_type=subject&q=Al&from=${from}&to=${to}`)).body.rows.map((x: any) => x.subject)).toEqual(["Alpha"]);
    expect((await dash("GET", "/api/log?direction=in")).body.rows).toHaveLength(0);
    expect((await dash("GET", "/api/log?direction=sideways")).status).toBe(400);
    expect((await dash("GET", "/api/log?attempt=bogus")).status).toBe(400);
    expect((await dash("GET", "/api/log?limit=0")).status).toBe(400);
    expect((await dash("GET", "/api/log?from=yesterday")).status).toBe(400);
  });

  it("log includes pre-admission rejections, separately filterable; keyset paging is stable across kinds", async () => {
    for (let i = 0; i < 3; i++) await sent({ subject: `S${i}` });
    const bad = await call(key, msg({ to: [] }));
    expect(bad.status).toBe(422);
    const rejected = await dash("GET", "/api/log?direction=rejected");
    expect(rejected.body.rows).toHaveLength(1);
    expect(rejected.body.rows[0]).toMatchObject({ kind: "rejection", direction: "rejected", state: ["attempt", "rejected"], app: "shop" });
    expect(rejected.body.rows[0].summary).toBeTruthy();
    const p1 = await dash("GET", "/api/log?limit=2");
    expect(p1.body.rows).toHaveLength(2);
    const p2 = await dash("GET", `/api/log?limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
    expect(p2.body.rows).toHaveLength(2);
    expect(p2.body.next_cursor).toBeNull();
    const ids = [...p1.body.rows, ...p2.body.rows].map((x: any) => x.id);
    expect(new Set(ids).size).toBe(4);
    // Rejected detail
    const rj = await dash("GET", `/api/rejections/${rejected.body.rows[0].id}`);
    expect(rj.status).toBe(200);
    expect(rj.body.rejection).toMatchObject({ reason: "validation_error", app: { name: "shop" }, ip: IP });
    expect(rj.body.rejection.key_prefix).toBeTruthy();
    expect((await dash("GET", "/api/rejections/rj_nope")).status).toBe(404);
    // Rejections are not matched by address search (they have no recipients).
    expect((await dash("GET", "/api/log?q=ann@example.org")).body.rows.every((x: any) => x.kind === "email")).toBe(true);
  });

  it("dashboard detail: recipients with evidence (Response + Events), body state, deliveries, key prefix", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/c", body_retention: true });
    const id = await sent({ to: ["ann@example.org", "bob@example.org"], html: "<p>hi</p>", headers: { "X-Thing": "1" }, tags: [{ name: "k", value: "v" }] }, { "Idempotency-Key": "idem-1" });
    await handleEvent(E, deferred("bob@example.org", "e-def"));
    await handleEvent(E, bounced("bob@example.org", "e-bounce"));
    const r = await dash("GET", `/api/emails/${id}`);
    expect(r.status).toBe(200);
    expect(r.body.email).toMatchObject({ id, app: { id: appId, name: "shop" }, subject: "Order 1", from: "Shop <orders@a.example.com>", tags: { k: "v" }, idempotency_key: "idem-1", cf_message_id: MESSAGE_ID, rfc_message_id: MESSAGE_ID, headers: { "X-Thing": "1" } });
    expect(r.body.email.key_prefix).toMatch(/^os_live_/);
    expect(r.body.attempt).toMatchObject({ state: "sent", cf_status: 200 });
    const bob = r.body.recipients.find((x: any) => x.address === "bob@example.org");
    expect(bob).toMatchObject({ status: "bounced_hard", terminal: true, submitted: true, reason: "550 5.1.1 User unknown" });
    expect(bob.evidence.map((e: any) => e.source)).toEqual(["Response", "Event", "Event"]);
    expect(bob.evidence[0]).toMatchObject({ status: "sent", detail: "HTTP 200" });
    expect(bob.submitted).toBe(true);
    expect(bob.evidence[2]).toMatchObject({ type: "cf.email.sending.message.bounced", status: "bounced", terminal: true, reason: "550 5.1.1 User unknown" });
    expect(r.body.body).toMatchObject({ state: "retained", html: "<p>hi</p>", text: "hi" });
    expect(r.body.deliveries).toHaveLength(4);
    expect(r.body.deliveries.every((x: any) => x.subject_id === id)).toBe(true);
    expect((await dash("GET", "/api/emails/em_nope")).status).toBe(404);
    // Body not retained
    await dash("PATCH", `/api/apps/${appId}`, { body_retention: false });
    const id2 = await sent();
    expect((await dash("GET", `/api/emails/${id2}`)).body.body.state).toBe("not_retained");
    // Expired body
    await E.DB.prepare("UPDATE attempts SET body_expires_at = ?2 WHERE id = ?1").bind(id, ago(1000)).run();
    expect((await dash("GET", `/api/emails/${id}`)).body.body).toMatchObject({ state: "expired", html: null });
  });

  it("GET /api/emails/{id} for apps: Resend shape, own emails only, last_event by rank, bodies only when retained", async () => {
    const id = await sent({ to: ["ann@example.org"], cc: ["bob@example.org"], reply_to: "help@a.example.com", html: "<b>x</b>" });
    const r = await call(key, undefined, {}, "GET", `/api/emails/${id}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ object: "email", id, from: "Shop <orders@a.example.com>", to: ["ann@example.org"], cc: ["bob@example.org"], bcc: [], reply_to: ["help@a.example.com"], subject: "Order 1", html: null, text: null, last_event: "sent", scheduled_at: null, ownsend: { status: "sent", cf_message_id: MESSAGE_ID } });
    expect(r.body.ownsend.recipients).toHaveLength(2);
    expect(r.body.ownsend.recipients[0]).toMatchObject({ address: "ann@example.org", field: "to", status: "sent", terminal: false });
    expect(r.body).not.toHaveProperty("ownsend.recipients.0.id");
    await handleEvent(E, deferred("bob@example.org", "d1"));
    expect((await call(key, undefined, {}, "GET", `/api/emails/${id}`)).body.last_event).toBe("delivery_delayed");
    await handleEvent(E, event({}, { eventId: "d2" }));
    expect((await call(key, undefined, {}, "GET", `/api/emails/${id}`)).body.last_event).toBe("delivered");
    await handleEvent(E, bounced("bob@example.org", "d3"));
    expect((await call(key, undefined, {}, "GET", `/api/emails/${id}`)).body.last_event).toBe("bounced");
    // Another app: 404, never 403.
    const other = await appWithKey({ name: "other" });
    expect((await call(other.key, undefined, {}, "GET", `/api/emails/${id}`)).status).toBe(404);
    expect((await call(null, undefined, {}, "GET", `/api/emails/${id}`)).status).toBe(401);
    // Retained bodies come back.
    await dash("PATCH", `/api/apps/${appId}`, { body_retention: true });
    const id2 = await sent({ html: "<b>x</b>" });
    const r2 = await call(key, undefined, {}, "GET", `/api/emails/${id2}`);
    expect(r2.body.html).toBe("<b>x</b>");
    expect(r2.body.text).toBe("hi");
  });

  it("lastEvent ranking ties resolve by most recent; accepted maps to nothing", () => {
    const mk = (status: any, rank: number, at: string | null) => ({ status, rank, last_event_at: at } as any);
    expect(lastEvent([mk("sent", 1, null), mk("bounced_hard", 6, "2026-01-01"), mk("failed", 6, "2026-02-01")])).toBe("failed");
    expect(lastEvent([mk("failed", 6, "2026-03-01"), mk("bounced_hard", 6, "2026-02-01")])).toBe("failed");
    expect(lastEvent([mk("bounced_hard", 6, "2026-03-01"), mk("failed", 6, "2026-02-01")])).toBe("bounced");
    expect(lastEvent([mk("accepted", 0, null)])).toBeNull();
    expect(lastEvent([mk("unknown", 2, null), mk("deferred", 2, "2026-02-01")])).toBe("delivery_delayed");
    expect(lastEvent([])).toBeNull();
  });
});

describe("review round 1: fixes pinned", () => {
  let hits: { url: string; headers: Headers; body: string }[];
  let answer: () => Response | Promise<Response>;
  const deliveries = (state?: string) => E.DB.prepare(`SELECT * FROM deliveries${state ? " WHERE state = ?1" : ""} ORDER BY created_at, id`).bind(...(state ? [state] : [])).all<any>().then((r) => r.results);
  beforeEach(async () => {
    hits = []; answer = () => new Response("ok", { status: 200 });
    onOther(async (input, init) => { hits.push({ url: String(input), headers: new Headers(init?.headers as HeadersInit), body: String(init?.body) }); return answer(); });
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
  });

  it("a queued delivery nobody owns any more (lost queue message, dead consumer) is swept by the outbox after 5 minutes", async () => {
    await sent();
    const [d] = await deliveries();
    expect(d.state).toBe("queued");
    expect(await outboxRun(E)).toBe(0);
    await E.DB.prepare("UPDATE deliveries SET updated_at = ?2, lease_until = ?3 WHERE id = ?1").bind(d.id, ago(6 * 60_000), ago(60_000)).run();
    expect(await outboxRun(E)).toBe(1);
    // A live lease protects it.
    await E.DB.prepare("UPDATE deliveries SET updated_at = ?2, lease_until = ?3 WHERE id = ?1").bind(d.id, ago(6 * 60_000), new Date(Date.now() + 60_000).toISOString()).run();
    expect(await outboxRun(E)).toBe(0);
  });

  it("a consumer that dies after claiming: the row is picked up again, delivered once more at most (at-least-once, stable event id)", async () => {
    await sent();
    const [d] = await deliveries();
    // Claim, then "die": lease held, nothing else written.
    await E.DB.prepare("UPDATE deliveries SET lease_until = ?2 WHERE id = ?1").bind(d.id, new Date(Date.now() + 120_000).toISOString()).run();
    expect((await deliverWebhook(E, d.id)).outcome).toBe("skipped");
    await E.DB.prepare("UPDATE deliveries SET lease_until = ?2, updated_at = ?2 WHERE id = ?1").bind(d.id, ago(6 * 60_000)).run();
    expect(await outboxRun(E)).toBe(1);
    expect((await deliverWebhook(E, d.id)).outcome).toBe("delivered");
    expect(hits[0].headers.get("Ownsend-Event-Id")).toBe(d.event_id);
  });

  it("no live signing secret → the delivery dies unsigned-nothing-sent", async () => {
    await sent();
    const [d] = await deliveries();
    await E.DB.prepare("DELETE FROM webhook_secrets WHERE app_id = ?1").bind(appId).run();
    const r = await deliverWebhook(E, d.id);
    expect(r).toMatchObject({ outcome: "dead", error: "no live signing secret" });
    expect(hits).toHaveLength(0);
  });

  it("replay: allowed again once the earlier replay finished; refused while the source itself is in flight", async () => {
    await sent();
    const [d] = await deliveries();
    expect((await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`)).status).toBe(409);
    await deliverWebhook(E, d.id);
    const r1 = await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`);
    expect(r1.status).toBe(201);
    await deliverWebhook(E, r1.body.delivery.id);
    const r2 = await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`);
    expect(r2.status).toBe(201);
    expect(r2.body.delivery.replay_of).toBe(d.id);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM deliveries WHERE event_id = ?1").bind(d.event_id).first<any>()).n).toBe(3);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'delivery.replay'").first<any>()).n).toBe(2);
    // Two originals for one event id are impossible.
    await expect(E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, endpoint_url, state, attempts, deadline_at, replay_of, created_at, updated_at) VALUES ('dl_dup', ?1, ?2, 'email.sent', 'em_x', 'https://x', 'pending', 0, ?3, '', ?3, ?3)").bind(appId, d.event_id, now()).run()).rejects.toThrow(/UNIQUE/);
  });

  it("a refused send notifies email.failed for every charged recipient; an unanswered send notifies email.unknown", async () => {
    cfPlan({ errors: [{ code: 10202, message: "no" }], status: 400 });
    expect((await call(key, msg({ to: ["ann@example.org", "bob@example.org"] }))).status).toBeGreaterThanOrEqual(400);
    let d = await deliveries();
    expect(d.map((x) => x.event_type)).toEqual(["email.failed", "email.failed"]);
    expect(JSON.parse(d[0].payload_json).data.recipient).toMatchObject({ status: "failed", terminal: true });
    expect(d[0].state).toBe("queued");
    resetFake();
    onOther(async () => new Response("ok"));
    cfPlan({ raw: "{\"success\":true,\"result\":{}}" });
    const r = await call(key, msg({ subject: "U" }));
    expect(r.status).toBe(202);
    d = await deliveries();
    expect(d.map((x) => x.event_type).sort()).toEqual(["email.failed", "email.failed", "email.unknown"]);
  });

  it("an event that arrived before Batch C (orphan → attached) produces its webhook, not only email.sent", async () => {
    await handleEvent(E, bounced("ann@example.org", "evt-early"));
    const id = await sent();
    expect((await recipient(id)).status).toBe("bounced_hard");
    const d = await deliveries();
    expect(d.map((x) => x.event_type).sort()).toEqual(["email.bounced", "email.sent"]);
    expect(JSON.parse(d.find((x) => x.event_type === "email.bounced")!.payload_json).data.recipient).toMatchObject({ address: "ann@example.org", status: "bounced_hard", reason: "550 5.1.1 User unknown" });
  });

  it("a stored complaint the consumer could not apply (lost guard) is re-applied by reconciliation even though the recipient was terminal", async () => {
    const id = await sent();
    await handleEvent(E, event());
    await handleEvent(E, complained());
    // Undo the apply, keep the stored events: what a lost guard leaves behind.
    await E.DB.prepare("UPDATE recipients SET status = 'delivered', rank = 5, terminal = 1 WHERE attempt_id = ?1").bind(id).run();
    await E.DB.prepare("UPDATE events SET applied_at = NULL WHERE id = 'evt-compl-1'").run();
    await E.DB.prepare("DELETE FROM deliveries WHERE event_type = 'email.complained'").run();
    await reconcile(E);
    expect((await recipient(id))).toMatchObject({ status: "complained", rank: 7 });
    expect((await deliveries()).map((x) => x.event_type)).toContain("email.complained");
  });

  it("the message id is written before Batch C: a failing batch cannot orphan later events for good", async () => {
    const orig = E.DB.batch.bind(E.DB);
    let failed = false;
    (E.DB as any).batch = async (stmts: D1PreparedStatement[]) => { if (!failed && stmts.length > 4) { failed = true; throw new Error("D1 hiccup"); } return orig(stmts); };
    let r;
    try { r = await call(key, msg()); } finally { (E.DB as any).batch = orig; }
    expect(r.status).toBe(500);
    const a = await E.DB.prepare("SELECT state, cf_message_id FROM attempts ORDER BY created_at DESC LIMIT 1").first<any>();
    expect(a).toMatchObject({ state: "accepted", cf_message_id: MESSAGE_ID });
    // Reconciliation finishes it as unknown; a later event still finds the attempt.
    await E.DB.prepare("UPDATE attempts SET created_at = ?1").bind(ago(3 * 60_000)).run();
    await reconcile(E);
    expect((await E.DB.prepare("SELECT state FROM attempts").first<any>()).state).toBe("unknown");
    const ev = await handleEvent(E, event());
    expect(ev).toMatchObject({ attached: true, applied: true });
  });

  it("reconciliation evidence appears in the detail trail as source Reconciliation; the lag metric ignores attempts without a message id", async () => {
    const id = await sent();
    onOther(async () => Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [{ datetime: "2026-12-06T03:00:00Z", status: "delivered", to: "ann@example.org", errorCause: null, errorDetail: null, isLastEvent: 1 }] }] } } }));
    await E.DB.prepare("UPDATE recipients SET next_check_at = ?2 WHERE attempt_id = ?1").bind(id, ago(1000)).run();
    await reconcile(E);
    const det = await dash("GET", `/api/emails/${id}`);
    const ev = det.body.recipients[0].evidence;
    expect(ev.map((e: any) => e.source)).toEqual(["Response", "Reconciliation"]);
    expect(ev[1]).toMatchObject({ status: "delivered", event_at: "2026-12-06T03:00:00.000Z" });
    // Re-running reconciliation does not re-apply its own evidence rows.
    expect((await reconcile(E)).applied).toBe(0);
    await E.DB.prepare("UPDATE attempts SET cf_message_id = NULL").run();
    await E.DB.prepare("UPDATE recipients SET terminal = 0, created_at = ?1").bind(ago(60 * 60_000)).run();
    expect((await reconcile(E)).lag_ms).toBeNull();
  });

  it("log: awaiting/stale outcome filters, app=none for rejections without an app, list caps, rejection id search honours the window", async () => {
    const id = await sent({ to: ["ann@example.org", "bob@example.org"] });
    await handleEvent(E, event());
    await E.DB.prepare("UPDATE recipients SET stale = 1 WHERE attempt_id = ?1 AND address_norm = 'bob@example.org'").bind(id).run();
    expect((await dash("GET", "/api/log?recipient_outcome=awaiting")).body.rows.map((x: any) => x.id)).toEqual([id]);
    expect((await dash("GET", "/api/log?recipient_outcome=stale")).body.rows.map((x: any) => x.id)).toEqual([id]);
    await E.DB.prepare("UPDATE recipients SET terminal = 1, stale = 0 WHERE attempt_id = ?1").bind(id).run();
    expect((await dash("GET", "/api/log?recipient_outcome=awaiting,stale")).body.rows).toHaveLength(0);
    expect((await dash("GET", "/api/log?recipient_outcome=delivered")).body.rows).toHaveLength(1);
    await call("os_live_nope_000000000000000000000000", msg());
    await call(key, msg({ to: [] }));
    expect((await dash("GET", "/api/log?app=none")).body.rows.map((x: any) => x.kind)).toEqual(["rejection"]);
    expect((await dash("GET", "/api/log?app=none")).body.rows[0].app).toBeNull();
    expect((await dash("GET", `/api/log?app=${appId}`)).body.rows.map((x: any) => x.kind).sort()).toEqual(["email", "rejection"]);
    expect((await dash("GET", `/api/log?app=none,${appId}&direction=rejected`)).body.rows).toHaveLength(2);
    expect((await dash("GET", `/api/log?app=${Array.from({ length: 21 }, (_, i) => "a" + i).join(",")}`)).status).toBe(400);
    expect((await dash("GET", `/api/log?attempt=${Array.from({ length: 21 }, () => "sent").join(",")}`)).status).toBe(400);
    const rj = (await dash("GET", "/api/log?direction=rejected")).body.rows[0];
    expect((await dash("GET", `/api/log?q=${rj.id}&to=${ago(60_000)}`)).body.rows).toHaveLength(0);
    expect((await dash("GET", `/api/log?q=${rj.id}`)).body.rows).toHaveLength(1);
  });

  it("detail: failed and unknown attempts show their response evidence; nobody is 'submitted' without a queued/delivered answer", async () => {
    cfPlan({ errors: [{ code: 10202, message: "no" }], status: 400 });
    await call(key, msg());
    const failedId = (await E.DB.prepare("SELECT id FROM attempts WHERE state = 'failed'").first<any>()).id;
    const f = (await dash("GET", `/api/emails/${failedId}`)).body.recipients[0];
    expect(f.submitted).toBe(false);
    expect(f.evidence[0]).toMatchObject({ source: "Response", status: "refused", detail: "HTTP 400 10202" });
    resetFake(); onOther(async () => new Response("ok"));
    cfPlan({ raw: "{\"success\":true,\"result\":{}}" });
    const u = (await call(key, msg({ subject: "U" }))).body.id;
    const ur = (await dash("GET", `/api/emails/${u}`)).body.recipients[0];
    expect(ur.submitted).toBe(false);
    expect(ur.evidence[0]).toMatchObject({ source: "Response", status: "no answer" });
    resetFake(); onOther(async () => new Response("ok"));
    cfPlan({ result: { queued: ["ann@example.org"], delivered: [], permanent_bounces: ["bob@example.org"] } });
    const p = (await call(key, msg({ subject: "P", to: ["ann@example.org", "bob@example.org", "cat@example.org"] }))).body.id;
    const recs = (await dash("GET", `/api/emails/${p}`)).body.recipients;
    expect(recs.map((r: any) => [r.address, r.submitted, r.evidence[0].status])).toEqual([["ann@example.org", true, "sent"], ["bob@example.org", false, "bounced_hard"], ["cat@example.org", false, "not named"]]);
  });

  it("truncated payloads stay valid JSON and keep the bounce classification", async () => {
    const id = await sent();
    const big = bounced("ann@example.org", "evt-huge");
    (big.payload as any).bounce.reason = "x".repeat(40_000);
    expect((await handleEvent(E, big)).applied).toBe(true);
    const ev = await E.DB.prepare("SELECT payload_json, payload_truncated FROM events WHERE id = 'evt-huge'").first<any>();
    expect(ev.payload_truncated).toBe(1);
    expect(JSON.parse(ev.payload_json).bounce.type).toBe("hard");
    expect((await recipient(id)).status).toBe("bounced_hard");
    const soft = deferred("ann@example.org", "evt-huge-soft", new Date(Date.now() + 1000).toISOString());
    (soft.payload as any).bounce.reason = "y".repeat(40_000);
    (soft.payload as any).terminal = undefined;
    soft.type = "cf.email.sending.message.bounced";
    await E.DB.prepare("UPDATE recipients SET status = 'sent', rank = 1, terminal = 0, last_event_at = NULL WHERE attempt_id = ?1").bind(id).run();
    await handleEvent(E, soft);
    expect((await recipient(id)).status).toBe("bounced_soft");
  });

  it("GET /api/emails/{id} carries ownsend.reason and no owner-only fields", async () => {
    const id = await sent();
    const r = (await call(key, undefined, {}, "GET", `/api/emails/${id}`)).body;
    expect(Object.keys(r).sort()).toEqual(["bcc", "cc", "created_at", "from", "html", "id", "last_event", "object", "ownsend", "reply_to", "scheduled_at", "subject", "text", "to"]);
    expect(Object.keys(r.ownsend).sort()).toEqual(["cf_message_id", "reason", "recipients", "rfc_message_id", "status"]);
  });
});

describe("verification round: fixes pinned", () => {
  const deliveries = () => E.DB.prepare("SELECT * FROM deliveries ORDER BY created_at, id").all<any>().then((r) => r.results);
  beforeEach(async () => {
    onOther(async () => new Response("ok"));
    await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/courier" });
  });

  it("same-millisecond replay of an event id with a different body changes nothing (run token, not received_at)", async () => {
    const id = await sent();
    const realNow = Date.now;
    const frozen = realNow();
    Date.now = () => frozen;
    try {
      await handleEvent(E, event());
      const before = await recipient(id);
      const dels = (await deliveries()).length;
      const r = await handleEvent(E, bounced("ann@example.org", "0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f"));
      expect(r.stored).toBe(false);
      expect(await recipient(id)).toEqual(before);
      expect((await deliveries()).length).toBe(dels);
    } finally { Date.now = realNow; }
  });

  it("Batch C never overwrites an event applied in the message-id window; no stale email.sent after email.bounced", async () => {
    const orig = E.DB.batch.bind(E.DB);
    let injected = false;
    (E.DB as any).batch = async (stmts: D1PreparedStatement[]) => {
      if (!injected && stmts.length > 4) { injected = true; await handleEvent(E, bounced("ann@example.org", "evt-window")); }
      return orig(stmts);
    };
    let id: string;
    try { id = await sent(); } finally { (E.DB as any).batch = orig; }
    expect((await recipient(id))).toMatchObject({ status: "bounced_hard", terminal: 1 });
    const types = (await deliveries()).map((d) => d.event_type);
    expect(types).toEqual(["email.bounced"]);
    expect((await E.DB.prepare("SELECT applied_at FROM events WHERE id = 'evt-window'").first<any>()).applied_at).toBeTruthy();
  });

  it("events are marked seen once the transition function saw them; applyAttachedEvents is idempotent and ignores reconciliation rows", async () => {
    const id = await sent();
    await handleEvent(E, deferred("ann@example.org", "d-1", new Date(Date.now() + 1000).toISOString()));
    const ev = await E.DB.prepare("SELECT applied_at FROM events WHERE id = 'd-1'").first<any>();
    expect(ev.applied_at).toBeTruthy();
    // An older non-terminal event: ignored, but seen.
    await handleEvent(E, deferred("ann@example.org", "d-old", "2026-12-06T00:00:00.000Z"));
    expect((await E.DB.prepare("SELECT applied_at FROM events WHERE id = 'd-old'").first<any>()).applied_at).toBeTruthy();
    const snap = await recipient(id);
    expect(await applyAttachedEvents(E, id)).toBe(0);
    expect(await recipient(id)).toEqual(snap);
    // An unseen event of a type nobody maps is seen once and never a candidate again.
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, event_at, received_at, attempt_id, recipient_id) VALUES ('odd', ?1, 'ann@example.org', 'cf.email.sending.message.queued', ?2, ?2, ?3, ?4)").bind(MESSAGE_ID, now(), id, snap.id).run();
    const r1 = await reconcile(E);
    expect(r1).toBeTruthy();
    expect((await E.DB.prepare("SELECT applied_at FROM events WHERE id = 'odd'").first<any>()).applied_at).toBeTruthy();
    expect(await recipient(id)).toMatchObject({ status: "deferred" });
    // A terminal event older than the response evidence is still healed (apply() takes terminal evidence regardless of time).
    await E.DB.prepare("UPDATE recipients SET status = 'sent', rank = 1, terminal = 0, last_event_at = ?2 WHERE attempt_id = ?1").bind(id, now()).run();
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, payload_json, event_at, received_at, attempt_id, recipient_id) VALUES ('old-bounce', ?1, 'ann@example.org', 'cf.email.sending.message.bounced', 1, ?5, '2026-12-06T00:00:00.000Z', ?2, ?3, ?4)").bind(MESSAGE_ID, now(), id, snap.id, JSON.stringify({ bounce: { type: "hard", reason: "gone" } })).run();
    await reconcile(E);
    expect(await recipient(id)).toMatchObject({ status: "bounced_hard", reason: "gone" });
    expect((await deliveries()).map((d) => d.event_type)).toContain("email.bounced");
  });

  it("a guard distinguishes statuses of equal rank (deferred vs unknown)", async () => {
    const id = await sent();
    const rc = await recipient(id);
    // Pretend the row moved deferred → unknown with the same rank and time; a stale write computed from `deferred` must not land.
    await E.DB.prepare("UPDATE recipients SET status = 'unknown', rank = 2, last_event_at = ?2 WHERE id = ?1").bind(rc.id, "2026-12-06T01:00:00.000Z").run();
    const { recipientUpdate } = await import("../src/send/send");
    const st = { status: "delivered" as const, terminal: true, rank: 5, last_event_at: now(), stale: false, reason: null, next_check_at: null };
    expect((await recipientUpdate(E, rc.id, st, now(), { status: "deferred", rank: 2, last_event_at: "2026-12-06T01:00:00.000Z" }).run()).meta.changes).toBe(0);
    expect((await recipientUpdate(E, rc.id, st, now(), { status: "unknown", rank: 2, last_event_at: "2026-12-06T01:00:00.000Z" }).run()).meta.changes).toBe(1);
  });

  it("reconcile (a) notifies email.unknown for recipients it gives up on, once", async () => {
    const id = await sent();
    await E.DB.prepare("UPDATE attempts SET state = 'accepted', created_at = ?2, cf_message_id = NULL WHERE id = ?1").bind(id, ago(3 * 60_000)).run();
    await E.DB.prepare("UPDATE recipients SET status = 'accepted', rank = 0, last_event_at = NULL WHERE attempt_id = ?1").bind(id).run();
    await E.DB.prepare("DELETE FROM deliveries").run();
    await reconcile(E);
    await reconcile(E);
    const d = await deliveries();
    expect(d.map((x) => x.event_type)).toEqual(["email.unknown"]);
    expect(JSON.parse(d[0].payload_json).data.recipient).toMatchObject({ status: "unknown", terminal: false });
    expect((await recipient(id)).last_event_at).toBeTruthy();
  });

  it("storedPayload is bounded whatever the shape; suppressed-at-send recipients keep their Response evidence; state filter capped", async () => {
    const { storedPayload } = await import("../src/events");
    const wide: Record<string, unknown> = { eventId: "e", messageId: "m", recipient: "r", terminal: true, bounce: { type: "soft", reason: "x".repeat(3000) }, delivery: {} };
    for (let i = 0; i < 32; i++) (wide.delivery as any)["k" + i] = "y".repeat(3000);
    for (let i = 0; i < 40; i++) wide["junk" + i] = { deep: { deeper: "z".repeat(3000) } };
    const out = storedPayload(wide);
    expect(out.truncated).toBe(1);
    expect(out.json.length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(out.json).bounce.type).toBe("soft");
    cfPlan({ result: { queued: ["ann@example.org"], suppressed_recipients: ["bob@example.org"] } });
    const id = await sent({ subject: "S", to: ["ann@example.org", "bob@example.org"] });
    const recs = (await dash("GET", `/api/emails/${id}`)).body.recipients;
    expect(recs.find((r: any) => r.address === "bob@example.org").evidence[0]).toMatchObject({ source: "Response", status: "suppressed" });
    expect((await dash("GET", `/api/apps/${appId}/deliveries?state=dead,dead,dead,dead,dead,dead`)).status).toBe(400);
  });
});

