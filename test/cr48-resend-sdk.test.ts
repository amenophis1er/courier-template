import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Resend } from "resend";
import { resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, appWithKey, BASE, calls } from "./send";
import { server } from "../src/server";
import { dispatchQueued } from "../src/send/queued";

/**
 * Resend compatibility, checked with Resend's own Node SDK (pinned in package.json; a weekly CI job tries the newest
 * release). Only the base URL and the key change: `new Resend(key, { baseUrl: "https://<courier>/api" })`.
 * The SDK's requests reach Ownsend's real router in-process, so this is the same code a deployed Ownsend runs.
 * The "Tested with Resend's SDK" table on /vs/resend/ mirrors the describe blocks below: keep them in step.
 */
const FROM = "Shop <orders@a.example.com>";
let key: string;
const realFetch = globalThis.fetch; // captured before any setup can fail, so afterEach always restores the real one
// Batches are sent from the queue: stubbed here, and sent by drain().
const realSendBatch = E.JOBS.sendBatch.bind(E.JOBS);
let enqueued: string[] = [];
const drain = async () => { const ids = enqueued; enqueued = []; for (const id of ids) await dispatchQueued(E, id); };

beforeEach(async () => {
  enqueued = [];
  (E.JOBS as any).sendBatch = async (msgs: { body: { attempt_id: string } }[]) => { for (const m of msgs) enqueued.push(m.body.attempt_id); };
  await resetDb(); resetFake(); await connect();
  await seedDomain("dom_a", "a.example.com");
  ({ key } = await appWithKey());
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${BASE}/`)) throw new Error(`the SDK called ${url}, not Ownsend`);
    return server.request(url, init, E);
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; (E.JOBS as any).sendBatch = realSendBatch; });

const sdk = (k = key) => new Resend(k, { baseUrl: `${BASE}/api` });

describe("supported: emails.send", () => {
  it("sends with every field Resend's send takes that Ownsend supports, and returns the id", async () => {
    const { data, error } = await sdk().emails.send({
      from: FROM, to: ["ann@example.org"], cc: "cc@example.org", bcc: ["bcc@example.org"], replyTo: "help@a.example.com",
      subject: "Your receipt", html: "<p>Thanks</p>", text: "Thanks", headers: { "X-Entity-Ref-ID": "inv-1" },
      tags: [{ name: "category", value: "receipt" }], attachments: [{ filename: "receipt.txt", content: btoa("paid") }],
    });
    expect(error).toBeNull();
    expect(data!.id).toMatch(/^em_/);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({
      from: { address: "orders@a.example.com", name: "Shop" }, to: [{ address: "ann@example.org" }], cc: [{ address: "cc@example.org" }], bcc: [{ address: "bcc@example.org" }],
      reply_to: "help@a.example.com", subject: "Your receipt", html: "<p>Thanks</p>", text: "Thanks", headers: { "X-Entity-Ref-ID": "inv-1" },
      attachments: [{ filename: "receipt.txt", content: btoa("paid") }],
    });
    // Cloudflare's send has no tags; Ownsend keeps them on the attempt (the log filters and webhooks carry them).
    const tags = await E.DB.prepare("SELECT tags_json FROM attempts WHERE id = ?1").bind(data!.id).first<string>("tags_json");
    expect(JSON.parse(tags!)).toEqual([{ name: "category", value: "receipt" }]);
  });

  it("idempotencyKey: the same request again returns the first id and sends once; a different body is refused", async () => {
    const body = { from: FROM, to: "ann@example.org", subject: "Hi", text: "hi" };
    const a = await sdk().emails.send(body, { idempotencyKey: "order-42" });
    const b = await sdk().emails.send(body, { idempotencyKey: "order-42" });
    expect(a.error).toBeNull(); expect(b.error).toBeNull();
    expect(b.data!.id).toBe(a.data!.id);
    expect(calls).toHaveLength(1);
    const c = await sdk().emails.send({ ...body, subject: "Other" }, { idempotencyKey: "order-42" });
    expect(c.error).toMatchObject({ statusCode: 409, name: "invalid_idempotent_request" });
    expect(calls).toHaveLength(1); // refused before sending
  });
});

describe("supported: emails.get", () => {
  it("returns the email in Resend's shape, plus Ownsend's own fields", async () => {
    const sent = await sdk().emails.send({ from: FROM, to: "ann@example.org", cc: "cc@example.org", subject: "Hi", text: "hi" });
    const { data, error } = await sdk().emails.get(sent.data!.id);
    expect(error).toBeNull();
    expect(data).toMatchObject({ object: "email", id: sent.data!.id, from: FROM, to: ["ann@example.org"], cc: ["cc@example.org"], subject: "Hi", last_event: "sent", scheduled_at: null });
    expect(typeof data!.created_at).toBe("string");
    // Ownsend's addition: each recipient's own status.
    expect((data as unknown as { courier: { recipients: { address: string; status: string }[] } }).courier.recipients)
      .toEqual(expect.arrayContaining([expect.objectContaining({ address: "ann@example.org", status: "sent" }), expect.objectContaining({ address: "cc@example.org", status: "sent" })]));
  });
});

describe("supported: errors in Resend's shape", () => {
  it("the SDK reads statusCode, name and message from Ownsend's errors", async () => {
    const bad = await sdk("re_not_a_courier_key_123").emails.send({ from: FROM, to: "a@example.org", subject: "x", text: "x" });
    expect(bad).toMatchObject({ data: null, error: { statusCode: 401, name: "invalid_api_key" } });
    const missing = await sdk().emails.send({ from: FROM, to: "a@example.org", subject: "x" } as never);
    expect(missing.error).toMatchObject({ statusCode: 422, name: "validation_error" });
    const sender = await sdk().emails.send({ from: "x@not-granted.example.net", to: "a@example.org", subject: "x", text: "x" });
    expect(sender.error).toMatchObject({ statusCode: 403 });
    expect(sender.error!.message).toMatch(/not-granted\.example\.net/);
  });
});

describe("supported: batch.send", () => {
  it("strict (the SDK's default): ids in request order; one invalid email refuses the batch and sends nothing", async () => {
    const { data, error } = await sdk().batch.send([
      { from: FROM, to: "a1@example.org", subject: "first", html: "<p>1</p>" },
      { from: FROM, to: ["a2@example.org"], subject: "second", text: "2", tags: [{ name: "kind", value: "digest" }] },
    ]);
    expect(error).toBeNull();
    expect(data!.data).toHaveLength(2);
    await drain();
    expect(calls.map((c) => c.body.subject).sort()).toEqual(["first", "second"]);
    const got = await sdk().emails.get(data!.data[1].id);
    expect(got.data).toMatchObject({ subject: "second", to: ["a2@example.org"] });
    const bad = await sdk().batch.send([{ from: FROM, to: "a@example.org", subject: "ok", text: "ok" }, { from: "x@not-granted.example.net", to: "a@example.org", subject: "no", text: "no" }]);
    expect(bad.data).toBeNull();
    expect(bad.error).toMatchObject({ statusCode: 403, name: "forbidden_sender" });
    expect(calls).toHaveLength(2);
  });

  it("permissive: the SDK gets the sent ids and the refused indexes", async () => {
    const { data, error } = await sdk().batch.send([
      { from: "x@not-granted.example.net", to: "a@example.org", subject: "no", text: "no" },
      { from: FROM, to: "a@example.org", subject: "yes", text: "yes" },
    ], { batchValidation: "permissive" });
    expect(error).toBeNull();
    expect(data!.data).toHaveLength(1);
    expect(data!.errors).toEqual([{ index: 0, message: expect.stringMatching(/^forbidden_sender: /) }]);
    await drain();
    expect(calls).toHaveLength(1);
  });

  it("idempotencyKey on a batch: the retry returns the same ids and sends nothing again", async () => {
    const emails = [{ from: FROM, to: "a@example.org", subject: "1", text: "1" }, { from: FROM, to: "b@example.org", subject: "2", text: "2" }];
    const a = await sdk().batch.send(emails, { idempotencyKey: "import-7" });
    await drain();
    const b = await sdk().batch.send(emails, { idempotencyKey: "import-7" });
    expect(b.data!.data).toEqual(a.data!.data);
    await drain();
    expect(calls).toHaveLength(2);
  });
});

// Not supported yet. Each answers a clear error the SDK surfaces, and sends nothing. When one lands (scheduled sends are
// planned), move its case up into a "supported" block and update the table on /vs/resend/.
describe("supported: scheduled sends", () => {
  it("emails.send with scheduledAt, emails.get, emails.update and emails.cancel", async () => {
    const { data, error } = await sdk().emails.send({ from: FROM, to: "a@example.org", subject: "later", text: "later", scheduledAt: "in 1 hour" });
    expect(error).toBeNull();
    expect(calls).toHaveLength(0);
    const got = await sdk().emails.get(data!.id);
    expect(got.data).toMatchObject({ last_event: "scheduled", scheduled_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    const at = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const moved = await sdk().emails.update({ id: data!.id, scheduledAt: at });
    expect(moved.error).toBeNull();
    expect(moved.data).toEqual({ object: "email", id: data!.id });
    expect((await sdk().emails.get(data!.id)).data).toMatchObject({ scheduled_at: at });
    const canceled = await sdk().emails.cancel(data!.id);
    expect(canceled.error).toBeNull();
    expect(canceled.data).toEqual({ object: "email", id: data!.id });
    expect((await sdk().emails.get(data!.id)).data).toMatchObject({ last_event: "canceled" });
    // Once canceled, it cannot be rescheduled (as on Resend), and nothing was sent.
    expect((await sdk().emails.update({ id: data!.id, scheduledAt: "in 2 hours" })).error).toMatchObject({ statusCode: 422 });
    await drain();
    expect(calls).toHaveLength(0);
  });
});

describe("not supported yet: each is refused cleanly and sends nothing", () => {
  it.each([
    ["emails.list", () => sdk().emails.list(), 404],
    ["emails.send with a template", () => sdk().emails.send({ from: FROM, to: "a@example.org", subject: "1", template: { id: "welcome", variables: {} } } as never), 422],
  ] as const)("%s", async (_name, run, status) => {
    const r = await run();
    expect(r.data).toBeNull();
    expect(r.error).toMatchObject({ statusCode: status });
    expect(calls).toHaveLength(0);
  });
});
