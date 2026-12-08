import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, onOther } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { mime, mail } from "./inbound-fake";
import { email } from "../src/jobs/email";
import { handleInbound, matchRule, parseAuthResults, parser, headersRecord, inboundEventPayload, safeContentType, neuterHtml, HEADERS_CAP, PAYLOAD_BUDGET, PAYLOAD_TEXT_CAP, MAX_STORED_ATTACHMENTS, RESUME_AFTER_MS, type RuleRow } from "../src/inbound";
import { onJob } from "../src/jobs/queue";
import { reconcile } from "../src/jobs/reconcile";
import { mintAttachmentUrl, verifyAttachmentLink } from "../src/attlinks";
import { api } from "../src/api";
import { Hono } from "hono";
import { errorResponse } from "../src/http";
const pub = new Hono<any>();
pub.use("*", async (c: any, next: any) => { c.set("requestId", "req"); await next(); });
pub.onError((e: any, c: any) => errorResponse(c, e));
pub.route("/api", api);
import { plusMs } from "../src/ids";
import type { JobMessage } from "../src/env";

let cf: FakeCloudflare;
let appId: string;
const AUTH = "mx.cloudflare.net; dkim=pass header.d=sender.example header.s=s1 header.b=abc; dmarc=pass header.from=sender.example policy.dmarc=none; spf=pass smtp.helo=mail.sender.example smtp.mailfrom=ann@sender.example";

const inboundRows = () => E.DB.prepare("SELECT * FROM inbound ORDER BY created_at, id").all<any>().then((r) => r.results);
const rule = (over: Partial<RuleRow> & { action: RuleRow["action"] }) => ({ id: "rule_X", domain_id: "dom_a", position: 0, name: "r", match_type: "exact", match_value: "sales", sender_filter_json: null, max_size_bytes: null, action_target: null, action_app_id: null, enabled: 1, disabled_reason: null, hits: 0, last_hit_at: null, created_at: "", updated_at: "", ...over }) as RuleRow;
async function putRules(rules: unknown[], catchall?: string) { return dash("PUT", "/api/domains/dom_a/rules", { rules, ...(catchall ? { catchall } : {}) }); }
const webhookRule = (name = "to-shop", local = "sales") => ({ name, match: "exact", local_part: local, action: "webhook", target: "shop" });

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake();
  cf = new FakeCloudflare();
  onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE domains SET receiving_state = 'enabled' WHERE id = 'dom_a'").run();
  await E.DB.prepare("UPDATE settings SET owner_email = 'owner@example.com', inbound_size_cap_bytes = 26214400 WHERE id = 1").run();
  const r = await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  appId = r.body.app.id;
  await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/in" });
});

describe("matching and auth parsing (pure)", () => {
  it("exact, wildcard prefix/suffix, catch-all, order, disabled, size and sender filter", () => {
    const rules = [
      rule({ id: "r0", position: 0, enabled: 0, action: "drop" }),
      rule({ id: "r1", position: 1, match_type: "wildcard", match_value: "inv*", action: "store", max_size_bytes: 1000 }),
      rule({ id: "r2", position: 2, match_type: "wildcard", match_value: "*-bot", action: "drop", sender_filter_json: JSON.stringify(["@partner.example", "vip@x.example"]) }),
      rule({ id: "r3", position: 3, match_type: "exact", match_value: "Sales", action: "forward", action_target: "ops@example.com" }),
      rule({ id: "r4", position: 4, match_type: "catch_all", action: "store" }),
    ];
    expect(matchRule(rules, "sales", "x@y.example", 10)?.id).toBe("r3"); // r0 disabled, case-insensitive
    expect(matchRule(rules, "invoice", "x@y.example", 10)?.id).toBe("r1");
    expect(matchRule(rules, "invoice", "x@y.example", 5000)?.id).toBe("r4"); // over r1's cap → falls through
    expect(matchRule(rules, "mail-bot", "someone@partner.example", 10)?.id).toBe("r2");
    expect(matchRule(rules, "mail-bot", "VIP@x.example", 10)?.id).toBe("r2");
    expect(matchRule(rules, "mail-bot", "other@x.example", 10)?.id).toBe("r4"); // filter miss → next
    expect(matchRule(rules.slice(0, 4), "nobody", "x@y.example", 10)).toBeNull();
    expect(matchRule([rule({ match_type: "wildcard", match_value: "*", action: "drop" })], "x", "a@b", 1)).toBeNull(); // a bare * is not a wildcard
  });
  it("Authentication-Results: Cloudflare's header wins; others and absence → unknown/none", () => {
    expect(parseAuthResults(AUTH)).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    // Two spf= results (HELO first, then MAIL FROM), as mx.cloudflare.net writes them: the MAIL FROM one is the sender's.
    expect(parseAuthResults("mx.cloudflare.net; dkim=pass header.d=a.example; dmarc=pass header.from=a.example policy.dmarc=reject; spf=none (mx.cloudflare.net: no SPF records found for postmaster@h.example) smtp.helo=h.example; spf=pass (mx.cloudflare.net: domain of b@cf-bounce.a.example designates 1.2.3.4 as permitted sender) smtp.mailfrom=b@cf-bounce.a.example; arc=none smtp.remote-ip=1.2.3.4")).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(parseAuthResults("mx.cloudflare.net; spf=none smtp.helo=h.example; spf=fail smtp.mailfrom=b@a.example")).toMatchObject({ spf: "fail", dkim: "none", dmarc: "none" });
    expect(parseAuthResults(["other.host; spf=fail", `${AUTH.replace("spf=pass", "spf=softfail")}`])).toMatchObject({ spf: "softfail", dkim: "pass", dmarc: "pass" });
    expect(parseAuthResults(`other.host; spf=fail, ${AUTH}, third.host; dkim=fail`)).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(parseAuthResults("mx.cloudflare.net; none")).toMatchObject({ spf: "none", dkim: "none", dmarc: "none" });
    expect(parseAuthResults(null)).toMatchObject({ spf: "unknown", dkim: "unknown", dmarc: "unknown" });
    expect(parseAuthResults("evil.example; spf=pass")).toMatchObject({ spf: "unknown", dkim: "unknown", dmarc: "unknown" });
    expect(parseAuthResults("mx.cloudflare.net; spf=pass, other.host; dkim=fail")).toMatchObject({ spf: "pass", dkim: "none", dmarc: "none" });
    expect(parseAuthResults("mx.cloudflare.net; arc=pass (i=1 spf=fail dkim=fail dmarc=fail); spf=pass smtp.mailfrom=a@b; dkim=pass; dmarc=pass")).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(parseAuthResults("mx.cloudflare.net; (outer (inner) spf=pass) spf=fail; dkim=none; dmarc=none")).toMatchObject({ spf: "fail", dkim: "none", dmarc: "none" });
    // Through the message's Headers object (two headers joined by the platform).
    const m = mail(mime({ extraHeaders: { "Authentication-Results": "other.host; spf=fail", "X-Dup": "1" } }).replace("X-Dup: 1", `Authentication-Results: ${AUTH}`));
    expect(parseAuthResults(m.headers.get("authentication-results"))).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
  });
});

describe("handler: gates", () => {
  it("loop: envelope sender at cf-bounce.<our domain> → loop_dropped, raw never read, no forward", async () => {
    const m = mail(mime(), { from: "bounce+x@cf-bounce.a.example.com", to: "sales@a.example.com" });
    const r = await handleInbound(E, m);
    expect(r.outcome).toBe("loop_dropped");
    const [row] = await inboundRows();
    expect(row).toMatchObject({ outcome: "loop_dropped", stage: "done", domain_id: "dom_a" });
    expect(m.rawRead).toBe(0); expect(m.forwards).toEqual([]); expect(m.rejected).toBeNull();
  });
  it("loop check also covers removed domains; a foreign cf-bounce.* is not a loop", async () => {
    await E.DB.prepare("UPDATE domains SET removed_at = ?1 WHERE id = 'dom_a'").bind(new Date().toISOString()).run();
    const m = mail(mime(), { from: "x@cf-bounce.a.example.com", to: "sales@a.example.com" });
    expect((await handleInbound(E, m)).outcome).toBe("loop_dropped");
    const m2 = mail(mime(), { from: "x@cf-bounce.other.example", to: "sales@a.example.com" });
    await E.DB.prepare("UPDATE domains SET removed_at = NULL WHERE id = 'dom_a'").run();
    expect((await handleInbound(E, m2)).outcome).toBe("forwarded");
  });
  it("size over the cap → setReject('message too large'), row rejected, nothing stored", async () => {
    await E.DB.prepare("UPDATE settings SET inbound_size_cap_bytes = 100 WHERE id = 1").run();
    const m = mail(mime({ text: "x".repeat(500) }));
    expect((await handleInbound(E, m)).outcome).toBe("rejected");
    expect(m.rejected).toBe("message too large");
    const [row] = await inboundRows();
    expect(row.reason).toMatch(/too large/); expect(row.raw_r2_key).toBeNull(); expect(m.rawRead).toBe(0);
  });
  it("mail for a domain Courier does not hold → rejected 'no mailbox here', row kept with domain_id null", async () => {
    const m = mail(mime(), { to: "x@nowhere.example" });
    expect((await handleInbound(E, m)).outcome).toBe("rejected");
    expect(m.rejected).toBe("no mailbox here");
    expect((await inboundRows())[0]).toMatchObject({ domain_id: null, outcome: "rejected" });
  });
  it("a removed domain is not a mailbox", async () => {
    await E.DB.prepare("UPDATE domains SET removed_at = ?1 WHERE id = 'dom_a'").bind(new Date().toISOString()).run();
    const m = mail(mime());
    expect((await handleInbound(E, m)).outcome).toBe("rejected");
  });
});

describe("handler: forward", () => {
  it("domain default forward_owner → forward to owner_email, no raw read, metadata + auth kept, expires_at set", async () => {
    const m = mail(mime({ extraHeaders: { "Authentication-Results": AUTH } }));
    const r = await email(m, E).then(() => inboundRows());
    expect(m.forwards).toEqual(["owner@example.com"]); expect(m.rawRead).toBe(0);
    expect(r[0]).toMatchObject({ outcome: "forwarded", stage: "done", action: "forward", rule_id: null, subject: "Hello", envelope_to: "sales@a.example.com", rfc_message_id: "<msg1@sender.example>", from_header: "Ann <ann@sender.example>" });
    expect(JSON.parse(r[0].auth_json)).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(r[0].reason).toMatch(/owner@example.com/);
    const days = (Date.parse(r[0].expires_at) - Date.parse(r[0].created_at)) / 86_400_000;
    expect(Math.round(days)).toBe(30);
    expect(JSON.parse(r[0].headers_json)["message-id"]).toBe("<msg1@sender.example>");
  });
  it("a forward rule → its target; hits and last_hit_at bump", async () => {
    await putRules([{ name: "ops", match: "exact", local_part: "sales", action: "forward", target: "ops@example.com" }]);
    const m = mail(mime());
    await handleInbound(E, m);
    expect(m.forwards).toEqual(["ops@example.com"]);
    const rr = await E.DB.prepare("SELECT hits, last_hit_at FROM rules").first<any>();
    expect(rr.hits).toBe(1); expect(rr.last_hit_at).not.toBeNull();
    expect((await inboundRows())[0].rule_id).toMatch(/^rule_/);
  });
  it("'destination address not verified' → raw stored, forward_failed, alert opened, message accepted", async () => {
    const m = mail(mime());
    m.forwardError = () => new Error("destination address not verified");
    expect((await handleInbound(E, m)).outcome).toBe("forward_failed");
    const [row] = await inboundRows();
    expect(row).toMatchObject({ outcome: "forward_failed", stage: "stored", raw_r2_key: `inbound/${row.id}.eml` });
    expect(row.reason).toMatch(/kept in Store/);
    expect(m.rejected).toBeNull(); expect(m.rawRead).toBe(1);
    const o = await E.R2.get(row.raw_r2_key);
    expect(o).not.toBeNull(); expect(o!.customMetadata?.expires_at).toBe(row.expires_at);
    const alerts = await dash("GET", "/api/alerts");
    const al = alerts.body.alerts.find((a: any) => a.kind === "forward_failed" && a.scope === "dom_a");
    expect(al).toBeTruthy(); expect(al.detail).toMatchObject({ target: "owner@example.com", inbound_id: row.id });
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.body.inbound).toMatchObject({ state: "forward_failed", body: { state: "raw_only" }, download_href: `/app/api/inbound/${row.id}/raw` });
  });
  it("a rule-level forward refused as unverified: same path, alert names the rule's target", async () => {
    await putRules([{ name: "ops", match: "exact", local_part: "sales", action: "forward", target: "ops@example.com" }]);
    cf.addresses[1].verified = null; // unverified since the rule was saved
    const m = mail(mime()); m.forwardError = () => new Error("destination address not verified");
    expect((await handleInbound(E, m)).outcome).toBe("forward_failed");
    const al = (await dash("GET", "/api/alerts")).body.alerts.find((a: any) => a.kind === "forward_failed");
    expect(al.detail.target).toBe("ops@example.com");
  });
  it("detail of a forwarded message: not stored, target named", async () => {
    await handleInbound(E, mail(mime()));
    const [row] = await inboundRows();
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.body.inbound).toMatchObject({ state: "forwarded", action: { kind: "forward", target: "owner@example.com" }, body: { state: "not_stored" }, download_href: null, rule: null });
    expect(d.body.inbound.outcome_detail).toMatch(/Forwarded to owner@example.com/);
  });
  it("retention follows settings: expires_at and R2 metadata at retention_inbound_days", async () => {
    await E.DB.prepare("UPDATE settings SET retention_inbound_days = 7 WHERE id = 1").run();
    await putRules([], "store");
    await handleInbound(E, mail(mime()));
    const [row] = await inboundRows();
    expect(Math.round((Date.parse(row.expires_at) - Date.parse(row.created_at)) / 86_400_000)).toBe(7);
    expect((await E.R2.get(row.raw_r2_key))!.customMetadata?.expires_at).toBe(row.expires_at);
    await E.DB.prepare("UPDATE settings SET retention_inbound_days = 30 WHERE id = 1").run();
  });
  it("size boundaries: exactly the cap is accepted; a rule capped exactly at the size still matches; over it falls through", async () => {
    const raw = mime();
    const size = new TextEncoder().encode(raw).byteLength;
    await E.DB.prepare("UPDATE settings SET inbound_size_cap_bytes = ?1 WHERE id = 1").bind(size).run();
    const m = mail(raw);
    expect((await handleInbound(E, m)).outcome).toBe("forwarded");
    await E.DB.prepare("UPDATE settings SET inbound_size_cap_bytes = ?1 WHERE id = 1").bind(size - 1).run();
    const m2 = mail(mime({ messageId: "<msg2@sender.example>" })); // same size, one byte over the cap
    expect((await handleInbound(E, m2)).outcome).toBe("rejected");
    await E.DB.prepare("UPDATE settings SET inbound_size_cap_bytes = 26214400 WHERE id = 1").run();
    await putRules([{ name: "small", match: "exact", local_part: "sales", action: "drop", max_size_mb: 1 }]);
    const m3 = mail(mime({ messageId: "<m3@s>" }));
    expect((await handleInbound(E, m3)).outcome).toBe("dropped");
    const m4 = mail(mime({ messageId: "<m4@s>", text: "x".repeat(1024 * 1024 + 10) }));
    expect((await handleInbound(E, m4)).outcome).toBe("forwarded"); // over the rule's cap → domain default
  });
  it("no owner address → stored as forward_failed with a clear reason", async () => {
    await E.DB.prepare("UPDATE settings SET owner_email = NULL WHERE id = 1").run();
    const m = mail(mime());
    expect((await handleInbound(E, m)).outcome).toBe("forward_failed");
    expect((await inboundRows())[0].reason).toMatch(/no owner address/);
    expect(m.forwards).toEqual([]);
  });
  it("transient forward error → rethrown (Cloudflare retries); row stays received; the retry resumes the same row", async () => {
    const m = mail(mime());
    m.forwardError = () => new Error("upstream timeout");
    await expect(handleInbound(E, m)).rejects.toThrow(/upstream timeout/);
    let rows = await inboundRows();
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ stage: "received", outcome: null }); expect(rows[0].reason).toMatch(/will retry/);
    await E.DB.prepare("UPDATE inbound SET updated_at = ?1").bind(plusMs(new Date().toISOString(), -RESUME_AFTER_MS - 1000)).run(); // the MTA retries later
    const m2 = mail(mime());
    const r = await handleInbound(E, m2);
    expect(r).toMatchObject({ id: rows[0].id, outcome: "forwarded", resumed: true });
    rows = await inboundRows();
    expect(rows).toHaveLength(1); expect(rows[0].outcome).toBe("forwarded");
    expect((await E.DB.prepare("SELECT hits FROM inbound_seen").first<any>()).hits).toBe(2);
  });
  it("dedup: a redelivery of a finished message forwards nothing and is recorded as a dropped duplicate row", async () => {
    const m = mail(mime()); await handleInbound(E, m);
    const m2 = mail(mime()); const r = await handleInbound(E, m2);
    expect(r.duplicate).toBe(true); expect(m2.forwards).toEqual([]); expect(m2.rejected).toBeNull();
    const rows = await inboundRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ outcome: "dropped", stage: "done" }); expect(rows[1].reason).toMatch(new RegExp(`duplicate delivery of ${rows[0].id} \\(forwarded\\)`));
  });
  it("dedup is bound to the envelope sender: the same Message-ID from another sender is a new message (no third-party suppression)", async () => {
    await handleInbound(E, mail(mime(), { from: "noreply@github.example" }));
    const m2 = mail(mime(), { from: "attacker@evil.example" });
    const r = await handleInbound(E, m2);
    expect(r.duplicate).toBeUndefined(); expect(m2.forwards).toEqual(["owner@example.com"]);
    expect(await inboundRows()).toHaveLength(2);
  });
  it("dedup keys expire: after 7 days the same message is new again", async () => {
    await handleInbound(E, mail(mime()));
    await E.DB.prepare("UPDATE inbound_seen SET expires_at = ?1").bind(plusMs(new Date().toISOString(), -1000)).run();
    const m2 = mail(mime());
    expect((await handleInbound(E, m2)).duplicate).toBeUndefined(); expect(m2.forwards).toEqual(["owner@example.com"]);
    const seen = await E.DB.prepare("SELECT hits, expires_at FROM inbound_seen").first<any>();
    expect(seen.hits).toBe(1); expect(seen.expires_at > new Date().toISOString()).toBe(true);
    // Reconcile sweeps expired keys.
    await E.DB.prepare("UPDATE inbound_seen SET expires_at = ?1").bind(plusMs(new Date().toISOString(), -1000)).run();
    await reconcile(E);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM inbound_seen").first<any>()).toMatchObject({ n: 0 });
  });
  it("a claim whose row was never written (crash between the two) is taken over, not treated as a duplicate", async () => {
    const m = mail(mime());
    await E.DB.prepare("INSERT INTO inbound_seen (dedup_key, inbound_id, hits, expires_at) VALUES (?1, 'in_ORPHAN', 1, ?2)")
      .bind(await (await import("../src/crypto")).sha256Hex("ann@sender.example|<msg1@sender.example>|sales@a.example.com"), plusMs(new Date().toISOString(), 86_400_000)).run();
    const r = await handleInbound(E, m);
    expect(r).toMatchObject({ id: "in_ORPHAN", outcome: "forwarded", resumed: true });
    expect(m.forwards).toEqual(["owner@example.com"]);
    expect((await inboundRows()).map((x) => x.id)).toEqual(["in_ORPHAN"]);
  });
  it("reconcile does not mark a row unknown while a resumed run is live (keys on updated_at)", async () => {
    const m = mail(mime()); m.forwardError = () => new Error("timeout");
    await handleInbound(E, m).catch(() => {});
    await E.DB.prepare("UPDATE inbound SET created_at = ?1").bind(plusMs(new Date().toISOString(), -30 * 60_000)).run(); // old row, fresh write
    await reconcile(E);
    expect((await inboundRows())[0].outcome).toBeNull();
  });
  it("a late Cloudflare retry still resumes a row reconcile marked unknown", async () => {
    const m = mail(mime()); m.forwardError = () => new Error("timeout");
    await handleInbound(E, m).catch(() => {});
    await E.DB.prepare("UPDATE inbound SET created_at = ?1, updated_at = ?1").bind(plusMs(new Date().toISOString(), -30 * 60_000)).run();
    await reconcile(E);
    expect((await inboundRows())[0].outcome).toBe("unknown");
    const m2 = mail(mime());
    const r = await handleInbound(E, m2);
    expect(r).toMatchObject({ outcome: "forwarded", resumed: true }); expect(m2.forwards).toEqual(["owner@example.com"]);
    expect((await inboundRows())[0]).toMatchObject({ outcome: "forwarded", stage: "done" });
  });
  it("a run still going is not resumed: a concurrent duplicate forwards nothing", async () => {
    const m = mail(mime()); m.forwardError = () => new Error("timeout");
    await handleInbound(E, m).catch(() => {}); // row received, updated_at = now
    const m2 = mail(mime());
    await expect(handleInbound(E, m2)).rejects.toThrow(/being processed/); // temporary refusal: the MTA retries later
    expect(m2.forwards).toEqual([]); expect(m2.rejected).toBeNull();
    await E.DB.prepare("UPDATE inbound SET updated_at = ?1").bind(plusMs(new Date().toISOString(), -RESUME_AFTER_MS - 1000)).run();
    const m3 = mail(mime());
    expect((await handleInbound(E, m3)).outcome).toBe("forwarded");
  });
  it("two truly concurrent handlers for one message forward once", async () => {
    const a = mail(mime()), b = mail(mime());
    await Promise.allSettled([handleInbound(E, a), handleInbound(E, b)]); // the loser may be refused temporarily
    expect(a.forwards.length + b.forwards.length).toBe(1);
  });
  it("dedup without Message-ID keys on sender, recipient, Date, Subject and size; different subject → new row", async () => {
    await handleInbound(E, mail(mime({ messageId: null })));
    expect((await handleInbound(E, mail(mime({ messageId: null })))).duplicate).toBe(true);
    expect((await handleInbound(E, mail(mime({ messageId: null, subject: "Other" })))).duplicate).toBeUndefined();
    expect((await inboundRows()).map((r) => r.outcome)).toEqual(["forwarded", "dropped", "forwarded"]);
  });
  it("the same message to two recipients is two rows", async () => {
    await handleInbound(E, mail(mime(), { to: "sales@a.example.com" }));
    await handleInbound(E, mail(mime(), { to: "info@a.example.com" }));
    expect(await inboundRows()).toHaveLength(2);
  });
});

describe("handler: drop, store, webhook", () => {
  it("drop rule and domain default drop", async () => {
    await putRules([{ name: "bin", match: "wildcard", local_part: "noreply*", action: "drop" }], "drop");
    const m = mail(mime(), { to: "noreply-1@a.example.com" }); await handleInbound(E, m);
    const m2 = mail(mime({ messageId: "<m2@s>" }), { to: "other@a.example.com" }); await handleInbound(E, m2);
    const rows = await inboundRows();
    expect(rows.map((r) => r.outcome)).toEqual(["dropped", "dropped"]);
    expect(rows[0].rule_id).toMatch(/^rule_/); expect(rows[1].rule_id).toBeNull(); expect(rows[1].reason).toMatch(/domain default/);
    expect(m.rawRead + m2.rawRead).toBe(0); expect(m.forwards.length + m2.forwards.length).toBe(0);
  });
  it("store: raw + parsed + attachments in R2 with expires_at metadata; raw read once; detail shows the body", async () => {
    await putRules([{ name: "keep", match: "exact", local_part: "sales", action: "store" }]);
    const m = mail(mime({ html: "<p>Hi <b>there</b></p>", attachments: [{ name: "a.txt", type: "text/plain", content: "attached!" }, { name: "b.bin", type: "application/octet-stream", content: "\u0001\u0002" }], extraHeaders: { "Authentication-Results": AUTH } }));
    expect((await handleInbound(E, m)).outcome).toBe("stored");
    expect(m.rawRead).toBe(1);
    const [row] = await inboundRows();
    expect(row).toMatchObject({ stage: "stored", outcome: "stored", raw_r2_key: `inbound/${row.id}.eml`, parsed_r2_key: `inbound/${row.id}.json` });
    const atts = JSON.parse(row.attachments_json);
    expect(atts).toHaveLength(2);
    expect(atts[0]).toMatchObject({ n: 0, filename: "a.txt", content_type: "text/plain", size: 9, r2_key: `inbound/${row.id}/att/0` });
    expect(await (await E.R2.get(atts[0].r2_key))!.text()).toBe("attached!");
    expect((await E.R2.get(row.parsed_r2_key))!.customMetadata?.expires_at).toBe(row.expires_at);
    const parsed = await (await E.R2.get(row.parsed_r2_key))!.json<any>();
    expect(parsed.text).toMatch(/Hi there/); expect(parsed.html).toMatch(/<b>there<\/b>/); expect(parsed.from).toBe("Ann <ann@sender.example>");
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.status).toBe(200);
    expect(d.body.inbound).toMatchObject({ id: row.id, state: "stored", stage: "stored", domain: { id: "dom_a", name: "a.example.com" }, subject: "Hello", from: "Ann <ann@sender.example>", to: "sales@a.example.com", action: { kind: "store" }, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, download_href: `/app/api/inbound/${row.id}/raw` });
    expect(d.body.inbound.rule).toMatchObject({ name: "keep", domain_id: "dom_a" });
    expect(d.body.inbound.body).toMatchObject({ state: "retained", stored_until: row.expires_at }); expect(d.body.inbound.body.html).toMatch(/there/);
    expect(d.body.inbound.headers).toMatch(/^.*Message-Id: <msg1@sender.example>/m);
    expect(d.body.inbound.attachments[1]).toMatchObject({ n: 1, filename: "b.bin", href: `/app/api/inbound/${row.id}/attachments/1` });
    expect(d.body.deliveries).toEqual([]);
  });
  it("raw download and owner attachment download serve the stored bytes; expired → 404", async () => {
    await putRules([{ name: "keep", match: "exact", local_part: "sales", action: "store" }]);
    const src = mime({ attachments: [{ name: "a.txt", type: "text/plain", content: "attached!" }] });
    await handleInbound(E, mail(src));
    const [row] = await inboundRows();
    const { Hono } = await import("hono");
    const { routes } = await import("../src/app/routes");
    const { errorResponse } = await import("../src/http");
    const t = new Hono<any>();
    t.use("*", async (c: any, next: any) => { c.set("identity", OWNER); c.set("ip", "203.0.113.9"); c.set("requestId", "req"); await next(); });
    t.onError((e: any, c: any) => errorResponse(c, e));
    t.route("/app", routes);
    const res = await t.request(`https://courier.example.com/app/api/inbound/${row.id}/raw`, {}, E);
    expect(res.status).toBe(200); expect(res.headers.get("Content-Type")).toBe("message/rfc822"); expect(res.headers.get("Content-Disposition")).toContain(`${row.id}.eml`);
    expect(await res.text()).toBe(src);
    const att = await t.request(`https://courier.example.com/app/api/inbound/${row.id}/attachments/0`, {}, E);
    expect(att.status).toBe(200); expect(await att.text()).toBe("attached!"); expect(att.headers.get("Content-Disposition")).toContain("a.txt");
    expect((await t.request(`https://courier.example.com/app/api/inbound/${row.id}/attachments/7`, {}, E)).status).toBe(404);
    await E.DB.prepare("UPDATE inbound SET expires_at = ?1 WHERE id = ?2").bind(plusMs(new Date().toISOString(), -1000), row.id).run();
    expect((await t.request(`https://courier.example.com/app/api/inbound/${row.id}/raw`, {}, E)).status).toBe(404);
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.body.inbound.body.state).toBe("expired"); expect(d.body.inbound.download_href).toBeNull();
  });
  it("a MIME the parser rejects is kept raw-only (stored, reason says so, detail body raw_only); the webhook payload says parsed:false", async () => {
    await putRules([{ name: "keep", match: "exact", local_part: "sales", action: "store" }]);
    const orig = parser.parse;
    parser.parse = async () => { throw new Error("EMAXNESTINGDEPTH: too deep"); };
    try {
      const m = mail(mime());
      expect((await handleInbound(E, m)).outcome).toBe("stored");
      const [row] = await inboundRows();
      expect(row).toMatchObject({ raw_r2_key: `inbound/${row.id}.eml`, parsed_r2_key: null, attachments_json: "[]" });
      expect(row.reason).toMatch(/could not be parsed \(EMAXNESTINGDEPTH/);
      const d = await dash("GET", `/api/inbound/${row.id}`);
      expect(d.body.inbound.body).toMatchObject({ state: "raw_only" });
      expect(d.body.inbound.body.reason).toMatch(/could not be parsed/);
    } finally { parser.parse = orig; }
  });
  it("an R2 failure while storing is not a parse failure: the handler throws (Cloudflare retries) and the row stays received", async () => {
    await putRules([{ name: "keep", match: "exact", local_part: "sales", action: "store" }]);
    const put = E.R2.put.bind(E.R2);
    let n = 0;
    (E.R2 as any).put = async (...a: any[]) => { if (++n === 2) throw new Error("R2 503"); return (put as any)(...a); };
    try {
      await expect(handleInbound(E, mail(mime({ attachments: [{ name: "a.txt", type: "text/plain", content: "x" }] })))).rejects.toThrow(/R2 503/);
    } finally { (E.R2 as any).put = put; }
    const [row] = await inboundRows();
    expect(row).toMatchObject({ stage: "received", outcome: null, parsed_r2_key: null });
  });
  it("attachment content types are normalised and HTML meta refresh is removed before storing; headers stay valid JSON under the cap", async () => {
    expect(safeContentType("text/plain\u0000; q")).toBe("application/octet-stream");
    expect(safeContentType("Application/PDF; name=x")).toBe("application/pdf");
    expect(neuterHtml('<html><head><META HTTP-EQUIV="Refresh" CONTENT="0;url=https://evil.example"></head><p>x</p>')).not.toMatch(/refresh/i);
    expect(neuterHtml('<meta content="a>b" http-equiv="refresh"><p>keep</p>')).toBe("<!-- meta removed --><p>keep</p>");
    expect(neuterHtml("<meta http-equiv=&#114;efresh content=0><b>ok</b>")).toBe("<!-- meta removed --><b>ok</b>");
    const h = new Headers();
    for (let i = 0; i < 40; i++) h.append(`X-Pad-${i}`, '"'.repeat(1200));
    const rec = headersRecord(h);
    expect(JSON.stringify(rec).length).toBeLessThanOrEqual(HEADERS_CAP);
    expect(JSON.parse(JSON.stringify(rec))["x-courier-headers-dropped"]).toMatch(/^\d+$/);
    await putRules([{ name: "keep", match: "exact", local_part: "sales", action: "store" }]);
    const big: Record<string, string> = {}; for (let i = 0; i < 12; i++) big[`X-Big-${i}`] = "y".repeat(8000);
    const m = mail(mime({ extraHeaders: big, attachments: [{ name: "报告.pdf", type: "text/plain\u0001; x", content: "pdf!" }] }));
    expect((await handleInbound(E, m)).outcome).toBe("stored");
    const [row] = await inboundRows();
    expect(JSON.parse(row.headers_json)["message-id"]).toBe("<msg1@sender.example>");
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.body.inbound.headers).toMatch(/Message-Id/);
    expect(d.body.inbound.attachments[0]).toMatchObject({ content_type: "application/octet-stream", filename: "报告.pdf" });
    const { Hono } = await import("hono"); const { routes } = await import("../src/app/routes"); const { errorResponse } = await import("../src/http");
    const t = new Hono<any>(); t.use("*", async (c: any, next: any) => { c.set("identity", OWNER); c.set("ip", "1.1.1.1"); c.set("requestId", "r"); await next(); }); t.onError((e: any, c: any) => errorResponse(c, e)); t.route("/app", routes);
    const res = await t.request(`https://courier.example.com/app/api/inbound/${row.id}/attachments/0`, {}, E);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="__.pdf"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf`);
    const { attachmentDisposition } = await import("../src/http");
    expect(() => attachmentDisposition("a".repeat(199) + "😀.pdf")).not.toThrow();
    expect(attachmentDisposition("a".repeat(199) + "😀.pdf")).toMatch(/filename\*=UTF-8''a{199}%F0%9F%98%80$/);
    expect(attachmentDisposition("x\ud800y.txt")).toContain("filename*=UTF-8''x_y.txt");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream"); expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
  it("more than 100 attachments: the first 100 are stored, the rest counted in the reason", async () => {
    await putRules([{ name: "keep", match: "exact", local_part: "sales", action: "store" }]);
    const atts = Array.from({ length: MAX_STORED_ATTACHMENTS + 5 }, (_, i) => ({ name: `f${i}.txt`, type: "text/plain", content: `c${i}` }));
    expect((await handleInbound(E, mail(mime({ attachments: atts })))).outcome).toBe("stored");
    const [row] = await inboundRows();
    expect(JSON.parse(row.attachments_json)).toHaveLength(MAX_STORED_ATTACHMENTS);
    expect(row.reason).toMatch(/5 attachment\(s\) beyond the first 100/);
  });
  it("the inbound.received payload stays under the inline cap: headers budgeted, html dropped then text cut, metadata and attachments kept", () => {
    const parsed = { text: "t".repeat(PAYLOAD_TEXT_CAP + 5), html: "<p>" + "h".repeat(40_000) + "</p>", from: "a@b", to: ["c@d"], cc: [], date: null, message_id: null, headers: Array.from({ length: 100 }, (_, i) => ({ name: `X-${i}`, value: "v".repeat(2000) })) };
    const p = inboundEventPayload({ id: "in_X", received_at: "2026-12-06T00:00:00Z", domain: "a.example.com", envelope_from: "a@b", envelope_to: "s@a.example.com", subject: "s", size_bytes: 1, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, rule: null }, parsed, [{ n: 0, filename: "a", content_type: "text/plain", size: 1, r2_key: "k", content_id: null, related: false }]);
    const json = JSON.stringify(p);
    expect(json.length).toBeLessThanOrEqual(PAYLOAD_BUDGET);
    expect(p.data.inbound.html).toBeNull(); expect(p.data.inbound.truncated).toBe(true); expect(p.data.inbound.text!.length).toBeLessThanOrEqual(PAYLOAD_TEXT_CAP);
    expect(p.data.inbound.headers.length).toBeLessThan(100); expect(p.data.inbound.attachments).toHaveLength(1); expect(p.data.inbound.envelope.to).toBe("s@a.example.com");
    // Metadata alone over the budget (100 attachments with long names and a long header): headers dropped, names shortened, list kept.
    const many = Array.from({ length: 100 }, (_, n) => ({ n, filename: "f".repeat(255), content_type: "text/plain", size: 1, r2_key: "k", content_id: "<" + "c".repeat(250) + ">", related: false }));
    const big = inboundEventPayload({ id: "in_Z", received_at: "2026-12-06T00:00:00Z", domain: "a", envelope_from: "a@b", envelope_to: "s@a", subject: "s", size_bytes: 1, auth: { spf: "none", dkim: "none", dmarc: "none" }, rule: null }, { ...parsed, text: "hi", html: null, headers: [{ name: "X", value: "q".repeat(4000) }] }, many);
    expect(JSON.stringify(big).length).toBeLessThanOrEqual(PAYLOAD_BUDGET); expect(big.data.inbound.attachments).toHaveLength(100); expect(big.data.inbound.attachments[0].filename).toHaveLength(40);
    // Small messages pass whole.
    const q = inboundEventPayload({ id: "in_Y", received_at: "2026-12-06T00:00:00Z", domain: "a", envelope_from: "a@b", envelope_to: "s@a", subject: "s", size_bytes: 1, auth: { spf: "none", dkim: "none", dmarc: "none" }, rule: null }, { ...parsed, text: "hi", html: "<p>hi</p>", headers: [] }, []);
    expect(q.data.inbound).toMatchObject({ text: "hi", html: "<p>hi</p>", truncated: false });
  });

  describe("webhook", () => {
    let hits: { url: string; headers: Headers; body: any }[];
    let answer: () => Response;
    beforeEach(async () => {
      hits = []; answer = () => new Response("ok", { status: 200 });
      onOther(async (input, init) => { hits.push({ url: String(input), headers: new Headers(init?.headers as HeadersInit), body: JSON.parse(String(init?.body)) }); return answer(); });
      const r = await putRules([webhookRule()]);
      expect(r.status).toBe(200);
    });
    const jobMsg = (body: unknown) => {
      const m = { body, id: "j1", timestamp: new Date(), attempts: 1, acked: false, retried: false, ack() { m.acked = true; }, retry() { m.retried = true; } };
      return m as unknown as Message<JobMessage> & { acked: boolean; retried: boolean };
    };

    it("stores, writes one delivery (inbound.received, evt_<id>) in the same batch, stage queued, outcome webhook_queued; payload has text/html/attachments without links", async () => {
      const m = mail(mime({ html: "<p>Hi</p>", attachments: [{ name: "a.txt", type: "text/plain", content: "attached!" }], extraHeaders: { "Authentication-Results": AUTH } }));
      expect((await handleInbound(E, m)).outcome).toBe("webhook_queued");
      expect(m.rawRead).toBe(1);
      const [row] = await inboundRows();
      expect(row).toMatchObject({ stage: "queued", outcome: "webhook_queued", action: "webhook" });
      const d = await E.DB.prepare("SELECT * FROM deliveries").all<any>().then((r) => r.results);
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ app_id: appId, subject_id: row.id, recipient_id: null, event_type: "inbound.received", event_id: `evt_${row.id}`, state: "queued", endpoint_url: "https://hooks.example.net/in" });
      const p = JSON.parse(d[0].payload_json);
      expect(p).toMatchObject({ type: "inbound.received", id: `evt_${row.id}`, api_version: "2026-12-01", data: { inbound: { id: row.id, domain: "a.example.com", envelope: { from: "ann@sender.example", to: "sales@a.example.com" }, subject: "Hello", from: "Ann <ann@sender.example>", to: ["sales@a.example.com"], auth: { spf: "pass" }, rule: { name: "to-shop" } } } });
      expect(p.data.inbound.text).toMatch(/Hi there/); expect(p.data.inbound.html).toMatch(/<p>Hi<\/p>/);
      expect(p.data.inbound.attachments[0]).toMatchObject({ n: 0, filename: "a.txt", size: 9, url: null });
    });
    it("the consumer posts it with per-attempt signed links (15 min) that serve the attachment without a key; acknowledged → webhook_delivered/done", async () => {
      await handleInbound(E, mail(mime({ attachments: [{ name: "a.txt", type: "text/plain", content: "attached!" }] })));
      const [row] = await inboundRows();
      const d = await E.DB.prepare("SELECT id FROM deliveries").first<any>();
      const envWithHost = { ...E, PUBLIC_HOST: "courier.example.com" } as typeof E;
      const m = jobMsg({ kind: "inbound.webhook", delivery_id: d.id });
      await onJob(m, envWithHost);
      expect(m.acked).toBe(true);
      expect(hits).toHaveLength(1);
      expect(hits[0].headers.get("Courier-Signature")).toBeTruthy();
      const url = hits[0].body.data.inbound.attachments[0].url as string;
      expect(url).toMatch(new RegExp(`^https://courier\\.example\\.com/api/inbound/${row.id}/attachments/0\\?exp=\\d+&sig=[A-Za-z0-9_-]+$`));
      const exp = Number(new URL(url).searchParams.get("exp"));
      expect(exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(14 * 60); expect(exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(15 * 60);
      // The public route: no Authorization header needed, signature is the capability.
      const res = await pub.request(url, {}, E);
      expect(res.status).toBe(200); expect(await res.text()).toBe("attached!");
      // Tampered: other index, other id, bad sig, expired.
      expect((await pub.request(url.replace("/attachments/0", "/attachments/1"), {}, E)).status).toBe(404);
      expect((await pub.request(url.replace(/sig=.*/, "sig=AAAA"), {}, E)).status).toBe(404);
      expect((await pub.request(url.replace(/exp=\d+/, `exp=${exp + 1}`), {}, E)).status).toBe(404);
      const stale = await mintAttachmentUrl(E, "courier.example.com", row.id, 0, Math.floor(Date.now() / 1000) - 3600);
      expect((await pub.request(stale, {}, E)).status).toBe(404);
      expect(await verifyAttachmentLink(E, row.id, 0, "12", "x")).toBe(false);
      // Outcome follows the delivery.
      const after = (await inboundRows())[0];
      expect(after).toMatchObject({ outcome: "webhook_delivered", stage: "done" });
      const det = await dash("GET", `/api/inbound/${row.id}`);
      expect(det.body.inbound.state).toBe("webhook_delivered"); expect(det.body.inbound.action).toMatchObject({ kind: "webhook", app: { id: appId, name: "shop" } });
      expect(det.body.deliveries).toHaveLength(1); expect(det.body.deliveries[0]).toMatchObject({ event_type: "inbound.received", state: "delivered" });
    });
    it("without PUBLIC_HOST attachment urls are null; a 5xx keeps the message queued; after the deadline it is dead → webhook_dead; a replay that succeeds → webhook_delivered", async () => {
      answer = () => new Response("nope", { status: 500 });
      await handleInbound(E, mail(mime({ attachments: [{ name: "a.txt", type: "text/plain", content: "x" }] })));
      const [row] = await inboundRows();
      const d = await E.DB.prepare("SELECT id FROM deliveries").first<any>();
      await onJob(jobMsg({ kind: "webhook.deliver", delivery_id: d.id }), E);
      expect(hits[0].body.data.inbound.attachments[0].url).toBeNull();
      expect((await inboundRows())[0].outcome).toBe("webhook_queued");
      // Past the 24 h deadline the next failure is final.
      await E.DB.prepare("UPDATE deliveries SET deadline_at = ?2, lease_until = NULL, next_at = ?2 WHERE id = ?1").bind(d.id, plusMs(new Date().toISOString(), -1000)).run();
      await onJob(jobMsg({ kind: "webhook.deliver", delivery_id: d.id }), E);
      const dead = await E.DB.prepare("SELECT state FROM deliveries WHERE id = ?1").bind(d.id).first<any>();
      expect(dead.state).toBe("dead");
      const r2 = (await inboundRows())[0];
      expect(r2).toMatchObject({ outcome: "webhook_dead", stage: "done" }); expect(r2.reason).toMatch(/not acknowledged/);
      const det = await dash("GET", `/api/inbound/${row.id}`);
      expect(det.body.inbound.outcome_detail).toMatch(/dead/);
      // Replay from the dashboard; the endpoint is back.
      answer = () => new Response("ok", { status: 200 });
      const rp = await dash("POST", `/api/apps/${appId}/deliveries/${d.id}/replay`);
      expect(rp.status).toBe(201);
      const replay = await E.DB.prepare("SELECT id FROM deliveries WHERE replay_of = ?1").bind(d.id).first<any>();
      await onJob(jobMsg({ kind: "webhook.deliver", delivery_id: replay.id }), E);
      expect((await inboundRows())[0]).toMatchObject({ outcome: "webhook_delivered", stage: "done" });
    });
    it("rule targets an app whose webhook was turned off since → message stored (action store), not queued; detail never says webhook without an app", async () => {
      await dash("PATCH", `/api/apps/${appId}`, { webhook_url: null });
      expect((await handleInbound(E, mail(mime()))).outcome).toBe("stored");
      const [row] = await inboundRows();
      expect(row).toMatchObject({ stage: "stored", outcome: "stored", action: "store" }); expect(row.reason).toMatch(/no active webhook/);
      expect(await E.DB.prepare("SELECT count(*) AS n FROM deliveries").first<any>()).toMatchObject({ n: 0 });
      await E.DB.prepare("DELETE FROM rules").run();
      const d = await dash("GET", `/api/inbound/${row.id}`);
      expect(d.body.inbound.action).toEqual({ kind: "store" }); expect(d.body.inbound.rule).toMatchObject({ name: "rule since deleted" });
    });
    it("a resumed webhook message re-uses its existing delivery row instead of storing as 'no webhook'", async () => {
      // First run crashes after the batch, before enqueue: delivery row pending, inbound queued; a retry resumes nothing (row is queued, finished).
      const send = E.JOBS.send.bind(E.JOBS);
      (E.JOBS as any).send = async () => { throw new Error("queue down"); };
      try { await handleInbound(E, mail(mime())); } finally { (E.JOBS as any).send = send; }
      const d = await E.DB.prepare("SELECT state FROM deliveries").first<any>();
      expect(d.state).toBe("pending"); // the outbox sweep picks it up
      expect((await inboundRows())[0].outcome).toBe("webhook_queued");
    });
    it("historical detail names the app that got the delivery, not the rule's current app", async () => {
      await handleInbound(E, mail(mime()));
      const [row] = await inboundRows();
      const r2 = await dash("POST", "/api/apps", { name: "other", grants: ["dom_a"] });
      await dash("PATCH", `/api/apps/${r2.body.app.id}`, { webhook_url: "https://hooks.example.net/other" });
      const rules = (await dash("GET", "/api/domains/dom_a/rules")).body.rules;
      await putRules([{ ...rules[0], target: "other" }]);
      const d = await dash("GET", `/api/inbound/${row.id}`);
      expect(d.body.inbound.action.app).toMatchObject({ id: appId, name: "shop" });
    });
    it("archiving the app disables its rules; mail then falls to the domain default; the rules tab can still save; unarchive restores", async () => {
      await dash("POST", `/api/apps/${appId}/archive`);
      const r = await E.DB.prepare("SELECT enabled, disabled_reason FROM rules").first<any>();
      expect(r).toMatchObject({ enabled: 0, disabled_reason: "app_archived" });
      const m = mail(mime());
      expect((await handleInbound(E, m)).outcome).toBe("forwarded");
      expect(m.forwards).toEqual(["owner@example.com"]);
      // The SPA sends the list back as it got it, plus a catch-all change.
      const got = (await dash("GET", "/api/domains/dom_a/rules")).body.rules;
      expect(got[0]).toMatchObject({ enabled: false, target_id: appId, disabled_reason: "app_archived" });
      const put = await putRules(got, "drop");
      expect(put.status).toBe(200); expect(put.body.catchall).toBe("drop");
      expect(await E.DB.prepare("SELECT action_app_id, enabled, disabled_reason FROM rules").first<any>()).toMatchObject({ action_app_id: appId, enabled: 0, disabled_reason: "app_archived" });
      // Enabling it while the app is archived is refused.
      expect((await putRules([{ ...got[0], enabled: true }])).status).toBe(422);
      await dash("POST", `/api/apps/${appId}/unarchive`);
      expect(await E.DB.prepare("SELECT enabled FROM rules").first<any>()).toMatchObject({ enabled: 1 });
    });
    it("unknown job kinds are dead-lettered, not retried forever", async () => {
      const m = jobMsg({ kind: "nope", x: 1 } as any);
      await onJob(m, E);
      expect(m.acked).toBe(true);
      expect(await E.DB.prepare("SELECT count(*) AS n FROM dead_letters").first<any>()).toMatchObject({ n: 1 });
    });
  });
});

describe("domain default store and reconcile", () => {
  it("catchall store → stored with 'domain default: store'", async () => {
    await putRules([], "store");
    expect((await handleInbound(E, mail(mime()))).outcome).toBe("stored");
    expect((await inboundRows())[0].reason).toBe("domain default: store");
  });
  it("reconcile (d): a row stuck in received for over 10 minutes becomes unknown with its reason kept", async () => {
    const m = mail(mime()); m.forwardError = () => new Error("timeout");
    await handleInbound(E, m).catch(() => {});
    await E.DB.prepare("UPDATE inbound SET created_at = ?1, updated_at = ?1").bind(plusMs(new Date().toISOString(), -11 * 60_000)).run();
    await reconcile(E);
    const [row] = await inboundRows();
    expect(row.outcome).toBe("unknown"); expect(row.reason).toMatch(/will retry/);
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.body.inbound.state).toBe("unknown"); expect(d.body.inbound.outcome_detail).toMatch(/not known/);
  });
  it("detail of a message in flight reads 'processing'; unknown id → 404", async () => {
    const m = mail(mime()); m.forwardError = () => new Error("timeout");
    await handleInbound(E, m).catch(() => {});
    const [row] = await inboundRows();
    const d = await dash("GET", `/api/inbound/${row.id}`);
    expect(d.body.inbound.state).toBe("processing"); expect(d.body.inbound.body.state).toBe("not_stored");
    expect((await dash("GET", "/api/inbound/in_nope")).status).toBe(404);
  });
  it("the log lists inbound rows with their outcome and filters on it", async () => {
    await handleInbound(E, mail(mime()));
    const m = mail(mime({ messageId: "<m2@s>" }), { from: "x@cf-bounce.a.example.com" }); await handleInbound(E, m);
    const l = await dash("GET", "/api/log?direction=in");
    expect(l.status).toBe(200);
    expect(l.body.rows.map((r: any) => r.state)).toEqual(expect.arrayContaining([["inbound", "forwarded"], ["inbound", "loop_dropped"]]));
    for (const o of ["forward_failed", "loop_dropped", "webhook_dead", "forwarded"]) {
      const f = await dash("GET", `/api/log?direction=in&inbound_outcome=${o}`);
      expect(f.status).toBe(200);
      expect(f.body.rows.every((r: any) => r.state[1] === o)).toBe(true);
    }
    expect((await dash("GET", "/api/log?direction=in&inbound_outcome=loop_dropped")).body.rows).toHaveLength(1);
  });
});

describe("rules API", () => {
  it("GET: empty list, catchall from the domain, verified destinations from Cloudflare (cached), apps with a live webhook", async () => {
    const r = await dash("GET", "/api/domains/dom_a/rules");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rules: [], catchall: "forward_owner", destinations: ["ops@example.com", "owner@example.com"], apps: [{ id: appId, name: "shop" }], warnings: [] });
    const calls = cf.calls.filter((c) => c.path.includes("/email/routing/addresses")).length;
    expect(calls).toBe(1);
    await dash("GET", "/api/domains/dom_a/rules");
    expect(cf.calls.filter((c) => c.path.includes("/email/routing/addresses")).length).toBe(1); // KV cache
    expect((await dash("GET", "/api/domains/dom_nope/rules")).status).toBe(404);
  });
  it("GET paginates the addresses list", async () => {
    for (let i = 0; i < 60; i++) cf.addresses.push({ id: `a${i}`, email: `d${i}@example.com`, verified: "2026-01-01T00:00:00Z" });
    const r = await dash("GET", "/api/domains/dom_a/rules");
    expect(r.body.destinations).toHaveLength(62);
  });
  it("GET when Cloudflare fails → empty destinations with a warning, rules still shown", async () => {
    cf.fail(/\/email\/routing\/addresses/, 500, 1000, "boom");
    const r = await dash("GET", "/api/domains/dom_a/rules");
    expect(r.status).toBe(200); expect(r.body.destinations).toEqual([]); expect(r.body.warnings[0]).toMatch(/destination addresses/);
  });
  it("PUT: creates in order, returns the contract shape, audits; a second PUT updates/reorders/deletes in one batch and keeps hits", async () => {
    const r = await putRules([
      { name: "A", match: "exact", local_part: "Sales", sender_filter: "@partner.example\nvip@x.example", max_size_mb: 5, action: "forward", target: "ops@example.com" },
      { name: "B", match: "wildcard", local_part: "inv*", action: "store" },
      { name: "C", match: "exact", local_part: "hooks", action: "webhook", target: "Shop", enabled: false },
    ], "drop");
    expect(r.status).toBe(200);
    expect(r.body.rules).toHaveLength(3);
    expect(r.body.rules[0]).toMatchObject({ name: "A", match: "exact", local_part: "sales", sender_filter: "@partner.example\nvip@x.example", max_size_mb: 5, action: "forward", target: "ops@example.com", enabled: true, hits: 0, last_hit_at: null });
    expect(r.body.rules[2]).toMatchObject({ name: "C", action: "webhook", target: "shop", target_id: appId, enabled: false });
    expect(r.body.catchall).toBe("drop");
    expect((await E.DB.prepare("SELECT receiving_default FROM domains WHERE id = 'dom_a'").first<any>()).receiving_default).toBe("drop");
    const au = await E.DB.prepare("SELECT * FROM audit WHERE action = 'domain.rules' ORDER BY created_at DESC").first<any>();
    expect(au).toMatchObject({ target: "dom_a", actor: OWNER.sub });
    expect(JSON.parse(au.detail_json)).toMatchObject({ rules: 3, added: 3, removed: 0, catchall: { from: "forward_owner", to: "drop" } });
    // A hit on A, then: reorder (B first), rename A, delete C, add D.
    await handleInbound(E, mail(mime(), { from: "x@partner.example" }));
    const ids = r.body.rules.map((x: any) => x.id);
    const r2 = await putRules([
      { id: ids[1], name: "B", match: "wildcard", local_part: "inv*", action: "store" },
      { id: ids[0], name: "A2", match: "exact", local_part: "sales", sender_filter: "@partner.example", max_size_mb: 5, action: "forward", target: "ops@example.com" },
      { name: "D", match: "exact", local_part: "d", action: "drop" },
    ]);
    expect(r2.status).toBe(200);
    expect(r2.body.rules.map((x: any) => [x.name, x.hits])).toEqual([["B", 0], ["A2", 1], ["D", 0]]);
    expect(r2.body.rules[1].id).toBe(ids[0]);
    expect(r2.body.catchall).toBe("drop"); // unchanged when omitted
    expect(await E.DB.prepare("SELECT count(*) AS n FROM rules").first<any>()).toMatchObject({ n: 3 });
    const au2 = await E.DB.prepare("SELECT detail_json AS d FROM audit WHERE action = 'domain.rules' ORDER BY created_at DESC, id DESC").first<any>();
    expect(JSON.parse(au2.d)).toMatchObject({ added: 1, removed: 1 });
  });
  it("PUT validation: unverified destination (after one cache refresh), app without webhook, bad wildcard, bad size, too many, foreign id, bad catchall, no Origin", async () => {
    let r = await putRules([{ name: "x", match: "exact", local_part: "a", action: "forward", target: "pending@example.com" }]);
    expect(r.status).toBe(422); expect(r.body.name).toBe("destination_unverified");
    expect(cf.calls.filter((c) => c.path.includes("/email/routing/addresses")).length).toBe(2); // cache + refresh
    // It becomes verified in Cloudflare → the refresh sees it.
    cf.addresses[2].verified = "2026-12-06T00:00:00Z";
    r = await putRules([{ name: "x", match: "exact", local_part: "a", action: "forward", target: "pending@example.com" }]);
    expect(r.status).toBe(200);
    r = await putRules([{ name: "x", match: "exact", local_part: "a", action: "webhook", target: "nosuch" }]);
    expect(r.status).toBe(422); expect(r.body.name).toBe("app_no_webhook");
    r = await putRules([{ name: "x", match: "wildcard", local_part: "a*b", action: "drop" }]);
    expect(r.status).toBe(422); expect(r.body.message).toMatch(/local_part/);
    r = await putRules([{ name: "x", match: "exact", local_part: "a", action: "store", max_size_mb: 26 }]);
    expect(r.status).toBe(422); expect(r.body.message).toMatch(/max_size_mb/);
    r = await putRules(Array.from({ length: 51 }, (_, i) => ({ name: `r${i}`, match: "exact", local_part: `a${i}`, action: "drop" })));
    expect(r.status).toBe(422); expect(r.body.message).toMatch(/at most 50/);
    r = await putRules([{ id: "rule_01HZZZZZZZZZZZZZZZZZZZZZZZ", name: "x", match: "exact", local_part: "a", action: "drop" }]);
    expect(r.status).toBe(404);
    r = await putRules([], "forward_all");
    expect(r.status).toBe(422); expect(r.body.message).toMatch(/catchall/);
    r = await putRules([{ name: "x", match: "exact", local_part: "a", action: "drop", sender_filter: "not an address" }]);
    expect(r.status).toBe(422); expect(r.body.message).toMatch(/sender_filter/);
    const noOrigin = await dash("PUT", "/api/domains/dom_a/rules", { rules: [] }, { origin: null });
    expect(noOrigin.status).toBe(403);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM rules").first<any>()).toMatchObject({ n: 1 }); // only the one valid PUT landed
  });
  it("PUT when Cloudflare cannot list destinations and a forward is requested → 502, nothing written", async () => {
    cf.fail(/\/email\/routing\/addresses/, 500, 1000, "boom", 5);
    const r = await putRules([{ name: "x", match: "exact", local_part: "a", action: "forward", target: "ops@example.com" }]);
    expect(r.status).toBe(502);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM rules").first<any>()).toMatchObject({ n: 0 });
    // Rules without forwards do not need Cloudflare at all.
    expect((await putRules([{ name: "x", match: "exact", local_part: "a", action: "drop" }])).status).toBe(200);
  });
  it("PUT: the app name wins over a stale target_id copied from GET", async () => {
    const r2 = await dash("POST", "/api/apps", { name: "other", grants: ["dom_a"] });
    await dash("PATCH", `/api/apps/${r2.body.app.id}`, { webhook_url: "https://hooks.example.net/other" });
    const r = await putRules([{ name: "w", match: "exact", local_part: "a", action: "webhook", target: "other", target_id: appId }]);
    expect(r.status).toBe(200); expect(r.body.rules[0]).toMatchObject({ target: "other", target_id: r2.body.app.id });
    // A name that resolves to nothing never falls back to the stale id.
    expect((await putRules([{ name: "w", match: "exact", local_part: "a", action: "webhook", target: "missing", target_id: appId }])).status).toBe(422);
    // A catch-all the client states is written even when it equals what the server read (concurrent PUTs each land their own).
    const [x, y] = await Promise.all([putRules([], "store"), putRules([{ name: "k", match: "exact", local_part: "k", action: "drop" }], "forward_owner")]);
    expect(x.status + y.status).toBe(400);
    const au = await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'domain.rules'").first<any>();
    expect(au.n).toBeGreaterThanOrEqual(3);
  });
  it("PUT edge cases: exactly 50 rules ok; bare * refused; enabled as 1; id new_… is a new rule; removed domain 404", async () => {
    expect((await putRules(Array.from({ length: 50 }, (_, i) => ({ name: `r${i}`, match: "exact", local_part: `a${i}`, action: "drop" })))).status).toBe(200);
    expect((await putRules([{ name: "x", match: "wildcard", local_part: "*", action: "drop" }])).status).toBe(422);
    const r = await putRules([{ id: "new_1", name: "x", match: "exact", local_part: "a", action: "drop", enabled: 1 }]);
    expect(r.status).toBe(200); expect(r.body.rules[0].id).toMatch(/^rule_/); expect(r.body.rules[0].enabled).toBe(true);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM rules").first<any>()).toMatchObject({ n: 1 });
    await E.DB.prepare("UPDATE domains SET removed_at = ?1 WHERE id = 'dom_a'").bind(new Date().toISOString()).run();
    expect((await dash("GET", "/api/domains/dom_a/rules")).status).toBe(404);
    expect((await putRules([])).status).toBe(404);
  });
  it("concurrent PUTs replace, never union", async () => {
    const mk = (p: string) => Array.from({ length: 40 }, (_, i) => ({ name: `${p}${i}`, match: "exact", local_part: `${p}${i}`, action: "drop" }));
    await Promise.all([putRules(mk("a")), putRules(mk("b"))]);
    const n = (await E.DB.prepare("SELECT count(*) AS n FROM rules").first<any>()).n;
    expect(n).toBe(40);
    expect((await putRules([])).status).toBe(200);
    expect(await E.DB.prepare("SELECT count(*) AS n FROM rules").first<any>()).toMatchObject({ n: 0 });
  });
  it("a rule belonging to another domain cannot be claimed through PUT on this one", async () => {
    await seedDomain("dom_b", "b.example.com");
    const rb = await dash("PUT", "/api/domains/dom_b/rules", { rules: [{ name: "b", match: "exact", local_part: "x", action: "drop" }] });
    const idB = rb.body.rules[0].id;
    const r = await putRules([{ id: idB, name: "stolen", match: "exact", local_part: "x", action: "drop" }]);
    expect(r.status).toBe(404);
    expect((await E.DB.prepare("SELECT domain_id, name FROM rules WHERE id = ?1").bind(idB).first<any>())).toMatchObject({ domain_id: "dom_b", name: "b" });
  });
});
