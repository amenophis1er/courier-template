import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { E, call, connect, appWithKey, msg, resetFake, cfPlan } from "./send";
import { dash, resetDb, seedDomain } from "./dash";
import { handleEvent, SEEN_COALESCE_MS } from "../src/events";
import { silentSince } from "../src/domains";
import { RUNNERS } from "../src/jobs/scheduled";

/**
 * "No delivery events" for a domain whose last sends were close together. The domain's last-event time is written at most once a
 * minute, so the event of the second of two close sends does not move it: the alert must not read that as silence.
 */
const T0 = Date.parse("2026-03-02T10:00:00.000Z");
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const HOURS = 3_600_000;
let key: string;

async function send(messageId: string) {
  cfPlan({ result: { message_id: messageId } });
  const r = await call(key, msg({ subject: messageId })); // its own subject: the same message twice is answered as one send
  if (r.status !== 200 || r.body.message_id !== messageId) throw new Error(`send ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const delivered = async (messageId: string, eventId: string) => expect(await handleEvent(E, {
  type: "cf.email.sending.message.delivered",
  source: { type: "email.sending", zoneId: "zone1", domain: "a.example.com" },
  payload: { eventId, messageId, sender: "orders@a.example.com", recipient: "ann@example.org", subject: "Order 1", terminal: true, delivery: { status: "delivered", provider: "gmail", deliveryTimeMs: 1234 } },
  metadata: { accountId: "acct", eventSubscriptionId: "sub1", eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
})).toMatchObject({ stored: true, attached: true });
const domain = () => E.DB.prepare("SELECT * FROM domains WHERE id = 'dom_a'").first<any>();
const silent = async () => silentSince(E, await domain());
/** The 15-minute job, then the alerts of this kind that are open. */
async function alertsAfterSync() {
  await RUNNERS.sync(E, { name: "sync", token: "t", until: "", stopAt: Date.now() + 60_000 });
  return (await dash("GET", "/api/alerts")).body.alerts.filter((a: any) => a.kind === "events_silent").map((a: any) => a.detail.last_send_at);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  await resetDb(); await E.KV.delete("token:v1"); resetFake(); await connect(); await seedDomain("dom_a", "a.example.com");
  key = (await appWithKey()).key;
});
afterEach(() => { vi.useRealTimers(); });

describe("the silence check, when a domain's last two sends are under a minute apart", () => {
  it("is not silent when the second send's event arrived, though the stored time did not move", async () => {
    await send("<one@a.example.com>");
    at(13_000); await delivered("<one@a.example.com>", "ev-1");
    at(23_000); await send("<two@a.example.com>");
    at(33_000); await delivered("<two@a.example.com>", "ev-2");
    // The case this is about: the stored time is the first event's, older than the second send.
    expect((await domain()).events_last_seen_at).toBe(iso(13_000));
    at(2 * HOURS);
    expect(await silent()).toBeNull();
    expect((await dash("GET", "/api/domains/dom_a")).body.events.silent).toBe(false);
    expect(await alertsAfterSync()).toEqual([]);
  });

  it("is silent when the second send got no event", async () => {
    await send("<one@a.example.com>");
    at(13_000); await delivered("<one@a.example.com>", "ev-1");
    at(23_000); await send("<two@a.example.com>");
    at(2 * HOURS);
    expect(await silent()).toBe(iso(23_000));
    expect(await alertsAfterSync()).toEqual([iso(23_000)]);
  });

  it("does not count an event that arrived before the second send", async () => {
    await send("<one@a.example.com>");
    at(13_000); await delivered("<one@a.example.com>", "ev-1");
    at(20_000); await delivered("<one@a.example.com>", "ev-1b"); // within the minute: stored, the time not moved
    at(23_000); await send("<two@a.example.com>");
    at(2 * HOURS);
    expect(await silent()).toBe(iso(23_000));
  });

  it("does not count what reconciliation wrote down itself: that is not an event from Cloudflare", async () => {
    await send("<one@a.example.com>");
    at(13_000); await delivered("<one@a.example.com>", "ev-1");
    at(23_000); const two = await send("<two@a.example.com>");
    const rc = await E.DB.prepare("SELECT id, address_norm FROM recipients WHERE attempt_id = ?1").bind(two).first<any>();
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, event_at, received_at, attempt_id, recipient_id) VALUES ('rec_1', '<two@a.example.com>', ?1, 'reconciliation.delivered', 1, ?2, ?2, ?3, ?4)")
      .bind(rc.address_norm, iso(40_000), two, rc.id).run();
    at(2 * HOURS);
    expect(await silent()).toBe(iso(23_000));
  });
});

describe("the silence check, otherwise", () => {
  it("is silent when the last event is older than the window before the send, whatever the events table holds", async () => {
    await send("<one@a.example.com>");
    at(13_000); await delivered("<one@a.example.com>", "ev-1");
    at(13_000 + SEEN_COALESCE_MS + 1_000); await send("<two@a.example.com>");
    at(2 * HOURS);
    expect(await silent()).toBe(iso(13_000 + SEEN_COALESCE_MS + 1_000));
  });

  it("is not silent when the event of a later send moved the stored time", async () => {
    await send("<one@a.example.com>");
    at(13_000); await delivered("<one@a.example.com>", "ev-1");
    at(5 * 60_000); await send("<two@a.example.com>");
    at(5 * 60_000 + 9_000); await delivered("<two@a.example.com>", "ev-2");
    expect((await domain()).events_last_seen_at).toBe(iso(5 * 60_000 + 9_000));
    at(2 * HOURS);
    expect(await silent()).toBeNull();
  });
});
