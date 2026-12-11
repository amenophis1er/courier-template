import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, IP, connect, resetFake, appWithKey, call, calls, cfPlan, msg } from "./send";
import { dispatchQueued, reconcileQueued } from "../src/send/queued";
import { sendBatch } from "../src/send/batch";
import { authenticateKey } from "../src/keys";
import { onJob } from "../src/jobs/queue";

/** POST /api/emails/batch, Resend's batch (strict and permissive validation, per-email idempotency). */
let key: string;
let appId: string;
const batch = (body: unknown, headers: Record<string, string> = {}, k = key) => call(k, body, headers, "POST", "/api/emails/batch");
const state = (id: string) => E.DB.prepare("SELECT state, subject FROM attempts WHERE id = ?1").bind(id).first<{ state: string; subject: string }>();
/** The queue, stubbed: what the request enqueued, sent by the consumer when the test says so. */
let enqueued: string[] = [];
const realSendBatch = E.JOBS.sendBatch.bind(E.JOBS);
const drain = async () => { const ids = enqueued; enqueued = []; for (const id of ids) await dispatchQueued(E, id); };
const jobs = async () => (await E.DB.prepare("SELECT count(*) AS n FROM send_jobs").first<number>("n")) ?? 0;
const attempts = async () => (await E.DB.prepare("SELECT count(*) AS n FROM attempts WHERE app_id = ?1").bind(appId).first<number>("n")) ?? 0;

afterEach(() => { (E.JOBS as any).sendBatch = realSendBatch; });
beforeEach(async () => {
  enqueued = [];
  await E.DB.prepare("UPDATE settings SET kill_switch = 0 WHERE id = 1").run();
  (E.JOBS as any).sendBatch = async (msgs: { body: { kind: string; attempt_id: string } }[]) => { for (const m of msgs) enqueued.push(m.body.attempt_id); };
  await resetDb(); resetFake(); await connect();
  await seedDomain("dom_a", "a.example.com");
  ({ app: { id: appId }, key } = await appWithKey());
});

describe("POST /api/emails/batch", () => {
  it("admits each email, returns the ids in request order at once, and the queue sends them, once", async () => {
    const r = await batch([msg({ subject: "first", to: "a1@example.org" }), msg({ subject: "second", to: "a2@example.org" }), msg({ subject: "third", to: "a3@example.org" })]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ data: [{ id: expect.stringMatching(/^em_/) }, { id: expect.stringMatching(/^em_/) }, { id: expect.stringMatching(/^em_/) }] });
    expect(new Set(r.body.data.map((d: any) => d.id)).size).toBe(3);
    expect(calls).toHaveLength(0);
    expect(enqueued).toEqual(r.body.data.map((d: any) => d.id));
    expect(await state(r.body.data[0].id)).toEqual({ state: "accepted", subject: "first" });
    expect(await jobs()).toBe(3);
    const again = [...enqueued];
    await drain();
    expect(calls).toHaveLength(3);
    expect(await jobs()).toBe(0);
    // A redelivered message (or a second one for the same attempt) sends nothing.
    for (const id of again) expect(await dispatchQueued(E, id)).toBe("skipped");
    expect(calls).toHaveLength(3);
    for (const [i, subject] of ["first", "second", "third"].entries()) expect(await state(r.body.data[i].id)).toEqual({ state: "sent", subject });
  });

  it("strict (the default): one refused email refuses the batch, names its index, and nothing is sent or written", async () => {
    const r = await batch([msg({ subject: "ok" }), msg({ from: "x@not-granted.example.net" }), msg({ subject: "ok too" })]);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ name: "forbidden_sender", message: expect.stringMatching(/^emails\[1\]: .*Nothing in this batch was sent\.$/) });
    expect(calls).toHaveLength(0);
    expect(await attempts()).toBe(0);
    const missing = await batch([msg(), { from: "Shop <orders@a.example.com>", to: "a@example.org" }]);
    expect(missing.status).toBe(422);
    expect(missing.body.message).toMatch(/^emails\[1\]: /);
    expect(calls).toHaveLength(0);
  });

  it("permissive: the refused emails are listed by index, the others are sent", async () => {
    const r = await batch([msg({ subject: "ok" }), msg({ from: "x@not-granted.example.net" }), "not an email", msg({ subject: "ok too" })], { "x-batch-validation": "permissive" });
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(2);
    expect(r.body.errors).toEqual([{ index: 1, message: expect.stringMatching(/^forbidden_sender: /) }, { index: 2, message: expect.stringMatching(/^validation_error: /) }]);
    await drain();
    expect(calls).toHaveLength(2);
    expect((await state(r.body.data[0].id))!.subject).toBe("ok");
    expect((await state(r.body.data[1].id))!.subject).toBe("ok too");
    const clean = await batch([msg({ subject: "only" })], { "x-batch-validation": "permissive" });
    expect(clean.body).toEqual({ data: [{ id: expect.any(String) }], errors: [] });
  });

  it("refuses a malformed batch before looking at any email", async () => {
    for (const [body, status] of [[[], 422], [Array.from({ length: 101 }, () => msg()), 422], [msg(), 422], ["[", 400]] as const) {
      const r = await batch(body);
      expect(r.status, JSON.stringify(body).slice(0, 40)).toBe(status);
    }
    expect((await batch([msg()], { "x-batch-validation": "lenient" })).status).toBe(422);
    expect((await batch([msg()], { "Idempotency-Key": "k".repeat(257) })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("refuses attachments in a batch, as Resend does", async () => {
    const r = await batch([msg({ attachments: [{ filename: "a.txt", content: btoa("x") }] })]);
    expect(r.status).toBe(422);
    expect(r.body.message).toMatch(/attachments are not supported in a batch/);
    expect(calls).toHaveLength(0);
  });

  it("Idempotency-Key: a retried batch returns the same ids and sends nothing again; a changed email is a conflict", async () => {
    const body = [msg({ subject: "a", to: "a1@example.org" }), msg({ subject: "b", to: "a2@example.org" })];
    const first = await batch(body, { "Idempotency-Key": "nightly-42" });
    // A retry while the emails still wait for the queue replays the ids (not a 409 "in flight").
    const waiting = await batch(body, { "Idempotency-Key": "nightly-42" });
    expect(waiting.status).toBe(200);
    expect(waiting.body.data).toEqual(first.body.data);
    expect(enqueued).toHaveLength(2);
    await drain();
    const again = await batch(body, { "Idempotency-Key": "nightly-42" });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual(first.body.data);
    expect(enqueued).toHaveLength(0);
    expect(calls).toHaveLength(2);
    const changed = await batch([body[0], msg({ subject: "changed", to: "a2@example.org" })], { "Idempotency-Key": "nightly-42" });
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ name: "invalid_idempotent_request", message: expect.stringMatching(/^emails\[1\]: /) });
    expect(calls).toHaveLength(2);
  });

  it("without a key: two identical emails in one batch are two sends; the same batch posted twice at once replays", async () => {
    const twin = msg({ subject: "same", to: "a@example.org" });
    const r = await batch([twin, twin]);
    expect(r.body.data).toHaveLength(2);
    expect(r.body.data[0].id).not.toBe(r.body.data[1].id);
    await drain();
    expect(calls).toHaveLength(2);
    const replay = await batch([twin, twin]);
    expect(replay.body.data).toEqual(r.body.data);
    await drain();
    expect(calls).toHaveLength(2);
  });

  it("strict checks the batch against the daily budget and the burst as a whole; permissive sends what fits", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: 2 });
    const three = [1, 2, 3].map((i) => msg({ subject: `s${i}`, to: `r${i}@example.org` }));
    const strict = await batch(three);
    expect(strict.status).toBe(429);
    expect(strict.body.name).toBe("daily_quota_exceeded");
    expect(calls).toHaveLength(0);
    const loose = await batch(three, { "x-batch-validation": "permissive" });
    expect(loose.status).toBe(200);
    expect(loose.body.data).toHaveLength(2);
    expect(loose.body.errors).toHaveLength(1);
    expect(loose.body.errors[0].message).toMatch(/^daily_quota_exceeded: /);
    await drain();
    expect(calls).toHaveLength(2);
    expect(await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")).toBe(2);

    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: null, burst_per_minute: 1 });
    const burst = await batch([msg({ subject: "x1", to: "b1@example.org" }), msg({ subject: "x2", to: "b2@example.org" })]);
    expect(burst.status).toBe(429);
    expect(burst.body.name).toBe("rate_limit_exceeded");
    expect(calls).toHaveLength(2);
  });

  it("an email Cloudflare refuses keeps its id, with state failed, also when the batch is retried", async () => {
    cfPlan((b) => (b.subject === "refused" ? { status: 400, errors: [{ code: 10001, message: "refused for the test" }] } : {}));
    const body = [msg({ subject: "fine", to: "a1@example.org" }), msg({ subject: "refused", to: "a2@example.org" })];
    const r = await batch(body, { "Idempotency-Key": "k-refused" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ data: [{ id: expect.any(String) }, { id: expect.any(String) }] });
    await drain();
    expect((await state(r.body.data[0].id))!.state).toBe("sent");
    expect((await state(r.body.data[1].id))!.state).toBe("failed");
    const retry = await batch(body, { "Idempotency-Key": "k-refused" });
    expect(retry.status).toBe(200);
    expect(retry.body.data).toEqual(r.body.data);
    expect(calls).toHaveLength(2);
  });

  it("strict: an admission lost to a race undoes the batch's other admissions (refund, burst, key); nothing is queued", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: 10, burst_per_minute: 10 });
    const authed = await authenticateKey(E, `Bearer ${key}`, IP);
    // Another request takes email 1's key between the checks and admission.
    let hooked = false;
    const DB = new Proxy(E.DB, { get(t, p) {
      if (p === "batch") return async (stmts: D1PreparedStatement[]) => {
        if (!hooked) { hooked = true; await t.prepare("INSERT INTO idem (app_id, key, fingerprint, attempt_id, state, expires_at, created_at) VALUES (?1, 'bk:race:1', 'other', NULL, 'claimed', ?2, ?3)").bind(appId, new Date(Date.now() + 3600e3).toISOString(), new Date().toISOString()).run(); }
        return t.batch(stmts);
      };
      const v = (t as any)[p]; return typeof v === "function" ? v.bind(t) : v;
    } });
    const req = new Request("https://courier.example.com/api/emails/batch", { method: "POST", headers: { "Idempotency-Key": "race", "Content-Type": "application/json" }, body: JSON.stringify([msg({ to: "a1@example.org" }), msg({ to: "a2@example.org" })]) });
    await expect(sendBatch({ ...E, DB } as typeof E, authed, req, IP)).rejects.toMatchObject({ statusCode: 409, name: "invalid_idempotent_request", message: expect.stringMatching(/^emails\[1\]: .*Nothing in this batch was sent\.$/) });
    expect(enqueued).toHaveLength(0);
    expect(await jobs()).toBe(0);
    const rows = (await E.DB.prepare("SELECT state FROM attempts WHERE app_id = ?1").bind(appId).all<{ state: string }>()).results;
    // Email 0 undone by the batch; email 1's own attempt row lost the key and was undone by admission, as a single send's is.
    expect(rows.map((r) => r.state)).toEqual(["rejected", "rejected"]);
    expect(await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")).toBe(0);
    expect(await E.DB.prepare("SELECT used FROM bursts WHERE app_id = ?1").bind(appId).first<number>("used")).toBe(0);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM idem WHERE app_id = ?1 AND key = 'bk:race:0'").bind(appId).first<number>("n")).toBe(0);
  });

  it("an email stopped while it waits (kill switch) fails at the queue, refunded, with an email.failed record", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: 10, webhook_url: "https://hooks.example.com/courier" });
    const r = await batch([msg({ to: "a1@example.org" })]);
    await E.DB.prepare("UPDATE settings SET kill_switch = 1 WHERE id = 1").run();
    await drain();
    expect(calls).toHaveLength(0);
    expect(await E.DB.prepare("SELECT state, reason FROM attempts WHERE id = ?1").bind(r.body.data[0].id).first()).toEqual({ state: "failed", reason: "sending_disabled" });
    expect(await E.DB.prepare("SELECT status FROM recipients WHERE attempt_id = ?1").bind(r.body.data[0].id).first<string>("status")).toBe("failed");
    expect(await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")).toBe(0);
    expect(await jobs()).toBe(0);
    expect((await E.DB.prepare("SELECT event_type FROM deliveries WHERE subject_id = ?1").bind(r.body.data[0].id).all<{ event_type: string }>()).results.map((d) => d.event_type)).toEqual(["email.failed"]);
  });

  it("reconciliation re-enqueues what the queue has not taken in 5 minutes, and fails it after an hour", async () => {
    const r = await batch([msg({ to: "a1@example.org" })]);
    const id = r.body.data[0].id;
    enqueued = [];
    await E.DB.prepare("UPDATE attempts SET queued_at = ?2 WHERE id = ?1").bind(id, new Date(Date.now() - 6 * 60e3).toISOString()).run();
    expect(await reconcileQueued(E)).toEqual({ requeued: 1, abandoned: 0, held: 0, scheduled: 0 });
    expect(enqueued).toEqual([id]);
    enqueued = [];
    await E.DB.prepare("UPDATE attempts SET queued_at = ?2 WHERE id = ?1").bind(id, new Date(Date.now() - 61 * 60e3).toISOString()).run();
    expect(await reconcileQueued(E)).toEqual({ requeued: 0, abandoned: 1, held: 0, scheduled: 0 });
    expect(await E.DB.prepare("SELECT state, reason FROM attempts WHERE id = ?1").bind(id).first()).toEqual({ state: "failed", reason: "queue_timeout" });
    expect(await dispatchQueued(E, id)).toBe("skipped");
    expect(calls).toHaveLength(0);
  });

  it("strict: a request that dies while admitting sends nothing; what it admitted stays held, and reconciliation undoes it", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: 10 });
    const authed = await authenticateKey(E, `Bearer ${key}`, IP);
    let n = 0;
    const DB = new Proxy(E.DB, { get(t, p) {
      if (p === "batch") return async (stmts: D1PreparedStatement[]) => { if (++n >= 2) throw new Error("D1 went away"); return t.batch(stmts); };
      const v = (t as any)[p]; return typeof v === "function" ? v.bind(t) : v;
    } });
    const req = new Request("https://courier.example.com/api/emails/batch", { method: "POST", headers: { "Idempotency-Key": "dies", "Content-Type": "application/json" }, body: JSON.stringify([msg({ to: "a1@example.org" }), msg({ to: "a2@example.org" })]) });
    await expect(sendBatch({ ...E, DB } as typeof E, authed, req, IP)).rejects.toThrow("D1 went away");
    expect(enqueued).toHaveLength(0);
    // D1 is gone for the undo too: the admitted email stays held, which no consumer or reconciliation sends.
    const left = await E.DB.prepare("SELECT id, state, queued_at FROM attempts WHERE app_id = ?1").bind(appId).first<{ id: string; state: string; queued_at: string }>();
    expect(left).toMatchObject({ state: "accepted", queued_at: expect.stringMatching(/^held/) });
    expect(await dispatchQueued(E, left!.id)).toBe("skipped");
    expect(await reconcileQueued(E)).toEqual({ requeued: 0, abandoned: 0, held: 0, scheduled: 0 });
    expect(enqueued).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("reconciliation undoes a strict batch left held (its request died before release): refunded, key released, never sent", async () => {
    await dash("PATCH", `/api/apps/${appId}`, { daily_budget_recipients: 10 });
    const r = await batch([msg({ to: "a1@example.org" })], { "Idempotency-Key": "held-1" });
    const id = r.body.data[0].id;
    await E.DB.prepare("UPDATE attempts SET queued_at = 'held', created_at = ?2 WHERE id = ?1").bind(id, new Date(Date.now() - 11 * 60e3).toISOString()).run();
    expect(await dispatchQueued(E, id)).toBe("skipped");
    expect(await reconcileQueued(E)).toEqual({ requeued: 0, abandoned: 0, held: 1, scheduled: 0 });
    expect(await E.DB.prepare("SELECT state FROM attempts WHERE id = ?1").bind(id).first<string>("state")).toBe("failed");
    expect(await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(appId).first<number>("used")).toBe(0);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM idem WHERE attempt_id = ?1").bind(id).first<number>("n")).toBe(0);
    expect(calls).toHaveLength(0);
    // The key is free again: the retried batch is admitted anew.
    const retry = await batch([msg({ to: "a1@example.org" })], { "Idempotency-Key": "held-1" });
    expect(retry.status).toBe(200);
    expect(retry.body.data[0].id).not.toBe(id);
  });

  it("strict: retrying a batch whose request died after admitting part of it sends all of it, the replayed part included", async () => {
    const body = [msg({ subject: "zero", to: "a1@example.org" }), msg({ subject: "one", to: "a2@example.org" })];
    const first = await batch(body, { "Idempotency-Key": "half" });
    const [id0, id1] = first.body.data.map((d: any) => d.id);
    // As if that request had admitted email 0 only, held, and died.
    await E.DB.prepare("UPDATE attempts SET queued_at = 'held' WHERE id = ?1").bind(id0).run();
    for (const t of ["recipients", "send_jobs", "idem"]) await E.DB.prepare(`DELETE FROM ${t} WHERE attempt_id = ?1`).bind(id1).run();
    await E.DB.prepare("DELETE FROM attempts WHERE id = ?1").bind(id1).run();
    enqueued = [];
    const retry = await batch(body, { "Idempotency-Key": "half" });
    expect(retry.status).toBe(200);
    expect(retry.body.data[0].id).toBe(id0);
    expect(enqueued).toContain(id0);
    await drain();
    expect(calls.map((c) => c.body.subject).sort()).toEqual(["one", "zero"]);
  });

  it("refuses an email whose stored form would pass D1's value limit, though its text is under 1 MiB", async () => {
    const r = await batch([msg({ text: "\u0000".repeat(400_000) })]);
    expect(r.status).toBe(422);
    expect(r.body.message).toMatch(/^emails\[0\]: An email in a batch is limited/);
    expect(await attempts()).toBe(0);
  });

  it("two consumers racing for one attempt send it once (the claim)", async () => {
    const r = await batch([msg()]);
    const id = r.body.data[0].id;
    const out = await Promise.all([dispatchQueued(E, id), dispatchQueued(E, id), dispatchQueued(E, id)]);
    expect(out.filter((x) => x === "sent")).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("the courier-jobs consumer sends an email.send message and acks it", async () => {
    const r = await batch([msg()]);
    let acked = 0, retried = 0;
    await onJob({ body: { kind: "email.send", attempt_id: r.body.data[0].id }, ack() { acked++; }, retry() { retried++; } } as any, E);
    expect([acked, retried]).toEqual([1, 0]);
    expect(calls).toHaveLength(1);
  });

  it("a gate closed for the app refuses the batch (kill switch)", async () => {
    await E.DB.prepare("UPDATE settings SET kill_switch = 1 WHERE id = 1").run();
    const r = await batch([msg()]);
    expect(r.status).toBe(503);
    expect(r.body.name).toBe("sending_disabled");
    expect(calls).toHaveLength(0);
  });
});
