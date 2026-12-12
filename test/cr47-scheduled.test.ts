import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, appWithKey, call, calls, msg } from "./send";
import { dispatchQueued, reconcileQueued, failQueued, SCHEDULE_AHEAD_MS } from "../src/send/queued";
import { retention, sweepJobAttachments } from "../src/jobs/retention";
import { jobAttachmentsKey } from "../src/send/send";
import { parseWhen } from "../src/send/when";
import { scheduledAt } from "../src/send/request";

/** scheduled sends (scheduled_at, PATCH /emails/:id, POST /emails/:id/cancel), as on Resend. */
let key: string;
let appId: string;
type Msg = { id: string; delay?: number };
let enqueued: Msg[] = [];
const realSendBatch = E.JOBS.sendBatch.bind(E.JOBS);
const send = (over: Record<string, unknown> = {}, headers: Record<string, string> = {}) => call(key, msg(over), headers);
const get = (id: string, k = key) => call(k, undefined, {}, "GET", `/api/emails/${id}`);
const patch = (id: string, body: unknown, k = key) => call(k, body, {}, "PATCH", `/api/emails/${id}`);
const cancel = (id: string, k = key) => call(k, undefined, {}, "POST", `/api/emails/${id}/cancel`);
const row = (id: string) => E.DB.prepare("SELECT state, reason, queued_at, scheduled_at, canceled_at, dispatched_at FROM attempts WHERE id = ?1").bind(id).first<any>();
const job = (id: string) => E.DB.prepare("SELECT payload_json FROM send_jobs WHERE attempt_id = ?1").bind(id).first<string>("payload_json");
const used = async () => (await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")) ?? 0;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
/** Make an email due now, as if its time had come. */
const comeDue = (id: string) => E.DB.prepare("UPDATE attempts SET queued_at = ?2, scheduled_at = ?2 WHERE id = ?1").bind(id, at(-1000)).run();

afterEach(() => { (E.JOBS as any).sendBatch = realSendBatch; });
beforeEach(async () => {
  enqueued = [];
  (E.JOBS as any).sendBatch = async (msgs: { body: { attempt_id: string }; delaySeconds?: number }[]) => { for (const m of msgs) enqueued.push({ id: m.body.attempt_id, ...(m.delaySeconds !== undefined ? { delay: m.delaySeconds } : {}) }); };
  await E.DB.prepare("UPDATE settings SET kill_switch = 0 WHERE id = 1").run();
  await resetDb(); resetFake(); await connect();
  await seedDomain("dom_a", "a.example.com");
  ({ app: { id: appId }, key } = await appWithKey({ patch: { daily_budget_recipients: 100 } }));
});

describe("scheduled_at: what Ownsend reads", () => {
  const now = new Date("2026-12-10T14:00:00Z"); // a Thursday
  it.each([
    ["2026-12-11T11:52:01.858Z", "2026-12-11T11:52:01.858Z"],
    ["2026-12-11T13:52+02:00", "2026-12-11T11:52:00.000Z"],
    ["2026-12-11 11:52", "2026-12-11T11:52:00.000Z"],
    ["in 1 min", "2026-12-10T14:01:00.000Z"],
    ["in 1 hour 30 minutes", "2026-12-10T15:30:00.000Z"],
    ["in 1h30m", "2026-12-10T15:30:00.000Z"],
    ["in an hour", "2026-12-10T15:00:00.000Z"],
    ["90 seconds from now", "2026-12-10T14:01:30.000Z"],
    ["now", "2026-12-10T14:00:00.000Z"],
    ["tomorrow at 9am", "2026-12-11T09:00:00.000Z"],
    ["Tomorrow at 9 AM", "2026-12-11T09:00:00.000Z"],
    ["today at 17:30", "2026-12-10T17:30:00.000Z"],
    ["Friday at 3pm ET", "2026-12-11T20:00:00.000Z"], // EST in December: UTC−5
    ["thursday 9am", "2026-12-17T09:00:00.000Z"], // today's 9am has passed: next week
    ["next thursday 08:00 Europe/Paris", "2026-12-17T07:00:00.000Z"],
    ["at noon", "2026-12-11T12:00:00.000Z"], // passed today: tomorrow
    ["tomorrow 9:30 pm utc+2", "2026-12-11T19:30:00.000Z"],
  ])("%s", (input, want) => expect(parseWhen(input, now)?.toISOString()).toBe(want));

  it("reads a zone's daylight time on the day asked for", () => {
    expect(parseWhen("tomorrow at 9am ET", new Date("2026-07-01T12:00:00Z"))?.toISOString()).toBe("2026-07-02T13:00:00.000Z"); // EDT: UTC−4
    expect(parseWhen("tomorrow at 9am PT", new Date("2026-01-01T12:00:00Z"))?.toISOString()).toBe("2026-01-02T17:00:00.000Z"); // PST: UTC−8
  });

  it.each(["blah", "in 5 bananas", "tomorrow at 9", "2026-02-30", "at 25:00", "july 4", "tomorrow at 9am Mars/Base", "", "2026-12-11T12:00+99:99", "in 999999999999999999999 weeks"])("refuses %j", (input) => {
    expect(parseWhen(input, now)).toBeNull();
  });

  it("refuses a local time a daylight-saving change skips or repeats, rather than guess; the hours around it are fine", () => {
    expect(parseWhen("tomorrow at 2:30am ET", new Date("2026-03-07T14:00:00Z"))).toBeNull(); // 02:00 → 03:00 on 8 March
    expect(parseWhen("tomorrow at 1:30am ET", new Date("2026-10-31T14:00:00Z"))).toBeNull(); // 01:00–02:00 twice on 1 November
    expect(parseWhen("tomorrow at 3:30am ET", new Date("2026-03-07T14:00:00Z"))?.toISOString()).toBe("2026-03-08T07:30:00.000Z");
    expect(parseWhen("tomorrow at 2:30am ET", new Date("2026-10-31T14:00:00Z"))?.toISOString()).toBe("2026-11-01T07:30:00.000Z");
    expect(() => scheduledAt("in 999999999999999999999 weeks", now)).toThrow(/could not be read/);
  });

  it("refuses the past and more than 30 days ahead; within a minute past is now", () => {
    expect(() => scheduledAt("2026-12-10T13:58:00Z", now)).toThrow(/is in the past/);
    expect(scheduledAt("2026-12-10T13:59:30Z", now)).toBe(now.toISOString());
    expect(scheduledAt("in 30 days", now)).toBe("2027-01-09T14:00:00.000Z");
    expect(() => scheduledAt("in 31 days", now)).toThrow(/more than 30 days ahead/);
    expect(() => scheduledAt("someday", now)).toThrow(/could not be read: "someday"/);
    expect(() => scheduledAt(42, now)).toThrow(/must be an ISO 8601 date/);
    expect(scheduledAt(null, now)).toBeNull();
  });
});

describe("POST /api/emails with scheduled_at", () => {
  it("admits and charges now, sends nothing, and reads scheduled; the queue takes it only when it comes due", async () => {
    const r = await send({ scheduled_at: "in 1 hour" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const id = r.body.id;
    expect(calls).toHaveLength(0);
    expect(enqueued).toEqual([]); // an hour away: reconciliation enqueues it later
    expect(await used()).toBe(1);
    const a = await row(id);
    expect(a).toMatchObject({ state: "accepted", queued_at: a.scheduled_at, dispatched_at: null });
    expect((await get(id)).body).toMatchObject({ last_event: "scheduled", scheduled_at: a.scheduled_at, courier: { status: "accepted" } });
    // A message that arrives before it is due sends nothing and claims nothing.
    expect(await dispatchQueued(E, id)).toBe("skipped");
    expect(await row(id)).toMatchObject({ dispatched_at: null });
    expect(await job(id)).not.toBeNull();
    // Reconciliation puts it on the queue once it is within the window, delayed to its time.
    await E.DB.prepare("UPDATE attempts SET queued_at = ?2, scheduled_at = ?2 WHERE id = ?1").bind(id, at(3 * 60_000)).run();
    expect(await reconcileQueued(E)).toMatchObject({ scheduled: 1 });
    expect(enqueued).toEqual([{ id, delay: expect.any(Number) }]);
    expect(enqueued[0].delay).toBeGreaterThan(170);
    expect(enqueued[0].delay).toBeLessThanOrEqual(180);
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(await job(id)).toBeNull();
    expect((await get(id)).body).toMatchObject({ last_event: "sent", courier: { status: "sent" } });
  });

  it("due within the window: on the queue at once, delayed to its time; outside it, not", async () => {
    const soon = (await send({ scheduled_at: "in 2 min", subject: "soon" })).body.id;
    expect(enqueued).toEqual([{ id: soon, delay: expect.any(Number) }]);
    expect(enqueued[0].delay).toBeGreaterThan(110);
    enqueued = [];
    await send({ scheduled_at: at(SCHEDULE_AHEAD_MS + 60_000), subject: "later" });
    expect(enqueued).toEqual([]);
    // "now" goes at once, without a delay.
    const now = (await send({ scheduled_at: "now", subject: "now" })).body.id;
    expect(enqueued).toEqual([{ id: now }]);
  });

  it("refuses an unreadable or out-of-range time, charging nothing", async () => {
    for (const v of ["someday", "in 45 days", "2020-01-01T00:00:00Z"]) {
      const r = await send({ scheduled_at: v });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ name: "validation_error", message: expect.stringMatching(/^scheduled_at /) });
    }
    expect(await used()).toBe(0);
  });

  it("an Idempotency-Key replays the id while it waits", async () => {
    const a = await send({ scheduled_at: "in 1 hour" }, { "Idempotency-Key": "s-1" });
    const b = await send({ scheduled_at: "in 1 hour" }, { "Idempotency-Key": "s-1" });
    expect(b.body.id).toBe(a.body.id);
    expect(await used()).toBe(1);
  });

  it("attachments wait in R2, not in the row, go out with the email, and are deleted after", async () => {
    const id = (await send({ scheduled_at: "in 1 hour", attachments: [{ filename: "invoice.txt", content: btoa("paid") }] })).body.id;
    expect(await job(id)).not.toContain(btoa("paid"));
    expect(JSON.parse((await job(id))!)).toMatchObject({ attachments: true, parsed: { attachments: [] } });
    expect(await E.R2.get(jobAttachmentsKey(id))).not.toBeNull();
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("sent");
    expect(calls[0].body.attachments).toEqual([expect.objectContaining({ filename: "invoice.txt", content: btoa("paid") })]);
    expect(await E.R2.get(jobAttachmentsKey(id))).toBeNull();
  });

  it("attachments gone when it is due: failed and refunded, never sent without them", async () => {
    const id = (await send({ scheduled_at: "in 1 hour", attachments: [{ filename: "a.txt", content: btoa("x") }] })).body.id;
    await E.R2.delete(jobAttachmentsKey(id));
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("failed");
    expect(calls).toHaveLength(0);
    expect(await row(id)).toMatchObject({ state: "failed", reason: "attachments_missing" });
    expect(await used()).toBe(0);
  });

  it("the gates are checked again when it is due: sending switched off fails it, refunded", async () => {
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    await E.DB.prepare("UPDATE settings SET kill_switch = 1 WHERE id = 1").run();
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("failed");
    expect(calls).toHaveLength(0);
    expect(await used()).toBe(0);
  });

  it("a scheduled email in a batch is released to its time; the others go at once", async () => {
    const r = await call(key, [msg({ subject: "now" }), msg({ subject: "later", scheduled_at: "in 1 hour" })], {}, "POST", "/api/emails/batch");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const [now, later] = r.body.data.map((d: { id: string }) => d.id);
    expect(enqueued).toEqual([{ id: now }]);
    const l = await row(later);
    expect(l.queued_at).toBe(l.scheduled_at);
    expect((await get(later)).body.last_event).toBe("scheduled");
  });
});

describe("what keeps a scheduled email, and what cleans up after it", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("a retry with its Idempotency-Key replays the id even once its absolute time has passed", async () => {
    const when = at(2 * 60_000);
    const a = await send({ scheduled_at: when }, { "Idempotency-Key": "abs-1" });
    expect(a.status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const b = await send({ scheduled_at: when }, { "Idempotency-Key": "abs-1" });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    // Without the key's memory the same time is refused as past.
    expect((await send({ scheduled_at: when, subject: "other" })).status).toBe(422);
  });

  it("time in words is read after the key's lookup too: a retry replays even when the words now mean another time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T03:55:00Z")); // 23:55 in New York: "tomorrow" is 31 October
    const a = await send({ scheduled_at: "tomorrow at 1:30am ET" }, { "Idempotency-Key": "dst-1" });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    vi.setSystemTime(new Date("2026-10-31T04:05:00Z")); // past midnight: "tomorrow" is 1 November, whose 1:30 happens twice
    const b = await send({ scheduled_at: "tomorrow at 1:30am ET" }, { "Idempotency-Key": "dst-1" });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect((await send({ scheduled_at: "tomorrow at 1:30am ET", subject: "new" })).body.message).toMatch(/daylight-saving/);
  });

  it("the attachment sweep picks up where the last run stopped, past attachments that still wait", async () => {
    // Waiting emails' attachments sort first (em_01…), orphans after (em_orphan…): without the saved place, a run that stops
    // after each page would look at the first waiting one forever.
    const waiting = [];
    for (const n of [1, 2]) waiting.push((await send({ scheduled_at: "in 1 day", subject: `w${n}`, attachments: [{ filename: "a.txt", content: btoa("x") }] })).body.id);
    for (const k of ["a", "b"]) await E.R2.put(jobAttachmentsKey(`em_orphan${k}`), "[]");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    const spent = { stopAt: 0 }; // out of time after every page
    for (let i = 0; i < 3; i++) expect((await sweepJobAttachments(E, spent as never, 1)).done).toBe(false);
    expect(await sweepJobAttachments(E, spent as never, 1)).toMatchObject({ done: true }); // the fourth and last page
    for (const k of ["a", "b"]) expect(await E.R2.get(jobAttachmentsKey(`em_orphan${k}`))).toBeNull();
    for (const id of waiting) expect(await E.R2.get(jobAttachmentsKey(id))).not.toBeNull();
    expect(await E.KV.get("retention:send-jobs-cursor")).toBeNull();
  });

  it("metadata retention keeps an email that still waits, whatever its age, and removes it once sent", async () => {
    const id = (await send({ scheduled_at: "in 20 days" })).body.id;
    await E.DB.prepare("UPDATE attempts SET created_at = ?2 WHERE id = ?1").bind(id, at(-200 * 86_400_000)).run();
    await retention(E);
    expect(await row(id)).toMatchObject({ state: "accepted" });
    expect(await job(id)).not.toBeNull();
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("sent");
    await retention(E);
    expect(await row(id)).toBeNull();
  });

  it("an email whose claim has not settled (a failure claim that may be undone) keeps its row and its attachments", async () => {
    const id = (await send({ scheduled_at: "in 1 hour", attachments: [{ filename: "a.txt", content: btoa("x") }] })).body.id;
    await E.DB.prepare("UPDATE attempts SET dispatched_at = ?2, created_at = ?3 WHERE id = ?1").bind(id, at(0), at(-200 * 86_400_000)).run();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    await retention(E);
    expect(await row(id)).toMatchObject({ state: "accepted" });
    expect(await E.R2.get(jobAttachmentsKey(id))).not.toBeNull();
  });

  it("a give-up decided before a reschedule does not fail the email the reschedule moved", async () => {
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    const stale = at(-60 * 60_000); // the give-up's cut-off, decided when the email looked an hour overdue
    expect((await patch(id, { scheduled_at: "tomorrow at 9am" })).status).toBe(200);
    expect(await failQueued(E, id, "queue_timeout", "x", { dueBy: stale })).toBe(false);
    expect(await row(id)).toMatchObject({ state: "accepted", reason: null });
  });

  it("attachments whose email no longer waits are swept from R2 daily; a waiting email's and a fresh upload are kept", async () => {
    const waiting = (await send({ scheduled_at: "in 1 hour", attachments: [{ filename: "a.txt", content: btoa("x") }] })).body.id;
    await E.R2.put(jobAttachmentsKey("em_orphan0000000000000000000"), "[]"); // a request that died after its upload
    const sent = (await send({ scheduled_at: "in 1 hour", attachments: [{ filename: "b.txt", content: btoa("y") }] })).body.id;
    await E.DB.prepare("UPDATE attempts SET state = 'sent' WHERE id = ?1").bind(sent).run(); // its delete failed, say
    await retention(E);
    // Everything is younger than an hour: kept (its admission may still be running).
    expect(await E.R2.get(jobAttachmentsKey("em_orphan0000000000000000000"))).not.toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    await retention(E);
    expect(await E.R2.get(jobAttachmentsKey("em_orphan0000000000000000000"))).toBeNull();
    expect(await E.R2.get(jobAttachmentsKey(sent))).toBeNull();
    expect(await E.R2.get(jobAttachmentsKey(waiting))).not.toBeNull();
  });
});

describe("PATCH /api/emails/:id (reschedule)", () => {
  it("later: a message already on the queue for the old time sends nothing early", async () => {
    const id = (await send({ scheduled_at: "in 1 min" })).body.id;
    expect(enqueued).toHaveLength(1);
    const r = await patch(id, { scheduled_at: "in 2 hours" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ object: "email", id });
    // The old message arrives on time for the old time.
    await E.DB.prepare("UPDATE attempts SET queued_at = queued_at WHERE id = ?1").bind(id).run();
    expect(await dispatchQueued(E, id)).toBe("skipped");
    expect(calls).toHaveLength(0);
    const a = await row(id);
    expect(Date.parse(a.scheduled_at) - Date.now()).toBeGreaterThan(110 * 60_000);
    expect(a.queued_at).toBe(a.scheduled_at);
  });

  it("earlier: to now, it goes on the queue at once and is sent", async () => {
    const id = (await send({ scheduled_at: "in 2 hours" })).body.id;
    expect(enqueued).toEqual([]);
    expect((await patch(id, { scheduled_at: "now" })).status).toBe(200);
    expect(enqueued).toEqual([{ id }]);
    expect(await dispatchQueued(E, id)).toBe("sent");
  });

  it("refuses what is not a waiting scheduled email, another app's email, and fields other than scheduled_at", async () => {
    const plain = (await send()).body.id;
    expect(await patch(plain, { scheduled_at: "in 1 hour" })).toMatchObject({ status: 422, body: { message: "This email cannot be rescheduled: it was not scheduled." } });
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    expect(await patch(id, { subject: "new" })).toMatchObject({ status: 422, body: { message: "subject cannot be changed; only scheduled_at can." } });
    expect(await patch(id, { scheduled_at: "in 40 days" })).toMatchObject({ status: 422, body: { name: "validation_error" } });
    expect(await patch(id, {})).toMatchObject({ status: 422 });
    const { key: other } = await appWithKey({ name: "other" });
    expect((await patch(id, { scheduled_at: "in 2 hours" }, other)).status).toBe(404);
    // Being sent (claimed): too late.
    await comeDue(id);
    await E.DB.prepare("UPDATE attempts SET dispatched_at = ?2 WHERE id = ?1").bind(id, at(0)).run();
    expect(await patch(id, { scheduled_at: "in 2 hours" })).toMatchObject({ status: 422, body: { message: "This email cannot be rescheduled: it has already been sent, or is being sent." } });
  });
});

describe("POST /api/emails/:id/cancel", () => {
  it("a canceled email is not a failure: Overview leaves it out, the Log's failed filter skips it, canceled finds it", async () => {
    const id = (await send({ scheduled_at: at(3_600_000) })).body.id;
    expect((await cancel(id)).status).toBe(200);
    const ov = (await dash("GET", "/api/overview")).body;
    expect(ov.totals["24h"].failed_or_unknown).toBe(0);
    expect(ov.recent_failures.map((r: { id: string }) => r.id)).not.toContain(id);
    const ids = async (q: string) => (await dash("GET", `/api/log?${q}`)).body.rows.map((r: { id: string }) => r.id);
    expect(await ids("attempt=failed")).not.toContain(id);
    expect(await ids("attempt=canceled")).toEqual([id]);
    // A real failure next to it is still counted and listed.
    const bad = (await send({ subject: "real failure" })).body.id;
    await E.DB.prepare("UPDATE attempts SET state = 'failed', reason = 'test' WHERE id = ?1").bind(bad).run();
    expect((await dash("GET", "/api/overview")).body.totals["24h"].failed_or_unknown).toBe(1);
    expect(await ids("attempt=failed")).toEqual([bad]);
    expect((await ids("attempt=canceled,failed")).sort()).toEqual([id, bad].sort());
  });

  it("cancels: refunded, recipients failed, job and attachments deleted, reads canceled; twice answers the same; never sent", async () => {
    const id = (await send({ scheduled_at: "in 1 min", attachments: [{ filename: "a.txt", content: btoa("x") }] }, { "Idempotency-Key": "c-1" })).body.id;
    expect(await used()).toBe(1);
    const r = await cancel(id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ object: "email", id });
    expect(await used()).toBe(0);
    expect(await row(id)).toMatchObject({ state: "failed", reason: "canceled", canceled_at: expect.any(String) });
    expect(await job(id)).toBeNull();
    expect(await E.R2.get(jobAttachmentsKey(id))).toBeNull();
    const g = (await get(id)).body;
    expect(g).toMatchObject({ last_event: "canceled", courier: { status: "failed", reason: "canceled", recipients: [{ status: "failed", reason: "Canceled before it was sent." }] } });
    expect((await cancel(id)).body).toEqual({ object: "email", id });
    // The send retried with its key replays the id (canceled), it does not send again.
    expect((await send({ scheduled_at: "in 1 min", attachments: [{ filename: "a.txt", content: btoa("x") }] }, { "Idempotency-Key": "c-1" })).body.id).toBe(id);
    for (const m of enqueued) expect(await dispatchQueued(E, m.id)).toBe("skipped");
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("skipped");
    expect(calls).toHaveLength(0);
    expect(await reconcileQueued(E)).toMatchObject({ requeued: 0, abandoned: 0, scheduled: 0 });
  });

  it("refuses an email already sent, or never scheduled; another app's is not found", async () => {
    const plain = (await send()).body.id;
    expect(await cancel(plain)).toMatchObject({ status: 422, body: { message: "This email cannot be canceled: it was not scheduled." } });
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    const { key: other } = await appWithKey({ name: "other" });
    expect((await cancel(id, other)).status).toBe(404);
    await comeDue(id);
    expect(await dispatchQueued(E, id)).toBe("sent");
    expect(await cancel(id)).toMatchObject({ status: 422, body: { message: "This email cannot be canceled: it has already been sent, or is being sent." } });
    expect(await used()).toBe(2);
  });

  it("the owner cancels from the dashboard, audited once; the email reads canceled there", async () => {
    const id = (await send({ scheduled_at: "in 1 hour", subject: "Trial ends" })).body.id;
    expect((await dash("GET", `/api/emails/${id}`)).body.attempt).toMatchObject({ scheduled: "scheduled", scheduled_at: expect.any(String), canceled_at: null });
    expect(await dash("POST", `/api/emails/${id}/cancel`)).toMatchObject({ status: 200, body: { object: "email", id } });
    expect(await dash("POST", `/api/emails/${id}/cancel`)).toMatchObject({ status: 200 });
    const audits = await E.DB.prepare("SELECT action, target FROM audit WHERE action = 'email.cancel'").all();
    expect(audits.results).toEqual([{ action: "email.cancel", target: id }]);
    expect((await dash("GET", `/api/emails/${id}`)).body.attempt).toMatchObject({ scheduled: "canceled", canceled_at: expect.any(String) });
    const log = (await dash("GET", "/api/log")).body.rows.find((r: { id: string }) => r.id === id);
    expect(log).toMatchObject({ state: ["attempt", "canceled"] });
    expect(await used()).toBe(0);
  });

  it("a cancel and the consumer race: one wins, the email is either sent or canceled, never both", async () => {
    const id = (await send({ scheduled_at: "in 1 hour" })).body.id;
    await comeDue(id);
    const [sent, canceled] = await Promise.all([dispatchQueued(E, id), cancel(id)]);
    const a = await row(id);
    if (sent === "sent") { expect(canceled.status).toBe(422); expect(a.canceled_at).toBeNull(); expect(calls).toHaveLength(1); }
    else { expect(canceled.status).toBe(200); expect(a.state).toBe("failed"); expect(calls).toHaveLength(0); }
  });
});
