import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, onCf, onOther, call, cfPlan, msg } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { mime, mail } from "./inbound-fake";
import { handleInbound, inboundEventPayload, PROTECTED_HEADERS, HEADERS_BUDGET, type Parsed } from "../src/inbound";
import { handleEvent } from "../src/events";
import { onJob } from "../src/jobs/queue";
import { api } from "../src/api";
import { Hono } from "hono";
import { errorResponse } from "../src/http";
import type { JobMessage } from "../src/env";

// the app-facing inbound API, protected headers, structured addresses, Message-ID in the send response and events.
const pub = new Hono<any>();
pub.use("*", async (c: any, next: any) => { c.set("requestId", "req"); await next(); });
pub.onError((e: any, c: any) => errorResponse(c, e));
pub.route("/api", api);

let cf: FakeCloudflare;
let appId: string; let key: string;
const AUTH = "mx.cloudflare.net; dkim=pass header.d=sender.example; dmarc=pass header.from=sender.example; spf=pass smtp.mailfrom=ann@sender.example";
const inboundRows = () => E.DB.prepare("SELECT * FROM inbound ORDER BY created_at, id").all<any>().then((r) => r.results);
const get = (path: string, k: string | null = key) => pub.request(`https://courier.example.com${path}`, { headers: k ? { Authorization: `Bearer ${k}` } : {} }, E);
const jobMsg = (body: unknown) => { const m = { body, id: "j1", timestamp: new Date(), attempts: 1, acked: false, retried: false, ack() { m.acked = true; }, retry() { m.retried = true; } }; return m as unknown as Message<JobMessage>; };

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake();
  cf = new FakeCloudflare(); onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE domains SET receiving_state = 'enabled' WHERE id = 'dom_a'").run();
  await E.DB.prepare("UPDATE settings SET owner_email = 'owner@example.com', inbound_size_cap_bytes = 26214400 WHERE id = 1").run();
  const r = await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  appId = r.body.app.id; key = r.body.key;
  await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/in" });
  await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "to-shop", match: "exact", local_part: "sales", action: "webhook", target: "shop" }] });
  onOther(async () => new Response("ok", { status: 200 }));
});

describe("structured addresses and protected headers", () => {
  it("the payload and the stored parse carry {name, address} forms, lowercased, with Reply-To; strings stay", async () => {
    const m = mail(mime({ from: "Ann Example <Ann@Sender.Example>", to: "Sales <SALES@a.example.com>, bob@example.org", extraHeaders: { "Reply-To": "Help Desk <help@sender.example>", Cc: "\"Cee, Dee\" <cd@example.org>", "Authentication-Results": AUTH } }));
    expect((await handleInbound(E, m)).outcome).toBe("webhook_queued");
    const [row] = await inboundRows();
    const d = await E.DB.prepare("SELECT payload_json FROM deliveries").first<any>();
    const p = JSON.parse(d.payload_json).data.inbound;
    expect(p.from).toBe("Ann Example <Ann@Sender.Example>"); // the string keeps the message's case
    expect(p.from_addr).toEqual({ name: "Ann Example", address: "ann@sender.example" });
    expect(p.to_addrs).toEqual([{ name: "Sales", address: "sales@a.example.com" }, { name: null, address: "bob@example.org" }]);
    expect(p.cc_addrs).toEqual([{ name: "Cee, Dee", address: "cd@example.org" }]);
    expect(p.reply_to).toEqual([{ name: "Help Desk", address: "help@sender.example" }]);
    expect(p.headers_truncated).toBe(false);
    const stored = (await E.R2.get(`inbound/${row.id}.json`).then((o) => o!.json())) as Parsed;
    expect(stored.from_addr).toEqual({ name: "Ann Example", address: "ann@sender.example" });
  });
  it("protected headers come first and survive a header flood; headers_truncated says when anything was dropped", () => {
    const flood = Array.from({ length: 60 }, (_, i) => ({ name: "Received", value: `from relay${i}.example (relay${i}) by mx; ${"x".repeat(200)}` }));
    const parsed: Parsed = { text: "hi", html: null, from: "a@b.c", to: [], cc: [], date: null, message_id: "<m@b.c>", headers: [...flood, { name: "In-Reply-To", value: "<prev@b.c>" }, { name: "References", value: "<a@b.c> <prev@b.c>" }, { name: "Auto-Submitted", value: "auto-replied" }, { name: "List-Id", value: "<list.example>" }] };
    const p = inboundEventPayload({ id: "in_1", received_at: "2026-12-07T00:00:00.000Z", domain: "a.example.com", envelope_from: "a@b.c", envelope_to: "sales@a.example.com", subject: "s", size_bytes: 1, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, rule: null }, parsed, []);
    const names = p.data.inbound.headers.map((h: any) => h.name);
    expect(names.slice(0, 4)).toEqual(["In-Reply-To", "References", "Auto-Submitted", "List-Id"]);
    expect(names).toContain("Received"); // small unprotected headers still come through after the flood
    expect(p.data.inbound.headers_truncated).toBe(true);
    expect(names.filter((n: string) => n === "Received").length).toBeLessThan(60);
    expect(JSON.stringify(p.data.inbound.headers).length).toBeLessThanOrEqual(HEADERS_BUDGET + 2048);
    // Nothing dropped: flag false. Every protected name is lowercase in the list.
    const small = inboundEventPayload({ id: "in_1", received_at: "2026-12-07T00:00:00.000Z", domain: "a.example.com", envelope_from: "a@b.c", envelope_to: "sales@a.example.com", subject: "s", size_bytes: 1, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, rule: null }, { ...parsed, headers: parsed.headers.slice(-4) }, []);
    expect(small.data.inbound.headers_truncated).toBe(false);
    for (const h of PROTECTED_HEADERS) expect(h).toBe(h.toLowerCase());
  });
  it("an 8 KB References does not evict In-Reply-To, and one oversized X- header does not evict the small ones after it; exactly 200 headers is not truncation", () => {
    const base = { id: "in_1", received_at: "2026-12-07T00:00:00.000Z", domain: "a.example.com", envelope_from: "a@b.c", envelope_to: "sales@a.example.com", subject: "s", size_bytes: 1, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, rule: null };
    const parsed: Parsed = { text: null, html: null, from: "a@b.c", to: [], cc: [], date: null, message_id: "<m@b.c>", headers: [{ name: "Message-ID", value: "<m@b.c>" }, { name: "References", value: "<r@b.c> ".repeat(1000).slice(0, 8192) }, { name: "X-Big", value: "y".repeat(8192) }, { name: "In-Reply-To", value: "<prev@b.c>" }, { name: "Subject", value: "s" }, { name: "Date", value: "d" }] };
    const p = inboundEventPayload(base, parsed, []);
    const names = p.data.inbound.headers.map((h: any) => h.name);
    expect(names).toEqual(["Message-ID", "References", "In-Reply-To", "Subject", "Date"]);
    expect(p.data.inbound.headers_truncated).toBe(true); // X-Big was skipped
    const two = inboundEventPayload(base, { ...parsed, headers: Array.from({ length: 200 }, (_, i) => ({ name: `X-${i}`, value: "v" })), headers_truncated: false }, []);
    expect(two.data.inbound.headers).toHaveLength(200); expect(two.data.inbound.headers_truncated).toBe(false);
    const legacy = inboundEventPayload(base, { ...parsed, headers: Array.from({ length: 200 }, (_, i) => ({ name: `X-${i}`, value: "v" })) }, []); // stored before no flag, 200 means "maybe cut"
    expect(legacy.data.inbound.headers_truncated).toBe(true);
  });
  it("many recipients: the structured lists are capped at 100 at parse time and shrink to 10 under budget pressure; the string lists stay whole", async () => {
    const to = Array.from({ length: 300 }, (_, i) => `"Recipient Number ${i} With A Long Display Name For Size" <r${i}@example.org>`).join(", ");
    const m = mail(mime({ to, text: "x".repeat(60_000) }));
    expect((await handleInbound(E, m)).outcome).toBe("webhook_queued");
    const d = await E.DB.prepare("SELECT payload_json FROM deliveries").first<any>();
    const p = JSON.parse(d.payload_json);
    expect(p.data.inbound.id).toBeTruthy(); // not the {truncated:true} fallback
    expect(p.data.inbound.to).toHaveLength(300);
    expect(p.data.inbound.to_addrs.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(p).length).toBeLessThanOrEqual(60 * 1024);
  });
  it("when metadata alone exceeds the budget, protected headers are the last to go", () => {
    const parsed: Parsed = { text: null, html: null, from: "a@b.c", to: [], cc: [], date: null, message_id: "<m@b.c>", headers: [{ name: "In-Reply-To", value: "<prev@b.c>" }, { name: "X-Big", value: "y".repeat(7000) }] };
    const atts = Array.from({ length: 100 }, (_, n) => ({ n, filename: "f".repeat(255), content_type: "application/octet-stream", size: 1, r2_key: `k${n}`, content_id: "c".repeat(255), related: false }));
    const p = inboundEventPayload({ id: "in_1", received_at: "2026-12-07T00:00:00.000Z", domain: "a.example.com", envelope_from: "a@b.c", envelope_to: "sales@a.example.com", subject: "s", size_bytes: 1, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, rule: null }, parsed, atts);
    const names = p.data.inbound.headers.map((h: any) => h.name);
    expect(names).toContain("In-Reply-To"); expect(names).not.toContain("X-Big");
    expect(p.data.inbound.headers_truncated).toBe(true);
  });
});

describe("keyed read of an inbound message", () => {
  async function received(opts: Parameters<typeof mime>[0] = {}) {
    const m = mail(mime({ html: "<p>Full</p>", text: "x".repeat(70_000), attachments: [{ name: "a.txt", type: "text/plain", content: "attached!" }], extraHeaders: { "Authentication-Results": AUTH, "In-Reply-To": "<prev@sender.example>" }, ...opts }));
    expect((await handleInbound(E, m)).outcome).toBe("webhook_queued");
    const rows = await inboundRows();
    return rows[rows.length - 1];
  }
  it("GET /api/inbound/:id returns the untruncated message, every header, auth, structured addresses and keyed links", async () => {
    const row = await received();
    const r = await get(`/api/inbound/${row.id}`);
    expect(r.status).toBe(200);
    const b = await r.json() as any;
    expect(b).toMatchObject({ object: "inbound", id: row.id, domain: "a.example.com", state: "webhook_queued", envelope: { from: "ann@sender.example", to: "sales@a.example.com" }, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, parsed: true, rule: { name: "to-shop" } });
    expect(b.text.length).toBeGreaterThanOrEqual(70_000); expect(b.html).toMatch(/<p>Full<\/p>/);
    expect(b.headers.some((h: any) => h.name === "In-Reply-To")).toBe(true);
    expect(b.headers_truncated).toBe(false);
    expect(b.from_addr).toEqual({ name: "Ann", address: "ann@sender.example" });
    expect(b.attachments[0]).toMatchObject({ n: 0, filename: "a.txt", size: 9, url: `https://courier.example.com/api/inbound/${row.id}/attachments/0` });
    expect(b.raw_url).toBe(`https://courier.example.com/api/inbound/${row.id}/raw`);
    expect(b.expires_at).toBeTruthy();
    // The webhook payload itself was cut; the GET was not.
    const d = await E.DB.prepare("SELECT payload_json FROM deliveries").first<any>();
    expect(JSON.parse(d.payload_json).data.inbound.truncated).toBe(true);
  });
  it("the attachment and the raw file are served with the key; a bad or missing key is 401; another app's key is 404", async () => {
    const row = await received();
    const a = await get(`/api/inbound/${row.id}/attachments/0`);
    expect(a.status).toBe(200); expect(await a.text()).toBe("attached!"); expect(a.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const raw = await get(`/api/inbound/${row.id}/raw`);
    expect(raw.status).toBe(200); expect(raw.headers.get("Content-Type")).toBe("message/rfc822"); expect(await raw.text()).toMatch(/In-Reply-To: <prev@sender.example>/);
    expect((await get(`/api/inbound/${row.id}`, null)).status).toBe(401);
    expect((await get(`/api/inbound/${row.id}/attachments/0`, null)).status).toBe(401);
    expect((await get(`/api/inbound/${row.id}/raw`, "cr_live_00000000_bad")).status).toBe(401);
    const other = await dash("POST", "/api/apps", { name: "other", grants: ["dom_a"] });
    for (const path of [`/api/inbound/${row.id}`, `/api/inbound/${row.id}/raw`, `/api/inbound/${row.id}/attachments/0`]) {
      const r = await get(path, other.body.key);
      expect(r.status).toBe(404); expect((await r.json() as any).name).toBe("not_found");
    }
    expect((await get(`/api/inbound/${row.id}/attachments/7`)).status).toBe(404);
    expect((await get(`/api/inbound/in_nope`)).status).toBe(404);
  });
  it("a signed link still works without a key, and a bad signature is not rescued by a key", async () => {
    const row = await received();
    const d = await E.DB.prepare("SELECT id FROM deliveries").first<any>();
    const hits: any[] = []; onOther(async (input, init) => { hits.push(JSON.parse(String(init?.body))); return new Response("ok"); });
    await onJob(jobMsg({ kind: "inbound.webhook", delivery_id: d.id }), { ...E, PUBLIC_HOST: "courier.example.com" } as typeof E);
    const url = hits[0].data.inbound.attachments[0].url as string;
    expect((await pub.request(url, {}, E)).status).toBe(200);
    expect((await pub.request(url.replace(/sig=.*/, "sig=AAAA"), { headers: { Authorization: `Bearer ${key}` } }, E)).status).toBe(404);
  });
  it("a message forwarded or stored without a webhook delivery is not readable with any key; an expired one is 404", async () => {
    await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "keep", match: "exact", local_part: "sales", action: "store" }] });
    await handleInbound(E, mail(mime({})));
    const [stored] = await inboundRows();
    expect(stored.outcome).toBe("stored");
    expect((await get(`/api/inbound/${stored.id}`)).status).toBe(404);
    await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "to-shop", match: "exact", local_part: "sales", action: "webhook", target: "shop" }] });
    const row = await received({ messageId: "<second@sender.example>" });
    expect((await get(`/api/inbound/${row.id}`)).status).toBe(200);
    await E.DB.prepare("UPDATE inbound SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1").bind(row.id).run();
    expect((await get(`/api/inbound/${row.id}`)).status).toBe(404);
    expect((await get(`/api/inbound/${row.id}/raw`)).status).toBe(404);
  });
  it("a message stored before (no structured fields in R2) reads back with nulls and empty lists", async () => {
    const row = await received();
    const o = (await E.R2.get(`inbound/${row.id}.json`).then((x) => x!.json())) as any;
    delete o.from_addr; delete o.reply_to; delete o.to_addrs; delete o.cc_addrs;
    await E.R2.put(`inbound/${row.id}.json`, JSON.stringify(o));
    const b = await (await get(`/api/inbound/${row.id}`)).json() as any;
    expect(b.from_addr).toBeNull(); expect(b.to_addrs).toEqual([]); expect(b.reply_to).toEqual([]);
    expect(b.from).toBe("Ann <ann@sender.example>");
  });
  it("the parsed object gone from R2 reads back as metadata only with a note", async () => {
    const row = await received();
    await E.R2.delete(`inbound/${row.id}.json`);
    const b = await (await get(`/api/inbound/${row.id}`)).json() as any;
    expect(b.parsed).toBe(false); expect(b.text).toBeNull(); expect(b.note).toMatch(/gone from R2/); expect(b.raw_url).toBeTruthy();
  });
});

describe("Message-ID of outbound mail", () => {
  it("the send response carries message_id next to id, the replay too, and every email.* event carries data.email.message_id", async () => {
    cfPlan({ result: { message_id: "<abc123@a.example.com>", queued: ["ann@example.org"] } });
    const r = await call(key, msg(), { "Idempotency-Key": "k1" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: expect.stringMatching(/^em_/), message_id: "<abc123@a.example.com>" });
    const replay = await call(key, msg(), { "Idempotency-Key": "k1" });
    expect(replay.body).toEqual(r.body); expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const d = await E.DB.prepare("SELECT payload_json FROM deliveries WHERE event_type = 'email.sent'").first<any>();
    expect(JSON.parse(d.payload_json).data.email).toMatchObject({ id: r.body.id, message_id: "<abc123@a.example.com>" });
    const g = await call(key, undefined, {}, "GET", `/api/emails/${r.body.id}`);
    expect(g.body.courier.rfc_message_id).toBe("<abc123@a.example.com>");
  });
  it("a later state change from Cloudflare's event stream carries the message id too (events.ts path)", async () => {
    cfPlan({ result: { message_id: "<ev1@a.example.com>", queued: ["ann@example.org"] } });
    const r = await call(key, msg());
    expect(r.status).toBe(200);
    await handleEvent(E, { type: "cf.email.sending.message.delivered", source: { type: "email.sending", zoneId: "zone1", domain: "a.example.com" }, payload: { eventId: "0190d0c4-7e9a-7b3c-9f12-1a2b3c4d5e6f", messageId: "<ev1@a.example.com>", sender: "orders@a.example.com", recipient: "ann@example.org", subject: "Order 1", terminal: true, delivery: { status: "delivered", provider: "gmail", deliveryTimeMs: 1, smtpStatusCode: "250", smtpResponse: "250 OK" } }, metadata: { accountId: "acct", eventSubscriptionId: "sub1", eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() } });
    const d = await E.DB.prepare("SELECT payload_json FROM deliveries WHERE event_type = 'email.delivered'").first<any>();
    expect(d).toBeTruthy();
    expect(JSON.parse(d.payload_json).data.email.message_id).toBe("<ev1@a.example.com>");
  });
  it("a refused send has no message id: the event says null", async () => {
    cfPlan({ status: 400, errors: [{ code: 10202, message: "email.sending.error.invalid_recipient" }] });
    const r = await call(key, msg());
    expect(r.status).toBeGreaterThanOrEqual(400); expect(r.status).toBeLessThan(500);
    const d = await E.DB.prepare("SELECT payload_json FROM deliveries WHERE event_type = 'email.failed'").first<any>();
    expect(JSON.parse(d.payload_json).data.email.message_id).toBeNull();
  });
});
