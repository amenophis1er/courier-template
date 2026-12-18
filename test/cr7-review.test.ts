import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, OWNER } from "./dash";
import { E, connect, resetFake, onCf, appWithKey } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { runProbe, probeAddress, zoneFor, compare, withStatus, listZones, ensureProbeSuppression, STAGES, type DnsRecord, type DnsStatus } from "../src/domains";
import { sync } from "../src/jobs/sync";
import { onJob } from "../src/jobs/queue";
import { openAlert, resolveAlert, acknowledgeAlert } from "../src/alerts";

/**
 * each pins a behaviour that a mutation of src/domains.ts, src/jobs/sync.ts, src/alerts.ts, the * routes or the probe job left standing under test/cr7.test.ts, or a spec/A19 statement no test covered, or a loose
 * assertion of cr7.test.ts tightened. The mutation each kills is named in its title (M<n> of the review table).
 */
let cf: FakeCloudflare;
const row = (id: string) => E.DB.prepare("SELECT * FROM domains WHERE id = ?1").bind(id).first<any>();
const owned = async (id: string) => JSON.parse((await row(id)).owned_json);
const dnsJson = async (id: string) => JSON.parse((await row(id)).dns_json);
const stage = (id: string) => dash("POST", `/api/domains/${id}/stage`);
const audits = async (action: string) => (await E.DB.prepare("SELECT target, detail_json, actor, ip FROM audit WHERE action = ?1 ORDER BY rowid").bind(action).all<any>()).results.map((x) => ({ ...x, detail: JSON.parse(x.detail_json) }));
const alerts = (state = "") => dash("GET", `/api/alerts${state ? `?state=${state}` : ""}`);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const H = 60 * 60_000;
const confirmSend = () => { cf.send = (body) => ({ result: { message_id: "<probe@example.com>", delivered: [], queued: [body.to[0].address], permanent_bounces: [], suppressed_recipients: [body.to[1].address] } }); };
const queueMsg = (body: unknown) => ({ body, ack: () => {}, retry: () => {}, attempts: 1 }) as any;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function created(name = "mail.example.com", dmarc = "reject") {
  const r = await dash("POST", "/api/domains", { name, dmarc });
  if (r.status !== 201) throw new Error(`create ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.domain.id as string;
}
async function onboarded(name = "mail.example.com") {
  const id = await created(name);
  confirmSend();
  for (let i = 0; i < 6; i++) { const r = await stage(id); if (r.body.domain.stage === "done") break; if (r.body.failed) throw new Error(`stage failed: ${JSON.stringify(r.body.failed)}`); }
  return id;
}

beforeEach(async () => {
  await resetDb();
  resetFake();
  cf = new FakeCloudflare();
  onCf(cf.handle);
  await connect();
  await E.DB.prepare("UPDATE settings SET owner_email = ?1, alert_to = NULL WHERE id = 1").bind(OWNER.email).run();
});

describe("zones and records (pure functions and preview)", () => {
  it("M01: zoneFor picks the longest zone that is the name or a parent, whatever the list order", async () => {
    const zones = [{ id: "z1", name: "example.com" }, { id: "z2", name: "corp.example.com" }];
    expect(zoneFor(zones, "mail.corp.example.com")).toEqual({ id: "z2", name: "corp.example.com" });
    expect(zoneFor([...zones].reverse(), "mail.corp.example.com")).toEqual({ id: "z2", name: "corp.example.com" });
    expect(zoneFor(zones, "corp.example.com")).toEqual({ id: "z2", name: "corp.example.com" });
    expect(zoneFor(zones, "mail.example.com")).toEqual({ id: "z1", name: "example.com" });
    expect(zoneFor(zones, "notexample.com")).toBeNull(); // a suffix match needs the dot
    expect(zoneFor(zones, "example.com.evil.net")).toBeNull();
    // Through the API: the nested zone wins and the sending domain is created in it.
    cf.zones.push({ id: "zone3", name: "corp.example.com" });
    const p = await dash("POST", "/api/domains", { name: "mail.corp.example.com", preview: true });
    expect(p.body.zone).toBe("corp.example.com");
    const c = await dash("POST", "/api/domains", { name: "mail.corp.example.com" });
    expect(c.body.domain).toMatchObject({ zone: "corp.example.com", zone_id: "zone3" });
    expect([...cf.subdomains.values()][0].zone).toBe("zone3");
  });

  it("M50: listZones pages through the account 50 at a time and stops at 200 zones", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `z${i}`, name: `z${String(i).padStart(3, "0")}.example` }));
    let zones = many(120);
    const pages: string[] = [];
    onCf(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/zones") && (init?.method ?? "GET") === "GET") {
        pages.push(url.search);
        const page = Number(url.searchParams.get("page"));
        const per = Number(url.searchParams.get("per_page"));
        expect(per).toBe(50);
        expect(url.searchParams.get("status")).toBe("active");
        const total_pages = Math.ceil(zones.length / per);
        // Reverse order on the wire so the sort is observable.
        const slice = [...zones].reverse().slice((page - 1) * per, page * per).map((z) => ({ ...z, name: z.name.toUpperCase(), status: "active" }));
        return Response.json({ success: true, errors: [], messages: [], result: slice, result_info: { page, per_page: per, total_pages, count: slice.length, total_count: zones.length } });
      }
      return cf.handle(input, init);
    });
    const out = await listZones(E);
    expect(out).toHaveLength(120);
    expect(out.map((z) => z.name)).toEqual(many(120).map((z) => z.name)); // lowercased and sorted
    expect(pages).toEqual([1, 2, 3].map((p) => `?account.id=acct0123456789abcdef&status=active&per_page=50&page=${p}`));
    pages.length = 0;
    zones = many(260);
    const capped = await listZones(E);
    expect(capped).toHaveLength(200);
    expect(pages).toHaveLength(4);
    // An empty page ends the loop even when result_info promises more.
    pages.length = 0;
    zones = [];
    expect(await listZones(E)).toEqual([]);
    expect(pages).toHaveLength(1);
  });

  it("M03: compare treats a quoted TXT value and a trailing dot as the same record", async () => {
    const required: DnsRecord[] = cf.requiredFor("mail.example.com");
    const existing = [
      { id: "e1", type: "TXT", name: "cf-bounce.mail.example.com.", content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' },
      { id: "e2", type: "MX", name: "CF-Bounce.mail.example.com", content: "Route1.mx.cloudflare.net.", priority: 69 },
      { id: "e3", type: "TXT", name: "_dmarc.mail.example.com", content: '"v=DMARC1; p=reject; rua=mailto:dmarc@example.com"' },
    ];
    const rows = compare(required, existing, { subdomain: true, records: ["e2"], subscription: false, routing_enabled_by_us: false, catch_all_by_us: false }, "reject");
    const by = Object.fromEntries(rows.map((x) => [`${x.type} ${x.name} ${x.priority ?? ""}`.trim(), x]));
    expect(by["TXT cf-bounce.mail.example.com"]).toEqual({ type: "TXT", name: "cf-bounce.mail.example.com", value: "v=spf1 include:_spf.mx.cloudflare.net ~all", existing: "v=spf1 include:_spf.mx.cloudflare.net ~all", action: "identical" }); // shown unquoted
    expect(by["MX cf-bounce.mail.example.com 69"]).toEqual({ type: "MX", name: "cf-bounce.mail.example.com", value: "route1.mx.cloudflare.net", priority: 69, existing: "Route1.mx.cloudflare.net.", action: "added" });
    expect(by["TXT _dmarc.mail.example.com"].action).toBe("identical");
    expect(by["MX cf-bounce.mail.example.com 71"]).toEqual({ type: "MX", name: "cf-bounce.mail.example.com", value: "route2.mx.cloudflare.net", priority: 71, existing: null, action: "add" });
    // Same through the preview: the fake stores quoted TXT content as Cloudflare does.
    cf.records.push({ id: "q1", type: "TXT", name: "cf-bounce._domainkey.mail.example.com", content: '"v=DKIM1; k=rsa; p=MIIBIjANBgkqhki"' });
    const p = await dash("POST", "/api/domains", { name: "mail.example.com", preview: true });
    expect(p.body.records.find((x: any) => x.name.includes("_domainkey")).action).toBe("identical");
  });

  it("M04: an MX under cf-bounce pointing elsewhere is 'differs' only while no Cloudflare MX is there; the same MX with another priority differs", () => {
    const required: DnsRecord[] = cf.requiredFor("mail.example.com");
    const own = { subdomain: true, records: [], subscription: false, routing_enabled_by_us: false, catch_all_by_us: false };
    const foreign = { id: "f", type: "MX", name: "cf-bounce.mail.example.com", content: "mail.foreign.net", priority: 10 };
    let rows = compare(required, [foreign], own, "reject").filter((x) => x.type === "MX");
    expect(rows.map((x) => [x.action, x.existing])).toEqual([["differs", "mail.foreign.net"], ["differs", "mail.foreign.net"], ["differs", "mail.foreign.net"]]);
    // Once one Cloudflare MX is present under the name the foreign one no longer makes the other rows "differs".
    const route1 = { id: "r1", type: "MX", name: "cf-bounce.mail.example.com", content: "route1.mx.cloudflare.net", priority: 69 };
    rows = compare(required, [foreign, route1], own, "reject").filter((x) => x.type === "MX");
    expect(rows.map((x) => [x.action, x.existing])).toEqual([["identical", "route1.mx.cloudflare.net"], ["add", null], ["add", null]]);
    // MX rows compare the priority too (A19).
    rows = compare(required, [{ ...route1, priority: 10 }], own, "reject").filter((x) => x.type === "MX");
    expect(rows[0]).toMatchObject({ action: "differs", existing: "route1.mx.cloudflare.net (priority 10)" }); // same host, wrong priority: a conflict, not a missing record
    // A TXT under the name with another value is "differs" (left alone).
    const spf = compare(required, [{ id: "s", type: "TXT", name: "cf-bounce.mail.example.com", content: "v=spf1 -all" }], own, "reject").find((x) => x.type === "TXT" && x.name === "cf-bounce.mail.example.com");
    expect(spf).toMatchObject({ action: "differs", existing: "v=spf1 -all" });
  });

  it("M06: withStatus attaches an error only to the rows its code names; sending_subdomain.conflict hits every row; .missing is pending, else failed", () => {
    const rows = compare(cf.requiredFor("mail.example.com"), [], { subdomain: true, records: [], subscription: false, routing_enabled_by_us: false, catch_all_by_us: false }, "reject");
    const kind = (r: { type: string; name: string; value: string }) => (r.type === "MX" ? "mx" : r.name.startsWith("_dmarc.") ? "dmarc" : r.name.includes("._domainkey.") ? "dkim" : "spf");
    const st = (status: DnsStatus["status"], errors: DnsStatus["errors"]): DnsStatus => ({ status, records: [], errors });
    let v = withStatus(rows, st("misconfigured", [{ code: "spf.foreign", existing: { type: "TXT", name: "cf-bounce.mail.example.com", content: "v=spf1 -all" } }]), null);
    expect(Object.fromEntries(v.map((r) => [kind(r) + (r.priority ?? ""), r.verification]))).toEqual({
      mx69: { status: "ready" }, mx71: { status: "ready" }, mx83: { status: "ready" }, dkim: { status: "ready" }, dmarc: { status: "ready" },
      spf: { status: "failed", reason: "spf.foreign: found TXT v=spf1 -all" },
    });
    v = withStatus(rows, st("misconfigured", [{ code: "sending_subdomain.conflict", conflicting_subdomain: "other.example.com" }]), "2026-01-01T00:00:00.000Z");
    expect(new Set(v.map((r) => JSON.stringify(r.verification)))).toEqual(new Set([JSON.stringify({ status: "failed", reason: "sending_subdomain.conflict: conflicts with other.example.com", drift_since: "2026-01-01T00:00:00.000Z" })]));
    v = withStatus(rows, st("unconfigured", [{ code: "mx.missing" }, { code: "domainkey.missing" }]), null);
    expect(v.map((r) => `${kind(r)}:${r.verification!.status}`)).toEqual(["mx:pending", "mx:pending", "mx:pending", "spf:pending", "dkim:pending", "dmarc:pending"]); // unconfigured rows without an error are pending too
    v = withStatus(rows, st("unlocked", [{ code: "dmarc.missing" }]), null);
    expect(v.map((r) => `${kind(r)}:${r.verification!.status}`)).toEqual(["mx:ready", "mx:ready", "mx:ready", "spf:ready", "dkim:ready", "dmarc:pending"]);
    expect(withStatus(rows, null, null)).toBe(rows);
  });
});

describe("create and preview", () => {
  it("M29 M48 M73 M78: the full view at stage created, preview reports existing_id and the DMARC p=none value, the create audit row", async () => {
    const r = await dash("POST", "/api/domains", { name: "mail.example.com" });
    expect(r.status).toBe(201);
    const id = r.body.domain.id as string;
    expect(id).toMatch(/^dom_/);
    expect(r.body.domain).toEqual({
      id, name: "mail.example.com", zone: "example.com", zone_id: "zone1", sending: "pending", receiving: "off", stage: "created", pending_reason: "records not added yet", failed_error: null,
      created_at: expect.stringMatching(ISO), events_last_seen: null, apps_granted: 0, removed_at: null, sendable: false,
      drop_suppressed: false, drop_suppressed_confirmed_at: null, preview_enabled: true, dmarc_policy: "reject", probe: null,
    });
    expect(r.body.records.map((x: any) => x.action)).toEqual(["add", "add", "add", "add", "add", "add"]);
    expect(await dnsJson(id)).toEqual({ records: r.body.records, status: null, checked_at: expect.stringMatching(ISO), verified_at: null, drift_since: null });
    // Preview of a name that is already added names the row; with dmarc none the DMARC value shown is p=none.
    const p = await dash("POST", "/api/domains", { name: "mail.example.com", preview: true, dmarc: "none" });
    expect(p.body.existing_id).toBe(id);
    expect(p.body.records.find((x: any) => x.name.startsWith("_dmarc."))).toEqual({ type: "TXT", name: "_dmarc.mail.example.com", value: "v=DMARC1; p=none; rua=mailto:dmarc@example.com", existing: null, action: "add" });
    expect((await dash("POST", "/api/domains", { name: "other.org", preview: true })).body.existing_id).toBeUndefined();
    // the policy counts. An existing p=reject DMARC is "differs" when none was chosen (Ownsend leaves it alone).
    cf.records.push({ id: "dm", type: "TXT", name: "_dmarc.other.org", content: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com" });
    expect((await dash("POST", "/api/domains", { name: "other.org", preview: true, dmarc: "none" })).body.records.find((x: any) => x.name.startsWith("_dmarc."))).toMatchObject({ action: "differs", existing: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com", value: "v=DMARC1; p=none; rua=mailto:dmarc@example.com" });
    // A DMARC with another rua is "differs" (left alone), whatever the policy chosen.
    cf.records[cf.records.length - 1].content = "v=DMARC1; p=reject";
    expect((await dash("POST", "/api/domains", { name: "other.org", preview: true, dmarc: "none" })).body.records.find((x: any) => x.name.startsWith("_dmarc."))).toMatchObject({ action: "differs", existing: "v=DMARC1; p=reject" });
    // Audit rows: one per create, the adopted flag true only for a pre-existing subdomain.
    cf.subdomains.set("pre", { tag: "pre", zone: "zone2", name: "other.org", drop_suppressed_recipients: false, preview_enabled: true });
    const a = await dash("POST", "/api/domains", { name: "other.org", dmarc: "none" });
    await expect(audits("domain.create").then((x) => x.map((y) => [y.target, y.actor, y.ip, y.detail]))).resolves.toEqual([
      [id, OWNER.sub, "203.0.113.9", { name: "mail.example.com", zone: "example.com", dmarc: "reject", reused_row: false }],
      [a.body.domain.id, OWNER.sub, "203.0.113.9", { name: "other.org", zone: "other.org", dmarc: "none", reused_row: false }],
    ]);
    // Adoption of a pre-existing sending subdomain is its own audit row.
    expect((await audits("domain.adopt")).map((y) => [y.target, y.detail])).toEqual([[a.body.domain.id, { name: "other.org", subdomain: "pre" }]]);
    expect((await dash("POST", "/api/domains", { name: "other.org", dmarc: "maybe" })).body).toMatchObject({ statusCode: 400, name: "invalid_parameter" });
  });

  it("M30: the list keeps removed domains after the live ones, each group by name", async () => {
    const a = await created("a.example.com");
    const b = await created("b.example.com");
    const c = await created("c.example.com");
    await dash("DELETE", `/api/domains/${a}`);
    expect((await dash("GET", "/api/domains")).body.domains.map((d: any) => d.name)).toEqual(["b.example.com", "c.example.com", "a.example.com"]);
    void b; void c;
  });
});

describe("stages", () => {
  it("M77: the stage audit rows name each stage with ok: true, and a failure with the error text (tightened from toContain)", async () => {
    const id = await created();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 500, 10000, "boom", 1, "PATCH");
    confirmSend();
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) { const r = await stage(id); seen.push(r.body.failed ? `failed:${r.body.failed.key}` : r.body.domain.stage); if (r.body.domain.stage === "done") break; }
    expect(seen).toEqual(["dns_ready", "failed:drop_set", "drop_set", "drop_confirmed", "subscribed", "done"]);
    expect((await audits("domain.stage")).map((x) => x.detail)).toEqual([
      { stage: "created", ok: true }, { stage: "records_added", ok: true }, { stage: "drop_set", ok: false, error: "Cloudflare API 500 (10000): boom" }, { stage: "drop_set", ok: true },
      { stage: "drop_confirmed", ok: true, probe: "confirmed" }, { stage: "subscribed", ok: true }, { stage: "done", ok: true },
    ]);
    // A stage call on a done domain writes an audit row? No: nothing ran, nothing audited.
    await stage(id);
    expect(await audits("domain.stage")).toHaveLength(7);
  });

  it("pending_reason follows the stage: records not added yet → the DNS error codes → suppression not confirmed → null", async () => {
    const id = await created();
    cf.dnsStatus.set([...cf.subdomains.keys()][0], ["dkim.missing", "spf.foreign"]);
    let r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "records_added", pending_reason: "dkim.missing, spf.foreign", failed_error: null });
    cf.dnsStatus.set([...cf.subdomains.keys()][0], "ready");
    r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "dns_ready", sending: "verified", pending_reason: "suppression handling not confirmed yet" });
    expect((await stage(id)).body.domain.pending_reason).toBe("suppression handling not confirmed yet");
    confirmSend();
    expect((await stage(id)).body.domain).toMatchObject({ stage: "drop_confirmed", pending_reason: null, sendable: true });
  });

  it("M08 M09: verified_at survives re-checks while verified; drift_since is kept across failing re-checks and cleared on recovery", async () => {
    const id = await onboarded();
    const tag = (await row(id)).cf_subdomain_id;
    const d0 = await dnsJson(id);
    expect(d0.verified_at).toMatch(ISO);
    await new Promise((r) => setTimeout(r, 3));
    const rc = await dash("GET", `/api/domains/${id}/records`);
    expect(rc.body).toEqual({ records: expect.any(Array), stages: STAGES, checked_at: expect.stringMatching(ISO), status: "ready" });
    expect(rc.body.checked_at > d0.checked_at).toBe(true);
    const d1 = await dnsJson(id);
    expect(d1.verified_at).toBe(d0.verified_at);
    expect((await dash("GET", `/api/domains/${id}`)).body.sending.verified_at).toBe(d0.verified_at);
    // Drift: the first failing check dates it; the next failing check keeps the date.
    cf.dnsStatus.set(tag, ["dkim.missing"]);
    await new Promise((r) => setTimeout(r, 3));
    await sync(E);
    const d2 = await dnsJson(id);
    expect(d2.drift_since).toMatch(ISO);
    expect(d2.verified_at).toBe(d0.verified_at);
    expect((await row(id)).sending_reason).toBe("was ready, now failing: dkim.missing");
    expect(d2.records.find((x: any) => x.name.includes("_domainkey")).verification).toEqual({ status: "pending", reason: "dkim.missing", drift_since: d2.drift_since });
    await new Promise((r) => setTimeout(r, 3));
    await dash("GET", `/api/domains/${id}/records`);
    const d3 = await dnsJson(id);
    expect(d3.drift_since).toBe(d2.drift_since);
    expect(d3.checked_at > d2.checked_at).toBe(true);
    // Recovery: drift cleared; verified_at is re-stamped (the domain was pending when it became ready again).
    cf.dnsStatus.set(tag, "ready");
    await new Promise((r) => setTimeout(r, 3));
    await sync(E);
    const d4 = await dnsJson(id);
    expect(d4.drift_since).toBeNull();
    expect(d4.verified_at > d0.verified_at).toBe(true);
    expect((await row(id))).toMatchObject({ sending_state: "verified", sending_reason: null });
  });

  it("M14 M18: a probe whose owner copy bounced is not confirmed even with the probe address suppressed; the attempt row is the system app's with request_ip probe", async () => {
    const id = await created();
    await stage(id); await stage(id);
    let headers: Record<string, string> = {};
    cf.send = (body) => { headers = body.headers; return { result: { message_id: "<p1@example.com>", delivered: [], queued: [], permanent_bounces: [body.to[0].address], suppressed_recipients: [body.to[1].address] } }; };
    await E.DB.prepare("UPDATE apps SET name = 'ownsend' WHERE id = 'app_system'").run(); // the header is the system app's current name
    const r = await stage(id);
    await E.DB.prepare("UPDATE apps SET name = 'ownsend' WHERE id = 'app_system'").run();
    expect(headers["X-Ownsend-App"]).toBe("ownsend");
    expect(r.body.failed).toBeNull();
    expect(r.body.domain).toMatchObject({ stage: "drop_set", drop_suppressed_confirmed_at: null, sendable: false, probe: { tries: 1, last: "owner not queued, probe suppressed" } });
    const a = await E.DB.prepare("SELECT * FROM attempts").first<any>();
    expect(a).toMatchObject({
      app_id: "app_system", key_id: null, domain_id: id, from_addr: "ownsend@mail.example.com", from_name: "Ownsend", subject: "Ownsend: suppression check for mail.example.com",
      recipient_count: 2, charged: 0, state: "partial", reason: null, cf_message_id: "<p1@example.com>", rfc_message_id: "<p1@example.com>", cf_error_code: null, request_ip: "probe",
    });
    expect(a.finished_at).toBe(a.created_at);
    expect(JSON.parse(a.response_json).result.permanent_bounces).toEqual([OWNER.email]);
    const recs = (await E.DB.prepare("SELECT address, status, terminal, rank, reason FROM recipients WHERE attempt_id = ?1 ORDER BY address").bind(a.id).all<any>()).results;
    expect(recs).toEqual([
      { address: OWNER.email, status: "bounced_hard", terminal: 1, rank: 6, reason: null }, // RANK.bounced_hard, as the send path ranks it
      { address: probeAddress("mail.example.com"), status: "suppressed", terminal: 1, rank: 6, reason: "dropped by Cloudflare (probe)" },
    ]);
    // Owner delivered (not just queued) counts; and a confirmed probe stamps both dates with the same instant.
    cf.send = (body) => ({ result: { message_id: "<p2@example.com>", delivered: [body.to[0].address], queued: [], permanent_bounces: [], suppressed_recipients: [body.to[1].address] } });
    const ok = await stage(id);
    expect(ok.body.domain.stage).toBe("drop_confirmed");
    expect(ok.body.domain.probe).toEqual({ tries: 2, last: "confirmed", confirmed_at: ok.body.domain.drop_suppressed_confirmed_at });
    expect(ok.body.domain.drop_suppressed_confirmed_at).toMatch(ISO);
    expect((await E.DB.prepare("SELECT charged, state FROM attempts ORDER BY created_at DESC LIMIT 1").first<any>())).toEqual({ charged: 1, state: "partial" });
  });

  it("M76: the queue consumer passes the try number, so a replayed message runs no second probe", async () => {
    const id = await created();
    await stage(id); await stage(id);
    const attempts = async () => (await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n;
    await onJob(queueMsg({ kind: "domain.probe", domain_id: id, try: 1 }), E);
    expect(await attempts()).toBe(1);
    expect(JSON.parse((await row(id)).probe_json)).toEqual({ tries: 1, last: "owner queued, probe not in suppressed_recipients", next_try: 2 });
    await onJob(queueMsg({ kind: "domain.probe", domain_id: id, try: 1 }), E); // redelivered
    expect(await attempts()).toBe(1);
    await onJob(queueMsg({ kind: "domain.probe", domain_id: id, try: 2 }), E);
    expect(await attempts()).toBe(2);
    // A probe for a domain that is not at drop_set is skipped without a send; a removed one too.
    const other = await created("x.example.com");
    expect(await runProbe(E, other, { fromQueue: true, tryNo: 1 })).toBe("skipped");
    await dash("DELETE", `/api/domains/${id}`);
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 3 })).toBe("skipped");
    expect(await attempts()).toBe(2);
  });

  it("M20: ensureProbeSuppression looks before it creates; sync does not duplicate the entry", async () => {
    expect(await ensureProbeSuppression(E, "mail.example.com")).toEqual({ created: true });
    expect(await ensureProbeSuppression(E, "mail.example.com")).toEqual({ created: false });
    expect(cf.suppressions).toHaveLength(1);
    expect(cf.calls.filter((c) => c.method === "POST" && c.path.endsWith("/email/sending/suppressions"))).toHaveLength(1);
    expect(cf.calls.find((c) => c.method === "POST" && c.path.endsWith("/email/sending/suppressions"))!.body).toEqual({ email: "suppressed-probe@mail.example.com", scope: { type: "account" }, note: "ownsend_probe" });
    const cached = await E.DB.prepare("SELECT * FROM suppressions WHERE address_norm = ?1").bind("suppressed-probe@mail.example.com").first<any>();
    expect(cached).toMatchObject({ scope: "account", reason: "ownsend_probe", source: "ownsend", cf_id: cf.suppressions[0].id, expires_at: null, read_only: 0 });
    const id = await onboarded();
    await sync(E); await sync(E);
    expect(cf.suppressions.map((s) => s.email)).toEqual(["suppressed-probe@mail.example.com"]);
    void id;
  });
});

describe("detail", () => {
  it("M34 M35 M36: subscription none/active/missing, events.silent with its one-hour grace, apps_granted excludes the system app", async () => {
    const id = await created();
    let d = await dash("GET", `/api/domains/${id}`);
    expect(d.body.receiving).toEqual({ catchall: "forward_owner", subscription: "none", inbound_24h: 0, default: "forward_owner", reason: null });
    expect(d.body.events).toEqual({ last_seen_at: null, silent: false });
    expect(d.body.sending).toEqual({ verified_at: null, checked_at: expect.anything(), last_send_at: null, sent_24h: 0, delivered_24h: 0, bounced_24h: 0, sent_30d: 0 });
    expect(d.body.owned).toEqual({ subdomain: true, records: [], subscription: false, routing_enabled_by_us: false, catch_all_by_us: false, routing_zone_by_us: false, routing_records: [], catch_all_prev: null, fix_before: null });
    await dash("DELETE", `/api/domains/${id}`);
    const id2 = await onboarded();
    d = await dash("GET", `/api/domains/${id2}`);
    expect(d.body.receiving.subscription).toBe("active");
    expect(d.body.domain.apps_granted).toBe(0); // the system grant exists but is not counted
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id2).first()).toEqual({ 1: 1 });
    const { app } = await appWithKey({ grants: [id2] });
    d = await dash("GET", `/api/domains/${id2}`);
    expect(d.body.domain.apps_granted).toBe(1);
    expect(d.body.grants).toEqual([{ id: app.id, name: "shop", default_from_uses_domain: false }]);
    await dash("PATCH", `/api/apps/${app.id}`, { default_from: "Shop <no-reply@mail.example.com>" });
    expect((await dash("GET", `/api/domains/${id2}`)).body.grants[0].default_from_uses_domain).toBe(true);
    expect((await dash("GET", "/api/domains")).body.domains.find((x: any) => x.id === id2).apps_granted).toBe(1);
    // Subscription seen too long ago → missing.
    await E.DB.prepare("UPDATE domains SET subscription_ok_at = ?2 WHERE id = ?1").bind(id2, ago(3 * H)).run();
    expect((await dash("GET", `/api/domains/${id2}`)).body.receiving.subscription).toBe("missing");
    // Silent: a send two hours ago and no event → silent. The probe never counts (it goes out before the subscription exists).
    await E.DB.prepare("UPDATE attempts SET created_at = ?2 WHERE domain_id = ?1").bind(id2, ago(2 * H)).run();
    d = await dash("GET", `/api/domains/${id2}`);
    expect(d.body.events).toEqual({ last_seen_at: null, silent: false });
    await E.DB.prepare("UPDATE attempts SET request_ip = '203.0.113.1' WHERE domain_id = ?1").bind(id2).run();
    d = await dash("GET", `/api/domains/${id2}`);
    expect(d.body.events).toEqual({ last_seen_at: null, silent: true });
    expect(d.body.sending.last_send_at).toBe((await E.DB.prepare("SELECT created_at FROM attempts WHERE domain_id = ?1").bind(id2).first<any>()).created_at);
    // An event seen before the send does not answer for it; one after it does.
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1").bind(id2, ago(2.5 * H)).run();
    expect((await dash("GET", `/api/domains/${id2}`)).body.events.silent).toBe(true);
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1").bind(id2, ago(1.5 * H)).run();
    expect((await dash("GET", `/api/domains/${id2}`)).body.events.silent).toBe(false);
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1").bind(id2, ago(3.5 * H)).run();
    expect((await dash("GET", `/api/domains/${id2}`)).body.events.silent).toBe(true);
    // A send older than a day does not count.
    await E.DB.prepare("UPDATE attempts SET created_at = ?2 WHERE domain_id = ?1").bind(id2, ago(25 * H)).run();
    expect((await dash("GET", `/api/domains/${id2}`)).body.events.silent).toBe(false);
  });
});

describe("receiving and patch", () => {
  it("M44 M70 M74: enabling twice PUTs the catch-all once; routing already on is adopted, not owned; validation errors", async () => {
    const id = await onboarded("example.com");
    cf.routing.set("zone1", { enabled: true, status: "ready" });
    const plan = await dash("GET", `/api/domains/${id}/receiving`);
    expect(plan.body).toEqual({ routing: { enabled: true, status: "ready" }, mx: [], foreign_mx: false, rules: [], catch_all: null, can_enable: true, refusal: null });
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: true })).status).toBe(200);
    expect(cf.calls.filter((c) => c.path === "/zones/zone1/email/routing/enable")).toHaveLength(0);
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: false, catch_all_by_us: true });
    expect((await dash("GET", `/api/domains/${id}/receiving`)).body.catch_all).toEqual({ enabled: true, actions: [{ type: "worker", value: ["ownsend"] }], ours: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "drop" });
    expect(cf.calls.filter((c) => c.method === "PUT" && c.path === "/zones/zone1/email/routing/rules/catch_all")).toHaveLength(1);
    expect((await row(id)).receiving_default).toBe("drop"); // the default still follows the call
    expect((await audits("domain.receiving.enable")).map((x) => x.detail)).toEqual([
      { default: "forward_owner", owned: { subdomain: true, records: expect.any(Array), subscription: true, routing_enabled_by_us: false, catch_all_by_us: true, routing_zone_by_us: false, routing_records: [], catch_all_prev: null, fix_before: null } },
      { default: "drop", owned: expect.objectContaining({ routing_enabled_by_us: false, catch_all_by_us: true }) },
    ]);
    // Disabling undoes only the catch-all.
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")).toEqual({ enabled: true, status: "ready" });
    expect(cf.catchAll.get("zone1")!.enabled).toBe(false);
    expect(cf.calls.filter((c) => c.path === "/zones/zone1/email/routing/disable")).toHaveLength(0);
    // Validation.
    expect((await dash("POST", `/api/domains/${id}/receiving`, {})).body).toEqual({ statusCode: 422, name: "validation_error", message: "enabled is required." });
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: "yes" })).body).toMatchObject({ statusCode: 422, message: "enabled must be true or false." });
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "bounce" })).body).toEqual({ statusCode: 422, name: "validation_error", message: "default must be forward_owner or drop." });
    expect((await dash("PATCH", `/api/domains/${id}`, { preview_enabled: "no" })).body).toMatchObject({ statusCode: 422, message: "preview_enabled must be true or false." });
    expect((await row(id)).receiving_state).toBe("off");
  });

  it("M46: a Cloudflare failure while disabling is reported in receiving_reason and the audit row; ownership of what is still on is kept", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: true, catch_all_by_us: true });
    cf.fail(/\/email\/routing\/rules\/catch_all$/, 500, 1, "boom", 1, "PUT");
    const off = await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.domain.receiving).toBe("off");
    expect((await row(id))).toMatchObject({ receiving_state: "off", receiving_reason: "catch-all: Cloudflare API 500 (1): boom" });
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: false, catch_all_by_us: true }); // the catch-all is still ours to clean up
    expect(cf.catchAll.get("zone1")!.enabled).toBe(true);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
    expect((await audits("domain.receiving.disable")).map((x) => x.detail)).toEqual([{ errors: ["catch-all: Cloudflare API 500 (1): boom"] }]);
    expect((await dash("GET", `/api/domains/${id}`)).body.receiving.reason).toBe("catch-all: Cloudflare API 500 (1): boom");
    // Disabling again cleans the catch-all and clears the reason.
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect((await row(id))).toMatchObject({ receiving_reason: null });
    expect(await owned(id)).toMatchObject({ catch_all_by_us: false });
    expect(cf.catchAll.get("zone1")!.enabled).toBe(false);
    // The remove plan then lists nothing about routing.
    expect((await dash("GET", `/api/domains/${id}/remove-plan`)).body.deletes.filter((x: string) => x.startsWith("Email Routing"))).toEqual([]);
  });

  it("the full receiving plan with a foreign MX (tightened from toMatchObject), and the exact refusal", async () => {
    const id = await onboarded("example.com");
    cf.records.push({ id: "mx-g", type: "MX", name: "example.com", content: "aspmx.l.google.com", priority: 1 });
    cf.rules.set("zone1", [{ name: "sales", enabled: "true", matchers: [{ type: "literal", field: "to", value: "sales@example.com" }], actions: [{ type: "forward", value: ["a@b.c"] }] }]);
    const plan = await dash("GET", `/api/domains/${id}/receiving`);
    expect(plan.body).toEqual({
      routing: { enabled: false, status: "unconfigured" }, mx: [{ content: "aspmx.l.google.com", priority: 1, name: "example.com" }], foreign_mx: true,
      rules: [{ name: "sales", enabled: true, matchers: [{ type: "literal", field: "to", value: "sales@example.com" }], actions: [{ type: "forward", value: ["a@b.c"] }] }],
      catch_all: null, can_enable: false,
      refusal: "MX for example.com points at another mail provider (aspmx.l.google.com). Enabling Email Routing would take over its incoming mail. Ownsend refuses.",
    });
    const refused = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(refused.body).toEqual({ statusCode: 409, name: "mx_in_use", message: plan.body.refusal });
    expect((await audits("domain.receiving.enable"))).toEqual([]);
  });

  it("M47: PATCH, enabling receiving and the stage button refuse a removed domain with 409 domain_removed; the patch audit row carries the patch", async () => {
    const id = await onboarded();
    const p = await dash("PATCH", `/api/domains/${id}`, { preview_enabled: false });
    expect(p.status).toBe(200);
    expect((await audits("domain.update")).map((x) => [x.target, x.detail])).toEqual([[id, { preview_enabled: false }]]);
    // A patch with nothing to change writes nothing and audits nothing.
    expect((await dash("PATCH", `/api/domains/${id}`, {})).status).toBe(200);
    expect(await audits("domain.update")).toHaveLength(1);
    await dash("DELETE", `/api/domains/${id}`);
    for (const [m, path, body] of [["PATCH", `/api/domains/${id}`, { preview_enabled: true }], ["POST", `/api/domains/${id}/receiving`, { enabled: true }], ["POST", `/api/domains/${id}/stage`, undefined], ["GET", `/api/domains/${id}/records`, undefined]] as const) {
      const r = await dash(m, path, body);
      expect(r.body, `${m} ${path}`).toEqual({ statusCode: 409, name: "domain_removed", message: "This domain was removed." });
    }
    expect(cf.calls.filter((c) => c.method === "PATCH" && c.body?.preview_enabled !== undefined)).toHaveLength(1); // no Cloudflare call for the refused patch
  });
});

describe("removal", () => {
  it("the remove plan lists exactly what goes and what stays; removal ignores a 404 on the subscription; the audit row carries the plan (tightened from arrayContaining)", async () => {
    const id = await onboarded();
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const plan = await dash("GET", `/api/domains/${id}/remove-plan`);
    expect(plan.body).toEqual({
      blocked_by: [],
      deletes: ["MX cf-bounce.mail.example.com", "MX cf-bounce.mail.example.com", "MX cf-bounce.mail.example.com", "TXT cf-bounce.mail.example.com", "TXT cf-bounce._domainkey.mail.example.com", "TXT _dmarc.mail.example.com", "4 Email Routing record(s) for mail.example.com", "sending domain mail.example.com at Cloudflare", "suppression suppressed-probe@mail.example.com (Ownsend's test address)", "event subscription", "Email Routing catch-all (disabled)", "Email Routing on example.com (switched off, with the 2 DNS record(s) it added)"],
      keeps: [], rules: 0, receiving: "mail to this domain bounces at Cloudflare from now on",
    });
    cf.subscriptions = []; // deleted by hand already → 404 → not an error
    const r = await dash("DELETE", `/api/domains/${id}`);
    expect(r.body.errors).toEqual([]);
    expect(r.body.domain.removed_at).toMatch(ISO);
    expect(r.body.domain.receiving).toBe("off");
    expect(cf.calls.filter((c) => c.method === "DELETE").map((c) => c.path.replace(/\/[^/]+$/, "/*"))).toEqual([
      "/accounts/acct0123456789abcdef/event_subscriptions/subscriptions/*", ...Array(4).fill("/zones/zone1/dns_records/*"), ...Array(2).fill("/zones/zone1/dns_records/*"), ...Array(6).fill("/zones/zone1/dns_records/*"), "/zones/zone1/email/sending/subdomains/*", "/accounts/acct0123456789abcdef/email/sending/suppressions/*",
    ]); // subdomain routing: its four records by id, never the zone-wide routing disable
    expect((await audits("domain.remove")).map((x) => x.detail)).toEqual([{ name: "mail.example.com", deleted: plan.body.deletes, errors: [], removed: true }]);
    // The probe entry goes with the domain: off Cloudflare's list, and out of the Suppressions page.
    expect(cf.suppressions.map((x) => x.email)).toEqual([]);
    expect((await dash("GET", "/api/suppressions")).body.suppressions).toEqual([]);
    // The adopted subdomain is kept.
    cf.subdomains.set("pre", { tag: "pre", zone: "zone2", name: "other.org", drop_suppressed_recipients: false, preview_enabled: true });
    const id2 = await created("other.org");
    const plan2 = await dash("GET", `/api/domains/${id2}/remove-plan`);
    // Rows whose action is still "add" (never created) are neither deleted nor kept: they do not exist.
    expect(plan2.body).toMatchObject({ deletes: [], keeps: ["sending domain other.org at Cloudflare (existed before Ownsend)"], receiving: "receiving was off" });
    await dash("DELETE", `/api/domains/${id2}`);
    expect(cf.subdomains.has("pre")).toBe(true);
  });

  it("the probe entry is only looked for when Ownsend put one there; when it did and Cloudflare refuses, the removal waits and a second try finishes", async () => {
    // A domain that never reached the check has no entry: a token that cannot read the list does not hold its removal back.
    const id = await onboarded();
    const early = await created("early.example.com");
    cf.fail(/\/email\/sending\/suppressions/, 403, 10000, "forbidden", 1, "GET");
    const before = cf.calls.length;
    const r1 = await dash("DELETE", `/api/domains/${early}`);
    expect(r1.body.errors).toEqual([]);
    expect(r1.body.domain.removed_at).toMatch(ISO);
    expect(cf.calls.slice(before).filter((c) => /\/email\/sending\/suppressions/.test(c.path))).toEqual([]);
    // A finished domain has one: refused, the domain stays, marked; again, and it is gone with its entry.
    const r2 = await dash("DELETE", `/api/domains/${id}`);
    expect(r2.body.errors).toEqual([expect.stringMatching(/^probe suppression: /)]);
    expect(r2.body.domain.removed_at).toBeNull();
    expect(cf.suppressions.map((x) => x.email)).toEqual([probeAddress("mail.example.com")]);
    const r3 = await dash("DELETE", `/api/domains/${id}`);
    expect(r3.body.errors).toEqual([]);
    expect(r3.body.domain.removed_at).toMatch(ISO);
    expect(cf.suppressions).toEqual([]);
  });

  it("removal failure text is exact and reported in the audit row too (tightened from stringContaining)", async () => {
    const id = await onboarded();
    cf.fail(/event_subscriptions\/subscriptions\//, 500, 1, "subscription boom", 1, "DELETE");
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 403, 10000, "forbidden", 1, "DELETE");
    const r = await dash("DELETE", `/api/domains/${id}`);
    expect(r.body.errors).toEqual(["subscription: Cloudflare API 500 (1): subscription boom", "sending domain: Cloudflare API 403 (10000): forbidden"]);
    expect(r.body.removed).toBe(false);
    expect((await audits("domain.remove"))[0].detail).toEqual({ name: "mail.example.com", deleted: expect.any(Array), errors: r.body.errors, removed: false });
    expect(cf.subdomains.size).toBe(1);
    // The row stays, parked, still owning what is left; a second DELETE retries exactly that and succeeds.
    expect((await row(id))).toMatchObject({ removed_at: null, onboarding_stage: "failed", onboarding_failed_stage: "remove", onboarding_error: `Removal incomplete: ${r.body.errors.join("; ")}` });
    expect(await owned(id)).toMatchObject({ subscription: true, subdomain: true, records: [] });
    const r2 = await dash("DELETE", `/api/domains/${id}`);
    expect(r2.body).toMatchObject({ errors: [], removed: true });
    expect(r2.body.domain.removed_at).toMatch(ISO);
    expect(cf.subdomains.size).toBe(0);
    expect(cf.subscriptions).toEqual([]);
  });
});

describe("sync", () => {
  it("M52 M64: events_silent honours the one-hour grace before the send and the hour after it; the report counts opens and resolves", async () => {
    const id = await onboarded();
    // The probe does not count (it goes out before the subscription exists): make it an app send.
    await E.DB.prepare("UPDATE attempts SET created_at = ?2, cf_message_id = '<m@x>', request_ip = '203.0.113.1' WHERE domain_id = ?1").bind(id, ago(2 * H)).run();
    // An event seen after the send answers for it: not silent.
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1").bind(id, ago(1.5 * H)).run();
    let r = await sync(E);
    expect(r).toMatchObject({ domains: 1, drift: 0, alerts_opened: 0, alerts_resolved: 0, token_ok: true, errors: [] });
    expect((await alerts()).body.alerts).toEqual([]);
    // An event seen before the send (even within the hour before it) does not: silent.
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1").bind(id, ago(2.5 * H)).run();
    r = await sync(E);
    expect(r).toMatchObject({ alerts_opened: 1, alerts_resolved: 0 });
    const al = (await alerts()).body.alerts;
    expect(al).toHaveLength(1);
    expect(al[0]).toMatchObject({ kind: "events_silent", scope: id, state: "open", resolved_at: null, acknowledged_at: null });
    expect(al[0].text).toMatch(/^mail\.example\.com: no delivery events from Cloudflare since the send at /);
    expect(al[0].link).toBe(`/app/domains/${id}`);
    expect(al[0].detail).toEqual({ domain: "mail.example.com", last_send_at: (await E.DB.prepare("SELECT created_at FROM attempts WHERE domain_id = ?1").bind(id).first<any>()).created_at, events_last_seen_at: expect.stringMatching(ISO) });
    r = await sync(E);
    expect(r).toMatchObject({ alerts_opened: 0, alerts_resolved: 0 });
    // A send less than an hour ago is too recent to be silent; a send without a message id never counts.
    await E.DB.prepare("UPDATE attempts SET created_at = ?2 WHERE domain_id = ?1").bind(id, ago(0.5 * H)).run();
    r = await sync(E);
    expect(r).toMatchObject({ alerts_opened: 0, alerts_resolved: 1 });
    await E.DB.prepare("UPDATE attempts SET created_at = ?2, cf_message_id = NULL WHERE domain_id = ?1").bind(id, ago(2 * H)).run();
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = NULL WHERE id = ?1").bind(id).run();
    await sync(E);
    expect((await alerts()).body.alerts).toEqual([]);
  });

  it("M53 M54 M55: removed domains are skipped, at most 25 (oldest check first) per run, and the lease cut-off stops the loop", async () => {
    const id = await onboarded();
    await dash("DELETE", `/api/domains/${id}`);
    let r = await sync(E);
    expect(r).toEqual({ domains: 0, drift: 0, alerts_opened: 0, alerts_resolved: 0, token_ok: true, suppressions: 0, errors: [] }); // the probe entry went with the domain
    // 27 live domains with distinct last_checked_at: the 25 oldest are checked, the 2 newest wait for the next run.
    const base = Date.now() - 27 * 60_000;
    for (let i = 0; i < 27; i++) {
      const tag = `sub-${i}`;
      cf.subdomains.set(tag, { tag, zone: "zone1", name: `d${i}.example.com`, drop_suppressed_recipients: false, preview_enabled: true });
      await E.DB.prepare("INSERT INTO domains (id, zone_id, zone_name, name, cf_subdomain_id, onboarding_stage, last_checked_at, created_at, updated_at) VALUES (?1, 'zone1', 'example.com', ?2, ?3, 'created', ?4, ?4, ?4)").bind(`dom_${i}`, `d${i}.example.com`, tag, new Date(base + i * 60_000).toISOString()).run();
    }
    r = await sync(E);
    expect(r.domains).toBe(25);
    expect(r.errors).toEqual([]);
    const stamped = (await E.DB.prepare("SELECT id FROM domains WHERE removed_at IS NULL AND last_checked_at > ?1 ORDER BY id").bind(new Date(base + 27 * 60_000).toISOString()).all<any>()).results.map((x) => x.id);
    expect(stamped).toHaveLength(25);
    expect(stamped).not.toContain("dom_25");
    expect(stamped).not.toContain("dom_26");
    // A lease already past its cut-off checks nothing but still finishes the run.
    const before = cf.calls.length;
    r = await sync(E, { name: "sync", token: "t", until: "", stopAt: Date.now() - 1 });
    expect(r.domains).toBe(0);
    expect(cf.calls.slice(before).map((c) => c.path.replace(/\?.*/, ""))).toEqual(["/accounts/acct0123456789abcdef/queues", "/accounts/acct0123456789abcdef/event_subscriptions/subscriptions"]);
  });

  it("M56: a parked domain opens domain_failed with the stage and error; resuming resolves it", async () => {
    const id = await created();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 400, 1004, "DNS write refused", 1, "POST");
    const s = await stage(id);
    expect(s.body.failed).toEqual({ key: "records_added", error: "Cloudflare API 400 (1004): DNS write refused" });
    expect(s.body.records.filter((x: any) => x.action === "failed").map((x: any) => x.error)).toEqual(Array(6).fill("Cloudflare API 400 (1004): DNS write refused"));
    const r = await sync(E);
    expect(r).toMatchObject({ domains: 1, alerts_opened: 1 });
    const al = (await alerts()).body.alerts;
    expect(al.map((a: any) => [a.kind, a.scope, a.detail, a.text])).toEqual([["domain_failed", id, { domain: "mail.example.com", stage: "failed", failed_stage: "records_added", error: "Cloudflare API 400 (1004): DNS write refused", sending_reason: null }, "mail.example.com: adding it stopped at “Add DNS records”: Cloudflare API 400 (1004): DNS write refused"]]);
    // No dns/status read for a domain parked at records_added (nothing to verify yet).
    expect(cf.calls.filter((c) => c.path.endsWith("/dns/status"))).toHaveLength(0);
    expect((await stage(id)).body.domain.stage).toBe("dns_ready");
    // Resumed and mid-way (verified, not yet sendable) is not a failure: the successful stage resolves the alert at
    // once, so the next sync neither reopens nor has anything left to resolve.
    expect((await alerts()).body.alerts).toEqual([]);
    expect(await sync(E)).toMatchObject({ alerts_opened: 0, alerts_resolved: 0 });
    expect((await alerts()).body.alerts).toEqual([]);
    confirmSend();
    for (let i = 0; i < 4; i++) await stage(id);
    expect((await row(id)).onboarding_stage).toBe("done");
    expect(await sync(E)).toMatchObject({ alerts_opened: 0, alerts_resolved: 0 });
    expect((await alerts("all")).body.alerts[0]).toMatchObject({ kind: "domain_failed", state: "resolved", resolved_at: expect.stringMatching(ISO) });
  });

  it("M58 M59: the drop flag turned on in Cloudflare is mirrored (still unconfirmed); a disabled subscription of a finished domain is enabled again by the sync", async () => {
    const id = await created();
    cf.subdomains.get((await row(id)).cf_subdomain_id)!.drop_suppressed_recipients = true;
    cf.subdomains.get((await row(id)).cf_subdomain_id)!.preview_enabled = false;
    await sync(E);
    expect((await row(id))).toMatchObject({ drop_suppressed: 1, drop_suppressed_confirmed_at: null, preview_enabled: 0, onboarding_stage: "created", sending_state: "pending" });
    expect((await dash("GET", "/api/domains")).body.domains[0]).toMatchObject({ drop_suppressed: true, preview_enabled: false, sendable: false });
    const id2 = await onboarded("notify.example.com");
    const okAt = (await row(id2)).subscription_ok_at;
    cf.subscriptions[0].enabled = false;
    await new Promise((r) => setTimeout(r, 3));
    const rep = await sync(E);
    expect(cf.subscriptions[0].enabled).toBe(true);
    expect(rep.errors).toContain("notify.example.com: event subscription put back");
    expect((await row(id2)).subscription_ok_at > okAt).toBe(true);
    const okAt2 = (await row(id2)).subscription_ok_at;
    await new Promise((r) => setTimeout(r, 3));
    expect((await sync(E)).errors).toEqual([]); // healthy: refreshed, nothing to put back
    expect((await row(id2)).subscription_ok_at > okAt2).toBe(true);
    // A subscription found by source (id changed at Cloudflare) is adopted as the new id.
    cf.subscriptions[0].id = "renamed";
    await sync(E);
    expect((await row(id2)).event_subscription_id).toBe("renamed");
  });

  it("a finished domain whose subscription was deleted gets a new one at the next sync; a domain another run holds, or one not finished, is left alone", async () => {
    const id = await onboarded();
    cf.subscriptions = [];
    let r = await sync(E);
    expect(cf.subscriptions).toHaveLength(1);
    expect(cf.subscriptions[0]).toMatchObject({ enabled: true, source: { type: "email.sending", domain: "mail.example.com" } });
    let d = await row(id);
    expect(d).toMatchObject({ event_subscription_id: cf.subscriptions[0].id, onboarding_stage: "done", stage_lock_token: null, stage_lock_until: null });
    expect(JSON.parse(d.owned_json).subscription).toBe(true);
    expect(r.errors).toEqual(["mail.example.com: event subscription put back"]);
    // Another run holds the domain (a removal, say): nothing is created under it.
    cf.subscriptions = [];
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?2, stage_lock_token = 'lk_other' WHERE id = ?1").bind(id, new Date(Date.now() + 60_000).toISOString()).run();
    r = await sync(E);
    expect(cf.subscriptions).toEqual([]);
    expect(r.errors).toEqual([]);
    expect((await row(id)).stage_lock_token).toBe("lk_other");
    // Cloudflare refuses: reported, the lock is given back, the next run tries again.
    await E.DB.prepare("UPDATE domains SET stage_lock_until = NULL, stage_lock_token = NULL WHERE id = ?1").bind(id).run();
    cf.fail(/event_subscriptions\/subscriptions$/, 500, 1, "boom", 1, "POST");
    r = await sync(E);
    expect(r.errors).toEqual([expect.stringMatching(/^mail\.example\.com event subscription: /)]);
    expect((await row(id)).stage_lock_token).toBeNull();
    r = await sync(E);
    expect(cf.subscriptions).toHaveLength(1);
    // A domain still being set up has no subscription yet, and the sync does not make one ahead of its stage.
    await created("notify.example.com");
    await sync(E);
    expect(cf.subscriptions.map((x: any) => x.source.domain)).toEqual(["mail.example.com"]);
  });

  it("M60: 401 and 403 with any error code are token failures; a 500 is an ordinary error and the token stays ok", async () => {
    await onboarded();
    cf.fail(/\/queues$/, 403, 0, "forbidden");
    let r = await sync(E);
    expect(r.token_ok).toBe(false);
    expect(r.errors).toEqual(["subscriptions: Cloudflare API 403: forbidden"]);
    expect((await alerts()).body.alerts.map((a: any) => [a.kind, a.scope, a.detail, a.text, a.link])).toEqual([["token_failed", "token", { error: "Cloudflare API 403: forbidden" }, "Cloudflare refused the API token: Cloudflare API 403: forbidden", "/app/settings"]]);
    cf.fail(/\/queues$/, 401, 9999, "no");
    r = await sync(E);
    expect(r.token_ok).toBe(false);
    expect((await alerts()).body.alerts).toHaveLength(1);
    cf.fail(/\/queues$/, 500, 1, "down");
    r = await sync(E);
    expect(r.token_ok).toBe(true);
    expect(r.errors).toEqual(["subscriptions: Cloudflare API 500 (1): down"]);
    expect((await alerts()).body.alerts).toEqual([]); // the clean (non-auth) run resolved it
    // An auth failure on a per-domain call counts too.
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 403, 10000, "Authentication error", 1, "GET");
    r = await sync(E);
    expect(r.token_ok).toBe(false);
    expect(r.errors).toEqual(["mail.example.com: Cloudflare API 403 (10000): Authentication error"]);
  });

  it("the sync runner stores its report in jobs.cursor_json (tightened: the selected column was never asserted)", async () => {
    const { RUNNERS } = await import("../src/jobs/scheduled");
    await onboarded();
    await RUNNERS.sync(E, { name: "sync", token: "t", until: "", stopAt: Date.now() + 60_000 });
    const cur = JSON.parse((await E.DB.prepare("SELECT cursor_json FROM jobs WHERE name = 'sync'").first<any>()).cursor_json);
    expect(cur).toEqual({ domains: 1, drift: 0, alerts_opened: 0, alerts_resolved: 0, token_ok: true, suppressions: 1, errors: [], notices: { sent: 0, held: 0, skipped: 0, errors: [] }, at: expect.stringMatching(ISO) });
    expect((await E.DB.prepare("SELECT token_checked_at FROM settings WHERE id = 1").first<any>()).token_checked_at).toMatch(ISO);
  });
});

describe("alerts", () => {
  it("M65 M66: openAlert keeps one open row per (kind, scope) under concurrency and refreshes the detail; resolve and ack are once", async () => {
    const opened = await Promise.all(Array.from({ length: 10 }, (_, i) => openAlert(E, "domain_failed", "dom_z", { n: i })));
    expect(opened.filter(Boolean)).toHaveLength(1);
    let rows = (await E.DB.prepare("SELECT * FROM alerts").all<any>()).results;
    expect(rows).toHaveLength(1);
    const openedAt = rows[0].opened_at;
    await new Promise((r) => setTimeout(r, 3));
    expect(await openAlert(E, "domain_failed", "dom_z", { n: "later" })).toBe(false);
    rows = (await E.DB.prepare("SELECT * FROM alerts").all<any>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "domain_failed", scope: "dom_z", state: "open", opened_at: openedAt, detail_json: JSON.stringify({ n: "later" }), resolved_at: null, acknowledged_at: null });
    // Another scope or kind is another row.
    await new Promise((r) => setTimeout(r, 3));
    expect(await openAlert(E, "domain_failed", "dom_y", null)).toBe(true);
    await new Promise((r) => setTimeout(r, 3));
    expect(await openAlert(E, "events_silent", "dom_z", null)).toBe(true);
    expect((await alerts()).body.alerts).toHaveLength(3);
    // Ack: once, open only.
    expect(await acknowledgeAlert(E, rows[0].id)).toMatchObject({ id: rows[0].id, state: "open", acknowledged_at: expect.stringMatching(ISO) });
    expect(await acknowledgeAlert(E, rows[0].id)).toBeNull();
    const ackAt = (await E.DB.prepare("SELECT acknowledged_at FROM alerts WHERE id = ?1").bind(rows[0].id).first<any>()).acknowledged_at;
    expect(ackAt).toMatch(ISO);
    // Resolve: once; a second resolve changes nothing (resolved_at kept).
    expect(await resolveAlert(E, "domain_failed", "dom_z")).toBe(true);
    const resolvedAt = (await E.DB.prepare("SELECT resolved_at FROM alerts WHERE id = ?1").bind(rows[0].id).first<any>()).resolved_at;
    expect(resolvedAt).toMatch(ISO);
    await new Promise((r) => setTimeout(r, 3));
    expect(await resolveAlert(E, "domain_failed", "dom_z")).toBe(false);
    expect((await E.DB.prepare("SELECT resolved_at, acknowledged_at FROM alerts WHERE id = ?1").bind(rows[0].id).first<any>())).toEqual({ resolved_at: resolvedAt, acknowledged_at: ackAt });
    expect(await acknowledgeAlert(E, rows[0].id)).toBeNull(); // resolved rows cannot be acknowledged
    expect((await dash("POST", `/api/alerts/${rows[0].id}/ack`)).body).toEqual({ statusCode: 404, name: "not_found", message: "No open, unacknowledged alert with that id." });
    // Re-opening after a resolve is a new row; the list is newest first and ?state=all includes the resolved one.
    await new Promise((r) => setTimeout(r, 3));
    expect(await openAlert(E, "domain_failed", "dom_z", { again: true })).toBe(true);
    const all = (await alerts("all")).body.alerts;
    expect(all).toHaveLength(4);
    expect(all.map((a: any) => [a.kind, a.scope, a.state])).toEqual([["domain_failed", "dom_z", "open"], ["events_silent", "dom_z", "open"], ["domain_failed", "dom_y", "open"], ["domain_failed", "dom_z", "resolved"]]);
    expect((await alerts()).body.alerts).toHaveLength(3);
    expect(Object.keys(all[0]).sort()).toEqual(["acknowledged_at", "detail", "id", "kind", "link", "link_label", "opened_at", "resolved_at", "scope", "state", "text"]);
  });
});
