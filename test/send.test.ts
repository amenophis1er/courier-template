import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, IP, ACCOUNT, MESSAGE_ID, call, connect, appWithKey, msg, cfPlan, calls, resetFake, systemKey, systemCall } from "./send";
import { apply, RANK, type RecipientState } from "../src/send/apply";
import { parseSendRequest, canonical } from "../src/send/request";

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1");
  resetFake();
  await seedDomain("dom_a", "a.example.com");
  await seedDomain("dom_p", "p.example.com", false);
  await connect();
});

const attempt = (id: string) => E.DB.prepare("SELECT * FROM attempts WHERE id = ?1").bind(id).first<any>();
const recipients = (id: string) => E.DB.prepare("SELECT * FROM recipients WHERE attempt_id = ?1 ORDER BY address_norm").bind(id).all<any>().then((r) => r.results);
const rejections = () => E.DB.prepare("SELECT * FROM rejections").all<any>().then((r) => r.results);

describe("POST /api/emails: happy paths (spec §3.4, §3.5, §5.1)", () => {
  it("sends through the account-scoped REST API with the stored token and Ownsend headers; 200 {id}", async () => {
    const { app, key } = await appWithKey({ patch: { body_retention: false } });
    const r = await call(key, msg({ cc: "Bob <bob@example.org>", bcc: ["c@example.org"], reply_to: "help@a.example.com", headers: { "X-Case": "7", "In-Reply-To": "<x@y>" }, tags: [{ name: "k", value: "v" }] }));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: expect.stringMatching(/^em_/), message_id: expect.any(String) });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/email/sending/send`);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer cf-test-token-value");
    const sent = calls[0].body;
    expect(sent.from).toEqual({ address: "orders@a.example.com", name: "Shop" });
    expect(sent.to).toEqual([{ address: "ann@example.org", name: "Ann" }]);
    expect(sent.cc).toEqual([{ address: "bob@example.org", name: "Bob" }]);
    expect(sent.bcc).toEqual([{ address: "c@example.org" }]);
    expect(sent.reply_to).toBe("help@a.example.com");
    expect(sent.headers).toEqual({ "X-Case": "7", "In-Reply-To": "<x@y>", "X-Courier-Id": r.body.id, "X-Courier-App": "shop" });
    expect(sent.tags).toBeUndefined();
    const a = await attempt(r.body.id);
    expect(a).toMatchObject({ app_id: app.id, domain_id: "dom_a", state: "sent", recipient_count: 3, charged: 3, cf_message_id: MESSAGE_ID, rfc_message_id: MESSAGE_ID, response_status: 200, from_addr: "orders@a.example.com", from_name: "Shop", reply_to: "help@a.example.com", request_ip: IP, body_r2_key: null });
    expect(JSON.parse(a.tags_json)).toEqual([{ name: "k", value: "v" }]);
    expect(a.finished_at).toBeTruthy();
    const rc = await recipients(r.body.id);
    expect(rc.map((x: any) => [x.address_norm, x.field, x.status, x.terminal, x.rank])).toEqual([["ann@example.org", "to", "sent", 0, 1], ["bob@example.org", "cc", "sent", 0, 1], ["c@example.org", "bcc", "sent", 0, 1]]);
    expect(rc[0].next_check_at > rc[0].last_event_at).toBe(true);
    expect(await rejections()).toHaveLength(0);
  });

  it("maps delivered / permanent_bounces / suppressed_recipients onto recipients; partial still answers 200", async () => {
    const { key } = await appWithKey();
    cfPlan({ result: { delivered: ["ann@example.org"], queued: ["bob@example.org"], permanent_bounces: ["Dead@example.org"], suppressed_recipients: ["sup@example.org"] } });
    const r = await call(key, msg({ to: ["ann@example.org", "bob@example.org", "dead@example.org", "sup@example.org"] }));
    expect(r.status).toBe(200);
    expect((await attempt(r.body.id)).state).toBe("partial");
    const rc = await recipients(r.body.id);
    expect(rc.map((x: any) => [x.address_norm, x.status, x.terminal, x.next_check_at === null])).toEqual([
      ["ann@example.org", "delivered", 1, true], ["bob@example.org", "sent", 0, false], ["dead@example.org", "bounced_hard", 1, true], ["sup@example.org", "suppressed", 1, true],
    ]);
  });

  it("dedups recipients case-insensitively across fields (first field wins) and charges the deduplicated count", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    const r = await call(key, msg({ to: ["Ann@example.org", "bob@example.org"], cc: ["ann@example.org"], bcc: ["BOB@example.org", "c@example.org"] }));
    expect(r.status).toBe(200);
    const rc = await recipients(r.body.id);
    expect(rc.map((x: any) => [x.address_norm, x.field])).toEqual([["ann@example.org", "to"], ["bob@example.org", "to"], ["c@example.org", "bcc"]]);
    expect(calls[0].body.to).toHaveLength(2);
    expect(calls[0].body.cc).toBeUndefined();
    const b = await E.DB.prepare("SELECT used, limit_recipients FROM budgets WHERE app_id = ?1").bind(app.id).first<any>();
    expect(b).toEqual({ used: 3, limit_recipients: 10 });
    expect((await attempt(r.body.id)).charged).toBe(3);
  });

  it("the system app may send from any verified domain without a grant row (and never through a bearer key)", async () => {
    const now = new Date().toISOString();
    expect((await call(await systemKey(), msg({ from: "courier@a.example.com" }))).body.name).toBe("invalid_api_key"); // no key carries the system identity
    expect((await systemCall(msg({ from: "courier@p.example.com" }))).body.name).toBe("forbidden_sender");
    const s = await systemCall(msg({ from: "courier@a.example.com" }));
    expect(s.status).toBe(200);
    expect(now <= (await attempt(s.body.id)).created_at).toBe(true);
    expect((await attempt(s.body.id)).app_id).toBe("app_system");
  });

  it("stores the body in R2 only when the app retains bodies, with an expiry ≤ 7 days", async () => {
    const { key } = await appWithKey({ patch: { body_retention: true } });
    const r = await call(key, msg({ html: "<b>hi</b>" }));
    const a = await attempt(r.body.id);
    expect(a.body_r2_key).toBe(`bodies/${r.body.id}.json`);
    expect(new Date(a.body_expires_at).getTime() - Date.now()).toBeLessThanOrEqual(7 * 86400_000 + 5000);
    const obj = await E.R2.get(a.body_r2_key);
    expect(await obj!.json()).toEqual({ html: "<b>hi</b>", text: "hi" });
  });
});

describe("POST /api/emails: refusals before admission write a rejection, not an attempt (spec §3.4, §4, §5)", () => {
  const expectRejection = async (reason: string) => {
    const rj = await rejections();
    expect(rj).toHaveLength(1);
    expect(rj[0]).toMatchObject({ reason, request_ip: IP });
    expect(rj[0].key_prefix).toMatch(/^cr_live_/);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(0);
    expect(calls).toHaveLength(0);
  };

  it("kill switch → 503 sending_disabled for apps, but not for the system app", async () => {
    const { key } = await appWithKey();
    await E.DB.prepare("UPDATE settings SET kill_switch = 1 WHERE id = 1").run();
    try {
      const r = await call(key, msg());
      expect(r.status).toBe(503);
      expect(r.body.name).toBe("sending_disabled");
      await expectRejection("sending_disabled");
      expect((await systemCall(msg({ from: "courier@a.example.com" }))).status).toBe(200);
    } finally {
      await E.DB.prepare("UPDATE settings SET kill_switch = 0 WHERE id = 1").run();
    }
  });

  it("storage full → 503 storage_full", async () => {
    const { key } = await appWithKey();
    await E.DB.prepare("UPDATE settings SET db_size_bytes_last = ?1 WHERE id = 1").bind(9 * 1024 ** 3).run();
    try {
      const r = await call(key, msg());
      expect([r.status, r.body.name]).toEqual([503, "storage_full"]);
      // Above the 8 GB step the growth guard also stops recording rejections (spec §3.4): answered, not recorded.
      expect(await rejections()).toHaveLength(0);
      expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(0);
      expect(calls).toHaveLength(0);
    } finally { await E.DB.prepare("UPDATE settings SET db_size_bytes_last = NULL WHERE id = 1").run(); }
  });

  it("paused app → 403 app_paused", async () => {
    const { app, key } = await appWithKey();
    await dash("POST", `/api/apps/${app.id}/pause`, { reason: "incident" });
    const r = await call(key, msg());
    expect([r.status, r.body.name]).toEqual([403, "app_paused"]);
    expect(r.body.message).toContain("incident");
    await expectRejection("app_paused");
  });

  it("from on an ungranted, unverified or unknown domain → 403 forbidden_sender", async () => {
    const { key } = await appWithKey();
    for (const from of ["x@p.example.com", "x@other.example.com", "x@A.EXAMPLE.COM.evil.net"]) {
      const r = await call(key, msg({ from }));
      expect([r.status, r.body.name]).toEqual([403, "forbidden_sender"]);
    }
    const { app: app2, key: key2 } = await appWithKey({ name: "two", grants: ["dom_p"] });
    void app2;
    expect((await call(key2, msg({ from: "x@p.example.com" }))).body.name).toBe("forbidden_sender");
    expect(await rejections()).toHaveLength(4);
  });

  it("recipient restriction → 403 recipient_not_allowed naming the address", async () => {
    const { key } = await appWithKey({ patch: { recipient_allow: ["@example.org", "ceo@corp.example"] } });
    expect((await call(key, msg({ to: ["ann@example.org", "ceo@corp.example"] }))).status).toBe(200);
    const r = await call(key, msg({ to: ["ann@example.org"], bcc: ["Eve <eve@evil.example>"] }));
    expect([r.status, r.body.name]).toEqual([403, "recipient_not_allowed"]);
    expect(r.body.message).toContain("eve@evil.example");
    expect((await rejections())[0].detail).toBe("eve@evil.example");
  });

  it("validation failures → 422 validation_error naming the field; recorded as rejections", async () => {
    const { key } = await appWithKey();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ to: [] }, /^to /], [{ from: undefined }, /^from /], [{ subject: "" }, /^subject /], [{ subject: "a\r\nBcc: x" }, /^subject /],
      [{ text: undefined }, /html or text/], [{ reply_to: ["a@b.co", "c@d.co"] }, /^reply_to /], [{ scheduled_at: "2030-01-01" }, /^scheduled_at /],
      [{ react: "<X/>" }, /^react /], [{ headers: { From: "x" } }, /headers.From .*own field/], [{ headers: { "X-Courier-Id": "x" } }, /reserved/],
      [{ headers: { "Message-ID": "<a@b>" } }, /allowlist/], [{ headers: { "X-A": "a\nb" } }, /line breaks/], [{ headers: { Subject: "x" } }, /own field/],
      [{ to: Array.from({ length: 51 }, (_, i) => `u${i}@example.org`) }, /at most 50/], [{ attachments: [{ filename: "a.txt" }] }, /exactly one of content/],
      [{ attachments: [{ filename: "a.txt", content: "not base64!!" }] }, /base64/], [{ attachments: [{ filename: "../x", content: "aGk=" }] }, /filename/],
      [{ tags: [{ name: 1 }] }, /tags\[0\]/], [{ from: "Bcc: x <a@a.example.com>" }, /^from /], [{ to: "ann@example.org\r\nBcc: z@z.z" }, /^to /],
    ];
    for (const [over, re] of cases) {
      const r = await call(key, msg(over));
      expect([r.status, r.body.name], JSON.stringify(over)).toEqual([422, "validation_error"]);
      expect(r.body.message, JSON.stringify(over)).toMatch(re);
    }
    expect(await rejections()).toHaveLength(cases.length);
    expect(calls).toHaveLength(0);
  });

  it("malformed JSON → 400 invalid_parameter; bad Idempotency-Key → 400 invalid_idempotency_key", async () => {
    const { key } = await appWithKey();
    expect((await call(key, "{nope")).body).toMatchObject({ statusCode: 400, name: "invalid_parameter" });
    expect((await call(key, "[1]")).body.name).toBe("invalid_parameter");
    const r = await call(key, msg(), { "Idempotency-Key": "x".repeat(257) });
    expect([r.status, r.body.name]).toEqual([400, "invalid_idempotency_key"]);
    expect((await call(key, msg(), { "Idempotency-Key": "" })).body.name).toBe("invalid_idempotency_key");
  });

  it("all recipients suppressed (cache) → 422; a partly suppressed list sends the rest and keeps the suppressed as rows, uncharged", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 100 } });
    const now = new Date().toISOString();
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, synced_at, created_at) VALUES ('ann@example.org', 'account', 'hard bounce', 'cloudflare', ?1, ?1), ('dom@example.org', 'a.example.com', 'complaint', 'cloudflare', ?1, ?1), ('other@example.org', 'z.example.com', 'x', 'y', ?1, ?1), ('old@example.org', 'account', 'x', 'y', ?1, ?1)").bind(now).run();
    await E.DB.prepare("UPDATE suppressions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE address_norm = 'old@example.org'").run();
    const r = await call(key, msg({ to: ["ANN@example.org", "dom@example.org"] }));
    expect([r.status, r.body.name]).toEqual([422, "all_recipients_suppressed"]);
    const ok = await call(key, msg({ to: ["ann@example.org", "other@example.org", "old@example.org", "new@example.org"] }));
    expect(ok.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.to.map((a: any) => a.address)).toEqual(["other@example.org", "old@example.org", "new@example.org"]);
    const rc = await recipients(ok.body.id);
    expect(rc.find((x: any) => x.address_norm === "ann@example.org")).toMatchObject({ status: "suppressed", terminal: 1, rank: 6 });
    expect((await attempt(ok.body.id))).toMatchObject({ state: "partial", recipient_count: 4, charged: 3 });
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(3);
  });
});

describe("admission: budgets, bursts, idempotency (spec §3.4 Batches A/B)", () => {
  it("daily budget: charged per recipient, refused at the limit with 429, refunded exactly once on refusal and on failure", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 5 } });
    expect((await call(key, msg({ to: ["a@x.org", "b@x.org", "c@x.org"] }))).status).toBe(200);
    const r = await call(key, msg({ to: ["d@x.org", "e@x.org", "f@x.org"] }));
    expect([r.status, r.body.name]).toEqual([429, "daily_quota_exceeded"]);
    const used = async () => (await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used;
    expect(await used()).toBe(3);
    const rejected = await E.DB.prepare("SELECT * FROM attempts WHERE state = 'rejected'").first<any>();
    expect(rejected).toMatchObject({ reason: "daily_quota_exceeded", charged: 3 });
    expect(rejected.refunded_at).toBeTruthy();
    expect((await recipients(rejected.id)).every((x: any) => x.status === "rejected" && x.terminal === 1)).toBe(true);
    // Failure at Cloudflare refunds too, once.
    cfPlan({ status: 403, errors: [{ code: 10203, message: "email.sending.error.email.sending_disabled" }] });
    const f = await call(key, msg({ to: ["g@x.org", "h@x.org"] }));
    expect([f.status, f.body.name]).toEqual([502, "provider_error"]);
    expect(f.body.message).toContain("10203");
    expect(await used()).toBe(3);
    const failed = await E.DB.prepare("SELECT * FROM attempts WHERE state = 'failed'").first<any>();
    expect(failed).toMatchObject({ cf_error_code: "10203", reason: "provider_error", response_status: 403 });
    expect((await recipients(failed.id)).every((x: any) => x.status === "failed" && x.terminal === 1)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("budget is exact under concurrency: 8 parallel 1-recipient sends against a budget of 5 admit exactly 5", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 5 } });
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => call(key, msg({ to: [`u${i}@x.org`], subject: `s${i}` }))));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(5);
    expect(rs.filter((r) => r.status === 429)).toHaveLength(3);
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(5);
    expect(calls).toHaveLength(5);
  });

  it("burst: 429 rate_limit_exceeded with Retry-After once the per-minute count is reached; never refunded", async () => {
    const { app, key } = await appWithKey({ patch: { burst_per_minute: 2 } });
    expect((await call(key, msg({ subject: "1" }))).status).toBe(200);
    expect((await call(key, msg({ subject: "2" }))).status).toBe(200);
    const r = await call(key, msg({ subject: "3" }));
    expect([r.status, r.body.name]).toEqual([429, "rate_limit_exceeded"]);
    expect(Number(r.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(Number(r.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    expect((await E.DB.prepare("SELECT used FROM bursts WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(2);
  });

  it("Idempotency-Key: replay with Idempotent-Replayed, conflict on a different body, expired rows reusable", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    const a = await call(key, msg(), { "Idempotency-Key": "k1" });
    expect(a.status).toBe(200);
    const b = await call(key, msg(), { "Idempotency-Key": "k1" });
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(b.headers.get("Idempotent-Replayed")).toBe("true");
    expect(a.headers.get("Idempotent-Replayed")).toBeNull();
    const c = await call(key, msg({ subject: "different" }), { "Idempotency-Key": "k1" });
    expect([c.status, c.body.name]).toEqual([409, "invalid_idempotent_request"]);
    expect(calls).toHaveLength(1);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(1);
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(1);
    // A replay ignores a later pause (a replay is a read).
    await dash("POST", `/api/apps/${app.id}/pause`, { reason: "x" });
    const d = await call(key, msg(), { "Idempotency-Key": "k1" });
    expect(d.status).toBe(200);
    expect(d.headers.get("Idempotent-Replayed")).toBe("true");
    await dash("POST", `/api/apps/${app.id}/resume`);
    // Expired row: the key is reusable with a different body.
    await E.DB.prepare("UPDATE idem SET expires_at = '2000-01-01T00:00:00.000Z' WHERE key = 'k:k1'").run();
    const e = await call(key, msg({ subject: "different" }), { "Idempotency-Key": "k1" });
    expect(e.status).toBe(200);
    expect(e.body.id).not.toBe(a.body.id);
    expect(calls).toHaveLength(2);
    // Keys are per app.
    const other = await appWithKey({ name: "other" });
    expect((await call(other.key, msg({ subject: "different" }), { "Idempotency-Key": "k1" })).status).toBe(200);
  });

  it("a replayed error replays the error; a replayed unknown returns the attempt's current state", async () => {
    const { key } = await appWithKey();
    cfPlan({ status: 400, errors: [{ code: 10202, message: "email.sending.error.email.invalid" }] });
    const a = await call(key, msg(), { "Idempotency-Key": "bad" });
    expect([a.status, a.body.name]).toEqual([422, "validation_error"]);
    const b = await call(key, msg(), { "Idempotency-Key": "bad" });
    expect([b.status, b.body.name, b.headers.get("Idempotent-Replayed")]).toEqual([422, "validation_error", "true"]);
    expect(calls).toHaveLength(1);
    cfPlan({ throw: true });
    const u = await call(key, msg({ subject: "u" }), { "Idempotency-Key": "unk" });
    expect(u.status).toBe(202);
    expect(u.body).toEqual({ id: expect.stringMatching(/^em_/), status: "unknown" });
    const u2 = await call(key, msg({ subject: "u" }), { "Idempotency-Key": "unk" });
    expect(u2.status).toBe(202);
    expect(u2.body.status).toBe("unknown");
    // Reconciliation later learns it was sent: the replay now says 200 {id}.
    await E.DB.prepare("UPDATE attempts SET state = 'sent' WHERE id = ?1").bind(u.body.id).run();
    const u3 = await call(key, msg({ subject: "u" }), { "Idempotency-Key": "unk" });
    expect([u3.status, u3.body]).toEqual([200, { id: u.body.id }]);
  });

  it("concurrent requests with one key: exactly one send, the others replay or report the in-flight claim; budget charged once", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    cfPlan({ delay: 150 });
    const rs = await Promise.all(Array.from({ length: 6 }, () => call(key, msg(), { "Idempotency-Key": "race" })));
    const ok = rs.filter((r) => r.status === 200);
    const inflight = rs.filter((r) => r.status === 409 && r.body.name === "concurrent_idempotent_requests");
    expect(ok.length + inflight.length).toBe(6);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => r.body.id)).size).toBe(1);
    expect(calls).toHaveLength(1);
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(1);
    const atts = await E.DB.prepare("SELECT state, refunded_at FROM attempts ORDER BY state").all<any>();
    expect(atts.results.filter((x: any) => x.state === "sent")).toHaveLength(1);
    expect(atts.results.filter((x: any) => x.state === "rejected").every((x: any) => x.refunded_at)).toBe(true);
  });

  it("headerless: an identical body within 60 s replays instead of sending twice", async () => {
    const { key } = await appWithKey();
    const a = await call(key, msg());
    const b = await call(key, msg());
    expect([b.status, b.body, b.headers.get("Idempotent-Replayed")]).toEqual([200, a.body, "true"]);
    expect(calls).toHaveLength(1);
    expect((await call(key, msg({ subject: "another" }))).body.id).not.toBe(a.body.id);
    expect(calls).toHaveLength(2);
  });
});

describe("Cloudflare outcomes (spec §4 rule 8, §5 mapping)", () => {
  it("timeout → 202 unknown; attempt and recipients unknown with a recheck time; budget kept", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    const { timing } = await import("../src/send/send");
    expect(timing.sendTimeoutMs).toBe(15_000);
    timing.sendTimeoutMs = 40;
    cfPlan({ delay: 5_000 });
    const t0 = Date.now();
    let r;
    try { r = await call(key, msg()); } finally { timing.sendTimeoutMs = 15_000; }
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ id: expect.stringMatching(/^em_/), status: "unknown" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal?.aborted).toBe(true);
    const a = await attempt(r.body.id);
    expect(a).toMatchObject({ state: "unknown", refunded_at: null });
    const rc = await recipients(r.body.id);
    expect(rc[0]).toMatchObject({ status: "unknown", terminal: 0, rank: 2 });
    expect(rc[0].next_check_at).toBeTruthy();
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(1);
    // A 5xx without JSON and a 2xx without a message id are unknown too, never refusals.
    cfPlan({ raw: "upstream unavailable", status: 503 });
    expect((await call(key, msg({ subject: "b" }))).status).toBe(202);
    cfPlan({ raw: '{"success":true,"errors":[],"messages":[]}', status: 200 });
    const c = await call(key, msg({ subject: "c" }));
    expect(c.status).toBe(202);
    expect((await attempt(c.body.id)).reason).toContain("without a message id");
    cfPlan({ raw: '{"success":true,"errors":[],"messages":[],"result":null}', status: 200 });
    expect((await call(key, msg({ subject: "d" }))).status).toBe(202);
    cfPlan({ raw: '{"success":true,"errors":[],"messa', status: 200 });
    expect((await call(key, msg({ subject: "e" }))).status).toBe(202);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts WHERE state = 'unknown'").first<any>()).n).toBe(5);
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(5);
  });

  it("network error → 202 unknown; 5xx JSON → unknown", async () => {
    const { key } = await appWithKey();
    cfPlan({ throw: true });
    expect((await call(key, msg())).status).toBe(202);
    cfPlan({ status: 500, errors: [{ code: 10002, message: "email.sending.error.internal_server" }] });
    expect((await call(key, msg({ subject: "b" }))).status).toBe(202);
  });

  it("refusals map: 429 → provider_quota_exceeded + Retry-After; 10205 → all_recipients_suppressed; 10200 → validation_error; 10204 → forbidden_sender; 401 → provider_error", async () => {
    const { key } = await appWithKey();
    const cases: [number, number, number, string][] = [
      [429, 10004, 429, "provider_quota_exceeded"], [400, 10205, 422, "all_recipients_suppressed"], [400, 10200, 422, "validation_error"],
      [403, 10204, 403, "forbidden_sender"], [409, 10206, 403, "forbidden_sender"], [401, 10101, 502, "provider_error"], [403, 10207, 502, "provider_error"],
    ];
    for (const [i, [hs, code, es, name]] of cases.entries()) {
      cfPlan({ status: hs, errors: [{ code, message: `code-${code}` }] });
      const r = await call(key, msg({ subject: `c${i}` }));
      expect([r.status, r.body.name], String(code)).toEqual([es, name]);
      if (name === "provider_quota_exceeded") expect(r.headers.get("Retry-After")).toBe("60");
      if (name === "provider_error") expect(r.body.message).toContain(String(code));
    }
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts WHERE state = 'failed'").first<any>()).n).toBe(cases.length);
  });

  it("no token stored → 503 not_connected after admission, attempt rejected and refunded", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    await E.KV.delete("token:v1");
    const r = await call(key, msg());
    expect([r.status, r.body.name]).toEqual([503, "not_connected"]);
    expect((await E.DB.prepare("SELECT state FROM attempts").first<any>()).state).toBe("rejected");
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(0);
  });

  it("orphan events stored before the response are attached and applied by rank", async () => {
    const { key } = await appWithKey();
    const now = new Date().toISOString();
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, payload_json, event_at, received_at) VALUES ('ev1', ?1, 'ann@example.org', 'message.bounced', 1, '{\"bounce\":{\"type\":\"hard\",\"reason\":\"550 5.1.1 no such user\"}}', ?2, ?2)").bind(MESSAGE_ID, now).run();
    const r = await call(key, msg());
    expect(r.status).toBe(200);
    const ev = await E.DB.prepare("SELECT attempt_id, recipient_id FROM events WHERE id = 'ev1'").first<any>();
    expect(ev.attempt_id).toBe(r.body.id);
    const rc = await recipients(r.body.id);
    expect(ev.recipient_id).toBe(rc[0].id);
    expect(rc[0]).toMatchObject({ status: "bounced_hard", terminal: 1, rank: 6, reason: "550 5.1.1 no such user" });
  });
});

describe("attachments", () => {
  it("inline base64 passes through with type and disposition; url attachments are fetched under the SSRF policy without redirects", async () => {
    const { key } = await appWithKey();
    let urlPlan: Plan2 = { status: 200, body: "PDFDATA", type: "application/pdf" };
    const prev = calls.length;
    const { outbound } = await import("../src/outbound");
    const base = outbound.fetch;
    outbound.fetch = async (i, init) => {
      const u = String(i);
      if (u.startsWith("https://files.example.org/")) {
        if (urlPlan.status >= 300 && urlPlan.status < 400) return new Response(null, { status: urlPlan.status, headers: { Location: "https://x" } });
        return new Response(urlPlan.body, { status: urlPlan.status, headers: { "content-type": urlPlan.type } });
      }
      return base(i, init);
    };
    try {
      const r = await call(key, msg({ attachments: [{ filename: "a.txt", content: "aGk=", content_type: "text/plain" }, { filename: "logo.png", content: "aGk=", content_id: "logo" }, { filename: "r.pdf", path: "https://files.example.org/r.pdf" }] }));
      expect(r.status).toBe(200);
      const sent = calls[calls.length - 1].body.attachments;
      expect(sent).toEqual([
        { filename: "a.txt", content: "aGk=", type: "text/plain", disposition: "attachment" },
        { filename: "logo.png", content: "aGk=", content_id: "logo", disposition: "inline" },
        { filename: "r.pdf", content: btoa("PDFDATA"), type: "application/pdf", disposition: "attachment" },
      ]);
      const a = await attempt(r.body.id);
      expect(JSON.parse(a.attachments_json)).toEqual([
        { filename: "a.txt", size: 2, content_type: "text/plain", content_id: null, source: "inline" },
        { filename: "logo.png", size: 2, content_type: null, content_id: "logo", source: "inline" },
        { filename: "r.pdf", size: 7, content_type: "application/pdf", content_id: null, source: "url" },
      ]);
      expect(a.attachments_json).not.toContain("aGk=");
      urlPlan = { status: 302, body: "", type: "" };
      const red = await call(key, msg({ subject: "r", attachments: [{ filename: "r.pdf", path: "https://files.example.org/r.pdf" }] }));
      expect([red.status, red.body.name]).toEqual([422, "validation_error"]);
      expect(red.body.message).toContain("redirect");
      for (const path of ["http://files.example.org/a", "https://127.0.0.1/a", "https://localhost./a", "https://files.internal/a", "https://user:pw@files.example.org/a", "https://courier.example.com/app/x"]) {
        const bad = await call(key, msg({ subject: path, attachments: [{ filename: "a", path }] }));
        expect([bad.status, bad.body.name], path).toEqual([422, "validation_error"]);
      }
      expect(calls.length - prev).toBe(1);
    } finally { outbound.fetch = base; }
  });
  interface Plan2 { status: number; body: string; type: string }
});

describe("transition function apply() (spec §3.5)", () => {
  const st = (status: RecipientState["status"], terminal = false, at: string | null = null): RecipientState => ({ status, terminal, rank: RANK[status], last_event_at: at, stale: true, reason: null, next_check_at: null });
  it("applies to non-terminal, applies terminal higher rank, applies complained always, ignores older non-terminal and lower terminal", () => {
    expect(apply(st("accepted"), { status: "sent", terminal: false, at: "2026-01-01T00:00:00.000Z", source: "response" })).toMatchObject({ status: "sent", stale: false, next_check_at: "2026-01-01T02:00:00.000Z" });
    expect(apply(st("delivered", true, "2026-01-01T00:00:00.000Z"), { status: "deferred", terminal: false, at: "2026-01-01T01:00:00.000Z", source: "event" })).toBeNull();
    expect(apply(st("delivered", true), { status: "bounced_hard", terminal: true, at: "2026-01-01T01:00:00.000Z", source: "event" })).toMatchObject({ status: "bounced_hard", next_check_at: null });
    expect(apply(st("bounced_hard", true), { status: "delivered", terminal: true, at: "2026-01-01T01:00:00.000Z", source: "event" })).toBeNull();
    expect(apply(st("delivered", true), { status: "complained", terminal: true, at: "2026-01-02T00:00:00.000Z", source: "event" })).toMatchObject({ status: "complained" });
    expect(apply(st("deferred", false, "2026-01-01T05:00:00.000Z"), { status: "sent", terminal: false, at: "2026-01-01T04:00:00.000Z", source: "event" })).toBeNull();
    expect(apply(st("sent", false, "2026-01-01T05:00:00.000Z"), { status: "bounced_soft", terminal: true, at: "2026-01-01T04:00:00.000Z", source: "event" })).toMatchObject({ status: "bounced_soft", terminal: true });
  });
  it("fingerprints are canonical (key order independent) and include every field", async () => {
    const a = await parseSendRequest({ from: "a@a.example.com", to: "b@b.org", subject: "s", text: "t" });
    const b = await parseSendRequest({ text: "t", subject: "s", to: "b@b.org", from: "a@a.example.com" });
    const c = await parseSendRequest({ from: "a@a.example.com", to: "b@b.org", subject: "s", text: "t2" });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
    expect(canonical({ b: [1, { d: 2, c: 3 }], a: null })).toBe('{"a":null,"b":[1,{"c":3,"d":2}]}');
  });
});

describe("review round 1: gaps and regressions pinned", () => {
  it("6, 11 and exactly 50 recipients are admitted and written (VALUES rows, not compound selects)", async () => {
    const { key } = await appWithKey();
    for (const n of [6, 11, 50]) {
      const r = await call(key, msg({ subject: `n${n}`, to: Array.from({ length: n }, (_, i) => `u${i}@example.org`) }));
      expect(r.status, String(n)).toBe(200);
      expect((await recipients(r.body.id)).length).toBe(n);
      expect((await attempt(r.body.id)).recipient_count).toBe(n);
    }
  });

  it("idempotency losers never refund a budget they did not charge: budget 1, three concurrent same-key requests", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 1, burst_per_minute: 5 } });
    cfPlan({ delay: 100 });
    const rs = await Promise.all(Array.from({ length: 3 }, () => call(key, msg(), { "Idempotency-Key": "one" })));
    expect(rs.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    expect(calls).toHaveLength(1);
    const b = await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>();
    expect(b.used).toBe(1);
    // Losers also give their burst slot back (A14): only the winner holds one.
    expect((await E.DB.prepare("SELECT used FROM bursts WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(1);
  });

  it("@domain restriction matches the domain exactly, never a suffix or a superdomain", async () => {
    const { key } = await appWithKey({ patch: { recipient_allow: ["@example.org"] } });
    for (const to of ["evil@notexample.org", "a@sub.example.org", "a@example.org.evil", "a@example.orgx"]) {
      const r = await call(key, msg({ to }));
      expect([r.status, r.body.name], to).toEqual([403, "recipient_not_allowed"]);
    }
    expect((await call(key, msg({ to: "ok@EXAMPLE.org" }))).status).toBe(200);
  });

  it("a non-Cloudflare failure between admission and the call (undecryptable token) undoes admission: refund, rejected, claim released", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    const rec = JSON.parse((await E.KV.get("token:v1"))!) as { ciphertext: string };
    await E.KV.put("token:v1", JSON.stringify({ ...rec, ciphertext: rec.ciphertext.slice(0, -4) + "AAAA" }));
    const r = await call(key, msg(), { "Idempotency-Key": "k" });
    expect(r.status).toBe(500);
    expect(calls).toHaveLength(0);
    expect((await E.DB.prepare("SELECT state, refunded_at FROM attempts").first<any>())).toMatchObject({ state: "rejected" });
    expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(0);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM idem").first<any>()).n).toBe(0);
    await connect();
    expect((await call(key, msg(), { "Idempotency-Key": "k" })).status).toBe(200);
  });

  it("a claim whose owner died is not a 409 forever: after 2 min it answers with the attempt's current state", async () => {
    const { key } = await appWithKey();
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 3 * 60_000).toISOString();
    const { parseSendRequest } = await import("../src/send/request");
    const fp = (await parseSendRequest(msg())).fingerprint;
    await E.DB.prepare("INSERT INTO attempts (id, app_id, from_addr, subject, recipient_count, state, created_at, updated_at) VALUES ('em_dead', (SELECT id FROM apps WHERE name = 'shop'), 'x@a.example.com', 's', 1, 'accepted', ?1, ?1)").bind(old).run();
    await E.DB.prepare("INSERT INTO idem (app_id, key, fingerprint, attempt_id, state, expires_at, created_at) VALUES ((SELECT id FROM apps WHERE name = 'shop'), 'k:dead', ?1, 'em_dead', 'claimed', ?2, ?3)").bind(fp, new Date(Date.now() + 3600_000).toISOString(), now).run();
    // Young claim: still in flight.
    expect((await call(key, msg(), { "Idempotency-Key": "dead" })).body.name).toBe("concurrent_idempotent_requests");
    await E.DB.prepare("UPDATE idem SET created_at = ?1 WHERE key = 'k:dead'").bind(old).run();
    const r = await call(key, msg(), { "Idempotency-Key": "dead" });
    expect([r.status, r.body, r.headers.get("Idempotent-Replayed")]).toEqual([202, { id: "em_dead", status: "unknown" }, "true"]);
    await E.DB.prepare("UPDATE attempts SET state = 'sent' WHERE id = 'em_dead'").run();
    expect((await call(key, msg(), { "Idempotency-Key": "dead" })).body).toEqual({ id: "em_dead" });
    await E.DB.prepare("UPDATE attempts SET state = 'failed' WHERE id = 'em_dead'").run();
    expect((await call(key, msg(), { "Idempotency-Key": "dead" })).body.name).toBe("provider_error");
    expect(calls).toHaveLength(0);
  });

  it("gates closed between the pre-check and Batch A are caught in SQL: a pause landing during a slow attachment fetch refuses the send", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    const { outbound } = await import("../src/outbound");
    const base = outbound.fetch;
    outbound.fetch = async (i, init) => {
      if (String(i).startsWith("https://files.example.org/")) { await dash("POST", `/api/apps/${app.id}/pause`, { reason: "mid-flight" }); return new Response("x", { status: 200, headers: { "content-type": "text/plain" } }); }
      return base(i, init);
    };
    try {
      const r = await call(key, msg({ attachments: [{ filename: "a.txt", path: "https://files.example.org/a.txt" }] }));
      expect([r.status, r.body.name]).toEqual([403, "app_paused"]);
      expect(calls).toHaveLength(0);
      expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(0);
      expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(0);
      expect((await E.DB.prepare("SELECT count(*) AS n FROM idem").first<any>()).n).toBe(0);
      expect((await rejections()).map((x: any) => x.reason)).toEqual(["app_paused"]);
    } finally { outbound.fetch = base; }
  });

  it("a domain that is verified but has not confirmed suppression dropping is not sendable (§3.2)", async () => {
    const { key } = await appWithKey();
    await E.DB.prepare("UPDATE domains SET drop_suppressed_confirmed_at = NULL WHERE id = 'dom_a'").run();
    const r = await call(key, msg());
    expect([r.status, r.body.name]).toEqual([403, "forbidden_sender"]);
    expect(r.body.message).toContain("suppression");
  });

  it("when every `to` is cache-suppressed but a cc survives, the payload omits `to` and the send goes out", async () => {
    const { key } = await appWithKey();
    const now = new Date().toISOString();
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, synced_at, created_at) VALUES ('ann@example.org', 'account', ?1, ?1)").bind(now).run();
    const r = await call(key, msg({ cc: "bob@example.org" }));
    expect(r.status).toBe(200);
    expect(calls[0].body.to).toBeUndefined();
    expect(calls[0].body.cc).toEqual([{ address: "bob@example.org" }]);
    expect((await attempt(r.body.id)).state).toBe("partial");
  });

  it("recipients Cloudflare does not name become unknown (rechecked), and the attempt is partial", async () => {
    const { key } = await appWithKey();
    cfPlan({ result: { queued: ["ann@example.org"] } });
    const r = await call(key, msg({ to: ["ann@example.org", "bob@example.org"] }));
    expect(r.status).toBe(200);
    const rc = await recipients(r.body.id);
    expect(rc.map((x: any) => [x.address_norm, x.status, x.rank])).toEqual([["ann@example.org", "sent", 1], ["bob@example.org", "unknown", 2]]);
    expect(rc[1].next_check_at).toBeTruthy();
    expect((await attempt(r.body.id)).state).toBe("partial");
  });

  it("orphan events: soft bounces stay soft and a later delivery wins; equal-rank terminal evidence is ignored; replayed 429 keeps Retry-After", async () => {
    const { key } = await appWithKey();
    const t0 = new Date(Date.now() - 1000).toISOString();
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, payload_json, event_at, received_at) VALUES ('s1', ?1, 'ann@example.org', 'message.bounced', 1, '{\"bounce\":{\"type\":\"soft\",\"reason\":\"421 try later\"}}', ?2, ?2), ('d1', ?1, 'ann@example.org', 'message.delivered', NULL, '{\"delivery\":{\"status\":\"ok\"}}', ?3, ?3)").bind(MESSAGE_ID, t0, new Date(Date.now() - 500).toISOString()).run();
    const r = await call(key, msg());
    const rc = await recipients(r.body.id);
    expect(rc[0]).toMatchObject({ status: "delivered", terminal: 1, rank: 5 });
    const st = (status: any, rank: number): RecipientState => ({ status, terminal: true, rank, last_event_at: "2026-01-01T00:00:00.000Z", stale: false, reason: null, next_check_at: null });
    expect(apply(st("failed", 6), { status: "bounced_hard", terminal: true, at: "2026-01-02T00:00:00.000Z", source: "event" })).toBeNull();
    cfPlan({ status: 429, errors: [{ code: 10004, message: "email.sending.error.throttled" }] });
    const a = await call(key, msg({ subject: "q" }), { "Idempotency-Key": "q" });
    const b = await call(key, msg({ subject: "q" }), { "Idempotency-Key": "q" });
    expect([a.headers.get("Retry-After"), b.headers.get("Retry-After"), b.headers.get("Idempotent-Replayed"), b.status]).toEqual(["60", "60", "true", 429]);
  });

  it("validation bounds pinned: 21 non-X headers, duplicate header by case, X_ underscore allowed, bare X- refused, tags bounded, base64url normalised", async () => {
    const { key } = await appWithKey();
    const many: Record<string, string> = {};
    for (const h of ["In-Reply-To", "References", "Thread-Index", "Thread-Topic", "List-Unsubscribe", "List-Unsubscribe-Post", "List-Id", "List-Archive", "List-Help", "List-Owner", "List-Post", "List-Subscribe", "Precedence", "Auto-Submitted", "Content-Language", "Keywords", "Comments", "Importance", "Priority", "Sensitivity", "Organization"]) many[h] = "x";
    expect(Object.keys(many)).toHaveLength(21);
    expect((await call(key, msg({ headers: many }))).body.message).toContain("at most 20 non-X");
    expect((await call(key, msg({ headers: { "X-A": "1", "x-a": "2" } }))).body.message).toContain("given twice");
    expect((await call(key, msg({ headers: { "X-": "1" } }))).body.message).toContain("not a valid header name");
    expect((await call(key, msg({ headers: { "X-My_Header": "1" } }))).status).toBe(200);
    expect((await call(key, msg({ subject: "t1", tags: [{ name: "a", value: "v".repeat(257) }] }))).body.message).toContain("256 bytes");
    expect((await call(key, msg({ subject: "t2", tags: [{ name: "a", value: "v", extra: 1 }] }))).body.message).toContain("tags[0].extra");
    const r = await call(key, msg({ subject: "t3", attachments: [{ filename: "a.bin", content: "a-_=" }] }));
    expect(r.status).toBe(200);
    expect(calls[calls.length - 1].body.attachments[0].content).toBe("a+/=");
  });

  it("URL attachments: byte cap enforced while streaming, base64 inflation counted, size_bytes includes them, blocked URLs never fetched, pre-admission refusals recorded", async () => {
    const { key } = await appWithKey();
    const { outbound } = await import("../src/outbound");
    const base = outbound.fetch;
    let fetched = 0;
    let size = 100;
    outbound.fetch = async (i, init) => {
      if (String(i).startsWith("https://files.example.org/")) {
        fetched++;
        expect(init?.redirect).toBe("manual");
        const chunk = new Uint8Array(64 * 1024);
        let left = size;
        const stream = new ReadableStream<Uint8Array>({ pull(c) { if (left <= 0) { c.close(); return; } const n = Math.min(left, chunk.length); c.enqueue(chunk.subarray(0, n)); left -= n; } });
        return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return base(i, init);
    };
    try {
      const ok = await call(key, msg({ attachments: [{ filename: "a.bin", path: "https://files.example.org/a" }] }));
      expect(ok.status).toBe(200);
      expect((await attempt(ok.body.id)).size_bytes).toBeGreaterThan(100 * 4 / 3);
      size = 20 * 1024 * 1024; // 20 MiB raw → 26.7 MiB base64: over the cap
      const big = await call(key, msg({ subject: "big", attachments: [{ filename: "a.bin", path: "https://files.example.org/a" }] }));
      expect([big.status, big.body.name]).toEqual([422, "validation_error"]);
      expect(big.body.message).toMatch(/25 MiB|exceeds/);
      const before = fetched;
      for (const path of ["http://files.example.org/a", "https://127.0.0.1/a", "https://courier.example.com/x"]) {
        const bad = await call(key, msg({ subject: path, attachments: [{ filename: "a", path }] }));
        expect(bad.status, path).toBe(422);
      }
      expect(fetched).toBe(before);
      const rj = await rejections();
      expect(rj.filter((x: any) => x.reason === "validation_error").length).toBe(4);
    } finally { outbound.fetch = base; }
  });

  it("mapRefusal relays Cloudflare's code and machine message only; prose stays in the Log", async () => {
    const { key } = await appWithKey();
    cfPlan({ status: 403, errors: [{ code: 10204, message: "Sender domain x.example is not configured on account acct0123456789abcdef" }] });
    const r = await call(key, msg());
    expect([r.status, r.body.name]).toEqual([403, "forbidden_sender"]);
    expect(r.body.message).toContain("10204");
    expect(r.body.message).not.toContain("acct0123456789abcdef");
    expect(r.body.message).not.toContain("x.example");
    const a = await E.DB.prepare("SELECT cf_error_text FROM attempts").first<any>();
    expect(a.cf_error_text).toContain("acct0123456789abcdef");
    cfPlan({ status: 400, errors: [{ code: 10202, message: "email.sending.error.email.invalid" }] });
    expect((await call(key, msg({ subject: "m" }))).body.message).toContain("email.sending.error.email.invalid");
  });

  it("the send deadline covers a stalled body; orphan writes are guarded by the state they were computed from; a failing orphan apply does not fail the send", async () => {
    const { key } = await appWithKey();
    const { timing, recipientUpdate } = await import("../src/send/send");
    const { outbound } = await import("../src/outbound");
    const base = outbound.fetch;
    outbound.fetch = async (i, init) => {
      if (String(i).includes("/email/sending/send")) {
        calls.push({ url: String(i), init: init ?? {}, body: JSON.parse(init!.body as string) });
        // A body that never completes; the fetch abort signal must end the read (the real fetch does this itself).
        const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"success":true,')); init?.signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch {} }); } });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      }
      return base(i, init);
    };
    timing.sendTimeoutMs = 100;
    try {
      const t0 = Date.now();
      const r = await call(key, msg());
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(r.status).toBe(202);
    } finally { timing.sendTimeoutMs = 15_000; outbound.fetch = base; }
    // Guarded write: a wrong "previous state" makes the update a no-op.
    const ok = await call(key, msg({ subject: "g" }));
    const rc = await recipients(ok.body.id);
    const now = new Date().toISOString();
    const st = { status: "delivered" as const, terminal: true, rank: 5, last_event_at: now, stale: false, reason: null, next_check_at: null };
    const miss = await recipientUpdate(E, rc[0].id, st, now, { status: "sent", rank: 99, last_event_at: null }).run();
    expect(miss.meta.changes).toBe(0);
    const hit = await recipientUpdate(E, rc[0].id, st, now, { status: rc[0].status, rank: rc[0].rank, last_event_at: rc[0].last_event_at }).run();
    expect(hit.meta.changes).toBe(1);
    // A malformed orphan payload never breaks the send.
    await E.DB.prepare("INSERT INTO events (id, cf_message_id, recipient_norm, type, terminal, payload_json, event_at, received_at) VALUES ('bad1', ?1, 'ann@example.org', 'message.delivered', 1, 'not json', ?2, ?2)").bind(MESSAGE_ID, now).run();
    expect((await call(key, msg({ subject: "orph" }))).status).toBe(200);
  });

  it("header bytes count name + value + 4; URL attachment inflation is counted in both the cap and size_bytes", async () => {
    const { key } = await appWithKey();
    const headers: Record<string, string> = {};
    for (let i = 0; i < 8; i++) headers[`X-H${i}`] = "v".repeat(2048 - 4 - `X-H${i}`.length);
    expect((await call(key, msg({ headers }))).status).toBe(200);
    headers["X-H0"] += "v";
    expect((await call(key, msg({ subject: "over", headers }))).body.message).toContain("16384");
    const { outbound } = await import("../src/outbound");
    const base = outbound.fetch;
    outbound.fetch = async (i, init) => (String(i).startsWith("https://files.example.org/") ? new Response(new Uint8Array(3000), { status: 200 }) : base(i, init));
    try {
      const r = await call(key, msg({ subject: "sz", attachments: [{ filename: "a.bin", path: "https://files.example.org/a" }] }));
      const { parseSendRequest } = await import("../src/send/request");
      const approx = (await parseSendRequest(msg({ subject: "sz", attachments: [{ filename: "a.bin", path: "https://files.example.org/a" }] }))).approx_bytes;
      expect((await attempt(r.body.id)).size_bytes).toBe(approx + Math.ceil(3000 * 4 / 3) + 256);
    } finally { outbound.fetch = base; }
  });

  it("an idempotency loser whose attempt was also gated out refunds the budget it charged", async () => {
    const { app, key } = await appWithKey({ patch: { daily_budget_recipients: 10 } });
    const { outbound } = await import("../src/outbound");
    const base = outbound.fetch;
    let waiting = 0;
    let release!: () => void;
    const barrier = new Promise<void>((res) => { release = res; });
    outbound.fetch = async (i, init) => {
      if (String(i).startsWith("https://files.example.org/")) {
        if (++waiting === 2) { await dash("POST", `/api/apps/${app.id}/pause`, { reason: "x" }); release(); }
        await barrier;
        return new Response("x", { status: 200 });
      }
      return base(i, init);
    };
    try {
      const body = msg({ attachments: [{ filename: "a.txt", path: "https://files.example.org/a" }] });
      const rs = await Promise.all([call(key, body, { "Idempotency-Key": "lg" }), call(key, body, { "Idempotency-Key": "lg" })]);
      // The gated winner answers 403; the loser finds no claim left and says 409 (retry gets the 403).
      expect(rs.map((r) => r.status).sort()).toEqual([403, 409]);
      expect((await E.DB.prepare("SELECT used FROM budgets WHERE app_id = ?1").bind(app.id).first<any>()).used).toBe(0);
      expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(0);
      expect((await E.DB.prepare("SELECT count(*) AS n FROM idem").first<any>()).n).toBe(0);
    } finally { outbound.fetch = base; }
  });

  it("storeBody honours retention_bodies_days = 0 and the 8 GB stop; idem TTLs are 60 s headerless and 24 h with a header", async () => {
    const { key } = await appWithKey({ patch: { body_retention: true } });
    await E.DB.prepare("UPDATE settings SET retention_bodies_days = 0 WHERE id = 1").run();
    try {
      const r = await call(key, msg({ subject: "z" }));
      expect((await attempt(r.body.id)).body_r2_key).toBeNull();
      await E.DB.prepare("UPDATE settings SET retention_bodies_days = 7, db_size_bytes_last = ?1 WHERE id = 1").bind(8 * 1024 ** 3).run();
      const r2 = await call(key, msg({ subject: "z2" }));
      expect((await attempt(r2.body.id)).body_r2_key).toBeNull();
    } finally { await E.DB.prepare("UPDATE settings SET retention_bodies_days = 7, db_size_bytes_last = NULL WHERE id = 1").run(); }
    await call(key, msg({ subject: "h" }), { "Idempotency-Key": "ttl" });
    const rows = await E.DB.prepare("SELECT key, expires_at, created_at FROM idem ORDER BY key").all<any>();
    const ttl = (r: any) => new Date(r.expires_at).getTime() - new Date(r.created_at).getTime();
    expect(ttl(rows.results.find((r: any) => r.key === "k:ttl"))).toBe(24 * 3600_000);
    expect(rows.results.filter((r: any) => r.key.startsWith("fp:")).every((r: any) => ttl(r) === 60_000)).toBe(true);
    // The header namespace cannot collide with the fingerprint namespace.
    const hp = await call(key, msg({ subject: "ns" }), { "Idempotency-Key": "fp:x" });
    expect(hp.status).toBe(200);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM idem WHERE key = 'k:fp:x'").first<any>()).n).toBe(1);
  });
});
