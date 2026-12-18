// SDK contract test: the TypeScript SDK (ownsend-node, a sibling checkout) against this Worker's real server, in the
// test harness. Run with scripts/sdk-contract.sh, which copies the SDK in; it is not part of the normal suite.
import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, onCf, onOther, cfPlan, calls } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { mime, mail } from "./inbound-fake";
import { handleInbound } from "../src/inbound";
import { server } from "../src/server";
import { signPayload } from "../src/webhooks";
import { Ownsend, normalizeBaseUrl, type EmailEvent } from "./sdk-contract-sdk";

const HOST = "https://ownsend.example.com";
const viaServer: typeof fetch = async (input, init) => server.request(String(input), { ...init, headers: { "CF-Connecting-IP": "198.51.100.40", ...Object.fromEntries(new Headers(init?.headers).entries()) } }, E);
const client = (key: string) => new Ownsend(key, { baseUrl: HOST, fetch: viaServer });
const sent = () => calls.filter((c) => /\/email\/sending\/send$/.test(new URL(c.url).pathname)).map((c) => c.body);

let key: string; let testKey: string; let appId: string;
beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake();
  onCf(new FakeCloudflare().handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE domains SET receiving_state = 'enabled' WHERE id = 'dom_a'").run();
  const app = await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  key = app.body.key; appId = app.body.app.id;
  expect(key).toMatch(/^os_live_/);
  const k = await dash("POST", `/api/apps/${appId}/keys`, { mode: "test", name: "ci" });
  testKey = k.body.key;
  expect(testKey).toMatch(/^os_test_/);
  onOther(async () => new Response("ok", { status: 200 }));
});

describe("SDK contract (ownsend-node against the real server)", () => {
  it("normalises the base URL the server answers on", () => expect(normalizeBaseUrl(HOST)).toBe(`${HOST}/api`));

  it("send with Resend-style input, byte attachments and an idempotency key; a retry is replayed, not resent", async () => {
    const os = client(key);
    const email = { from: "Shop <orders@a.example.com>", to: "ann@example.org", replyTo: "help@a.example.com", subject: "Receipt", html: "<p>Thanks</p>", text: "Thanks",
      tags: [{ name: "order", value: "1" }], headers: { "X-Order": "1" }, attachments: [{ filename: "r.txt", content: new TextEncoder().encode("receipt"), contentType: "text/plain" }] };
    const r = await os.emails.send(email, { idempotencyKey: "order-1" });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ id: expect.stringMatching(/^em_/), message_id: expect.any(String) });
    expect(r.data?.replayed).toBeUndefined();
    expect(sent()).toHaveLength(1);
    expect(sent()[0].reply_to).toBe("help@a.example.com");
    expect(sent()[0].attachments?.[0]).toMatchObject({ filename: "r.txt", content: btoa("receipt") });
    const again = await os.emails.send(email, { idempotencyKey: "order-1" });
    expect(again.data).toMatchObject({ id: r.data!.id, replayed: true });
    expect(sent()).toHaveLength(1);
    const changed = await os.emails.send({ ...email, subject: "Other" }, { idempotencyKey: "order-1" });
    expect(changed.error).toMatchObject({ statusCode: 409, name: "invalid_idempotent_request", requestId: expect.any(String) });

    const got = await os.emails.get(r.data!.id);
    expect(got.error).toBeNull();
    expect(got.data).toMatchObject({ object: "email", id: r.data!.id, from: "Shop <orders@a.example.com>", to: ["ann@example.org"], subject: "Receipt", ownsend: { recipients: [expect.objectContaining({ address: "ann@example.org", field: "to" })] } });
  });

  it("schedule, reschedule (camelCase and a Date), cancel; then rescheduling a canceled email is a validation error", async () => {
    const os = client(key);
    const r = await os.emails.send({ from: "orders@a.example.com", to: "ann@example.org", subject: "Later", text: "t", scheduledAt: "in 1 hour" });
    expect(r.error).toBeNull();
    expect(sent()).toHaveLength(0);
    expect((await os.emails.get(r.data!.id)).data).toMatchObject({ last_event: "scheduled", scheduled_at: expect.any(String) });
    expect((await os.emails.update({ id: r.data!.id, scheduledAt: "in 2 hours" })).data).toEqual({ object: "email", id: r.data!.id });
    expect((await os.emails.update({ id: r.data!.id, scheduledAt: new Date(Date.now() + 3 * 3600_000) })).error).toBeNull();
    expect((await os.emails.cancel(r.data!.id)).data).toEqual({ object: "email", id: r.data!.id });
    expect((await os.emails.get(r.data!.id)).data?.last_event).toBe("canceled");
    expect((await os.emails.update({ id: r.data!.id, scheduledAt: "in 1 hour" })).error).toMatchObject({ statusCode: 422, name: "validation_error" });
  });

  it("batch: strict refuses the whole batch on one bad email; permissive sends the good ones and lists the bad", async () => {
    const os = client(key);
    const good = { from: "orders@a.example.com", to: "ann@example.org", subject: "B", text: "t" };
    const bad = { from: "orders@elsewhere.example", to: "bo@example.org", subject: "B", text: "t" };
    const strict = await os.batch.send([good, bad]);
    expect(strict.error).toMatchObject({ statusCode: 403, name: "forbidden_sender" });
    expect(strict.error?.message).toMatch(/^emails\[1\]/);
    const perm = await os.batch.send([good, bad, { ...good, replyTo: "help@a.example.com" }], { validation: "permissive", idempotencyKey: "batch-1" });
    expect(perm.error).toBeNull();
    expect(perm.data?.data).toHaveLength(2);
    expect(perm.data?.errors).toEqual([{ index: 1, message: expect.any(String) }]);
    const replay = await os.batch.send([good, bad, { ...good, replyTo: "help@a.example.com" }], { validation: "permissive", idempotencyKey: "batch-1" });
    expect(replay.data?.data.map((d) => d.id)).toEqual(perm.data?.data.map((d) => d.id));
  });

  it("a published template sends by alias with variables", async () => {
    const t = await dash("POST", "/api/templates", { name: "Welcome", alias: "welcome", subject: "Hi {{{NAME}}}", from: "Shop <orders@a.example.com>", html: "<p>Hi {{{NAME}}}</p>", variables: [{ key: "NAME", type: "string" }] });
    expect(t.status).toBe(201);
    expect((await dash("POST", `/api/templates/${t.body.id}/publish`)).status).toBe(200);
    const r = await client(key).emails.send({ to: "ann@example.org", template: { id: "welcome", variables: { NAME: "Ann" } } });
    expect(r.error).toBeNull();
    expect(sent()[0].subject).toBe("Hi Ann");
    const missing = await client(key).emails.send({ to: "ann@example.org", template: { id: "welcome" } });
    expect(missing.error).toMatchObject({ statusCode: 422, name: "validation_error" });
  });

  it("a sandbox key: same API, nothing reaches Cloudflare, GET says sandbox", async () => {
    const os = client(testKey);
    const r = await os.emails.send({ from: "orders@a.example.com", to: "ann@example.org", subject: "S", text: "t" });
    expect(r.error).toBeNull();
    expect(sent()).toHaveLength(0);
    expect((await os.emails.get(r.data!.id)).data).toMatchObject({ sandbox: true });
  });

  it("errors come back as data: bad key, unknown email, an unknown field named, server provider failure", async () => {
    expect((await client("os_live_00000000_" + "x".repeat(43)).emails.get("em_x")).error).toMatchObject({ statusCode: 401, name: "invalid_api_key" });
    expect((await client(key).emails.get("em_nope")).error).toMatchObject({ statusCode: 404, name: "not_found" });
    const unknown = await client(key).emails.send({ from: "orders@a.example.com", to: "ann@example.org", subject: "s", text: "t", ...({ bogus: 1 } as object) });
    expect(unknown.error).toMatchObject({ statusCode: 422, name: "validation_error" });
    expect(unknown.error?.message).toMatch(/bogus/);
    cfPlan({ status: 429, errors: [{ code: 10_000, message: "rate limited" }] });
    const limited = await client(key).emails.send({ from: "orders@a.example.com", to: "ann@example.org", subject: "s", text: "t2" });
    expect(limited.error).toMatchObject({ statusCode: 429, name: "provider_quota_exceeded", retryAfter: 60 });
  });

  it("a key minted before the rename (cr_live_) works through the SDK", async () => {
    const { sha256Hex } = await import("../src/crypto");
    const old = `cr_live_0badc0de_${"Q".repeat(43)}`;
    await E.DB.prepare("INSERT INTO keys (id, app_id, prefix, hash, state, created_at, updated_at, mode) VALUES ('key_old', ?1, ?2, ?3, 'active', ?4, ?4, 'live')").bind(appId, old.slice(0, 16), await sha256Hex(old), new Date().toISOString()).run();
    expect((await client(old).emails.send({ from: "orders@a.example.com", to: "ann@example.org", subject: "s", text: "old key" })).error).toBeNull();
  });

  it("inbound: list, poll, get, raw and an attachment", async () => {
    expect((await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "jobs", match: "exact", local_part: "jobs", action: "webhook", target: "shop" }] })).status).toBe(200);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await handleInbound(E, mail(mime({ to: "jobs@a.example.com", subject: `m${i}`, messageId: `<m${i}@sender.example>`, text: "hi", attachments: i === 0 ? [{ name: "cv.txt", type: "text/plain", content: "my cv" }] : [] }), { to: "jobs@a.example.com" }));
      ids.push(r.id as string);
    }
    const os = client(key);
    const list = await os.inbound.list({ limit: 2 });
    expect(list.error).toBeNull();
    expect(list.data).toMatchObject({ object: "list", has_more: true });
    expect(list.data?.data.map((m) => m.id)).toEqual([ids[2], ids[1]]);
    const poll = os.inbound.poll("ic_0", { limit: 2 });
    const seen: string[] = [];
    for await (const m of poll) seen.push(m.id);
    expect(seen).toEqual(ids);
    const nothingNew = os.inbound.poll(poll.cursor());
    for await (const _ of nothingNew) throw new Error("nothing new expected");
    expect(nothingNew.cursor()).toBe(poll.cursor());

    const full = await os.inbound.get(ids[0]!);
    expect(full.data).toMatchObject({ object: "inbound", id: ids[0], subject: "m0", attachments: [expect.objectContaining({ n: 0, filename: "cv.txt" })] });
    const raw = await os.inbound.raw(ids[0]!);
    expect(new TextDecoder().decode(raw.data!.bytes)).toContain("Subject: m0");
    const att = await os.inbound.attachment(ids[0]!, 0);
    expect(att.data).toMatchObject({ filename: "cv.txt" });
    expect(new TextDecoder().decode(att.data!.bytes)).toBe("my cv");
    expect((await os.inbound.get("in_nope")).error).toMatchObject({ statusCode: 404, name: "not_found" });
  });

  it("webhooks: the SDK verifies what the server signs, during a rotation too, and refuses a tampered body", async () => {
    const os = client(key);
    const body = JSON.stringify({ type: "email.delivered", id: "evt_1", created_at: new Date().toISOString(), api_version: "2026-12-01", data: { email: { id: "em_1" }, recipient: { address: "ann@example.org", status: "delivered", terminal: true, reason: null, at: new Date().toISOString() } } });
    const header = await signPayload(["whsec_old", "whsec_new"], body);
    expect((await os.webhooks.verify<EmailEvent>({ payload: body, signature: header, secret: "whsec_new" })).data.recipient.status).toBe("delivered");
    expect((await os.webhooks.verify({ payload: body, signature: header, secret: "whsec_old" })).type).toBe("email.delivered");
    await expect(os.webhooks.verify({ payload: body.replace("delivered", "bounced"), signature: header, secret: "whsec_new" })).rejects.toThrow();
  });
});
