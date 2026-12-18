import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, OWNER } from "./dash";
import { E, connect, resetFake, onCf } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { runProbe, runStage, probeAddress, compare, requeueStaleProbe, type DnsRecord } from "../src/domains";
import { sync } from "../src/jobs/sync";
import { onJob } from "../src/jobs/queue";

/** the fixes, pinned. Each test names the finding it closes. */
let cf: FakeCloudflare;
const row = (id: string) => E.DB.prepare("SELECT * FROM domains WHERE id = ?1").bind(id).first<any>();
const owned = async (id: string) => JSON.parse((await row(id)).owned_json);
const stage = (id: string) => dash("POST", `/api/domains/${id}/stage`);
const alerts = async (state = "open") => (await dash("GET", `/api/alerts?state=${state}`)).body.alerts as any[];
const confirmSend = () => { cf.send = (body) => ({ result: { message_id: "<probe@example.com>", delivered: [], queued: [body.to[0].address], permanent_bounces: [], suppressed_recipients: [body.to[1].address] } }); };
const queueMsg = (body: unknown) => ({ body, ack: () => {}, retry: () => {}, attempts: 1 }) as any;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const actor = { sub: OWNER.sub, ip: "203.0.113.9" };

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

describe("concurrency (failure-modes #1, Codex #4)", () => {
  it("two stage runs in flight create one subscription: the second sees the lock and changes nothing", async () => {
    const id = await created();
    confirmSend();
    for (let i = 0; i < 3; i++) await stage(id);
    expect((await row(id)).onboarding_stage).toBe("drop_confirmed");
    const [a, b] = await Promise.all([stage(id), stage(id)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect([a, b].find((x) => x.status === 409)!.body.name).toBe("stage_running");
    expect(cf.subscriptions).toHaveLength(1);
    expect((await row(id))).toMatchObject({ onboarding_stage: "subscribed", stage_lock_until: null });
  });

  it("two probes at once (duplicate queue delivery, or a click racing the queue) send once: the try is claimed before the send", async () => {
    const id = await created();
    await stage(id); await stage(id);
    confirmSend();
    const results = await Promise.all([runProbe(E, id, { fromQueue: true, tryNo: 1 }), runProbe(E, id, { fromQueue: true, tryNo: 1 })]);
    expect(results.sort()).toEqual(["confirmed", "skipped"]);
    expect(cf.calls.filter((c) => c.path.endsWith("/email/sending/send"))).toHaveLength(1);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(1);
    expect(JSON.parse((await row(id)).probe_json)).toMatchObject({ tries: 1, last: "confirmed" });
  });

  it("a queued probe arriving while the button holds the lock waits a turn instead of sending alongside it", async () => {
    const id = await created();
    await stage(id); await stage(id);
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?2 WHERE id = ?1").bind(id, new Date(Date.now() + 30_000).toISOString()).run();
    const sends = () => cf.calls.filter((c) => c.path.endsWith("/email/sending/send")).length;
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 1 })).toBe("skipped");
    expect(sends()).toBe(0);
    await E.DB.prepare("UPDATE domains SET stage_lock_until = NULL WHERE id = ?1").bind(id).run();
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 1 })).toBe("retry");
    expect(sends()).toBe(1);
  });
});

describe("probe chain (Codex #7, correctness #5, failure-modes #10)", () => {
  it("a button probe consumes try 1; the queued try 1 is skipped but queues try 2, so the 30 s chain goes on", async () => {
    const id = await created();
    await stage(id); await stage(id);
    expect((await stage(id)).body.domain.probe).toMatchObject({ tries: 1, next_try: 1 });
    // The queued try 1 arrives: nothing sent, try 2 queued (recorded as next_try).
    const sends = () => cf.calls.filter((c) => c.path.endsWith("/email/sending/send")).length;
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 1 })).toBe("skipped");
    expect(sends()).toBe(1);
    expect(JSON.parse((await row(id)).probe_json)).toMatchObject({ tries: 1, next_try: 2 });
    // A second replay of try 1 queues nothing more (next_try already past).
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 1 })).toBe("skipped");
    expect(JSON.parse((await row(id)).probe_json).next_try).toBe(2);
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 2 })).toBe("retry");
    expect(JSON.parse((await row(id)).probe_json)).toMatchObject({ tries: 2, next_try: 3 });
  });

  it("sync re-queues a probe for a domain at drop_set with no probe activity for two minutes (lost enqueue), once", async () => {
    const id = await created();
    await stage(id); await stage(id);
    expect(await requeueStaleProbe(E, await row(id))).toBe(false); // fresh
    await E.DB.prepare("UPDATE domains SET updated_at = ?2 WHERE id = ?1").bind(id, ago(3 * 60_000)).run();
    const r = await sync(E);
    expect(r.errors).toContain("mail.example.com: probe re-queued");
    expect(JSON.parse((await row(id)).probe_json)).toMatchObject({ tries: 0, next_try: 1 });
    await E.DB.prepare("UPDATE domains SET updated_at = ?2 WHERE id = ?1").bind(id, ago(3 * 60_000)).run();
    expect(await requeueStaleProbe(E, { ...(await row(id)), probe_json: JSON.stringify({ tries: 9, next_try: 10 }) })).toBe(false); // CAS on probe_json: stale view, no requeue
    await E.DB.prepare("UPDATE domains SET probe_json = ?2 WHERE id = ?1").bind(id, JSON.stringify({ tries: 10, next_try: 10 })).run();
    expect(await requeueStaleProbe(E, await row(id))).toBe(false); // max tries
  });

  it("a storage error after the send propagates as such: the try stays claimed, nothing is re-sent, the queue message retries", async () => {
    const id = await created();
    await stage(id); await stage(id);
    confirmSend();
    const real = E.DB.prepare.bind(E.DB);
    let failed = 0;
    (E.DB as any).prepare = (sql: string) => { if (sql.startsWith("INSERT INTO attempts") && failed++ === 0) throw new Error("D1_ERROR: storage"); return real(sql); };
    try { await expect(runProbe(E, id, { fromQueue: true, tryNo: 1 })).rejects.toThrow("D1_ERROR"); } finally { (E.DB as any).prepare = real; }
    expect(cf.calls.filter((c) => c.path.endsWith("/email/sending/send"))).toHaveLength(1);
    expect(JSON.parse((await row(id)).probe_json)).toEqual({ tries: 1, last: "sending", next_try: 1 });
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts").first<any>()).n).toBe(0);
    // While the claim is fresh it counts as in flight: nothing touches it, the queue looks again later.
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 1 })).toBe("skipped");
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 2 })).toBe("skipped");
    expect(JSON.parse((await row(id)).probe_json)).toEqual({ tries: 1, last: "sending", next_try: 1 });
    // Two minutes on it is a crashed run: try 2 takes over.
    await E.DB.prepare("UPDATE domains SET updated_at = ?2 WHERE id = ?1").bind(id, ago(3 * 60_000)).run();
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 1 })).toBe("skipped");
    expect(await runProbe(E, id, { fromQueue: true, tryNo: 2 })).toBe("confirmed");
    expect(cf.calls.filter((c) => c.path.endsWith("/email/sending/send"))).toHaveLength(2);
  });

  it("the queue acks a probe for a domain that is gone or has no owner address instead of retrying it to the DLQ", async () => {
    const m = queueMsg({ kind: "domain.probe", domain_id: "dom_nope", try: 1 });
    let acked = false; m.ack = () => { acked = true; }; m.retry = () => { throw new Error("must not retry"); };
    await onJob(m, E);
    expect(acked).toBe(true);
  });
});

describe("stage resume (correctness #1, Codex #8)", () => {
  it("a transient error while verifying parks at dns_ready; the resume completes the stage (and a not-ready resume goes back to records_added)", async () => {
    const id = await created();
    cf.dnsStatus.set([...cf.subdomains.keys()][0], ["dkim.missing"]);
    await stage(id); // records_added, not ready
    cf.fail(/\/dns\/status$/, 500, 10000, "boom", 1, "GET");
    let r = await stage(id);
    expect(r.body.failed).toEqual({ key: "dns_ready", error: "Cloudflare API 500 (10000): boom" });
    // Still not ready: back to records_added, no failure.
    r = await stage(id);
    expect(r.body.domain.stage).toBe("records_added");
    expect(r.body.failed).toBeNull();
    cf.fail(/\/dns\/status$/, 500, 10000, "boom", 1, "GET");
    r = await stage(id);
    expect(r.body.failed!.key).toBe("dns_ready");
    cf.dnsStatus.set([...cf.subdomains.keys()][0], "ready");
    r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "dns_ready", sending: "verified", failed_error: null });
    expect(r.body.failed).toBeNull();
  });

  it("dns/status without an errors list is not a crash", async () => {
    const id = await created();
    const real = cf.handle;
    cf.handle = async (input, init) => { const res = await real(input, init); if (String(input).endsWith("/dns/status") || (String(input).endsWith("/dns") && init?.method === "POST")) { const j: any = await res.json(); delete j.result.errors; j.result.status = "unconfigured"; return Response.json(j); } return res; };
    onCf(cf.handle);
    const r = await stage(id);
    expect(r.body.failed).toBeNull();
    expect(r.body.domain).toMatchObject({ stage: "records_added", pending_reason: "DNS unconfigured" });
  });

  it("creation failing at Cloudflare leaves a visible row parked at created; resume creates it (500) or refuses with Cloudflare's text (4xx)", async () => {
    cf.fail(/\/email\/sending\/subdomains$/, 500, 10000, "down", 1, "POST");
    const r = await dash("POST", "/api/domains", { name: "mail.example.com" });
    expect(r.status).toBe(201);
    expect(r.body.failed).toEqual({ key: "created", error: "Cloudflare API 500 (10000): down" });
    expect(r.body.domain).toMatchObject({ stage: "failed", name: "mail.example.com" });
    const id = r.body.domain.id;
    expect((await row(id)).cf_subdomain_id).toBeNull();
    const again = await stage(id);
    expect(again.body.failed).toBeNull();
    expect(again.body.domain.stage).toBe("created");
    expect(again.body.records).toHaveLength(6);
    expect(await owned(id)).toMatchObject({ subdomain: true });
    // 4xx without an existing subdomain to adopt: the row is parked with Cloudflare's reason, not a 502.
    cf.fail(/\/email\/sending\/subdomains$/, 400, 1003, "invalid name for plan", 1, "POST");
    const bad = await dash("POST", "/api/domains", { name: "x.other.org" });
    expect(bad.status).toBe(201);
    expect(bad.body.failed).toEqual({ key: "created", error: "Cloudflare API 400 (1003): invalid name for plan" });
  });
});

describe("ownership by evidence (failure-modes #3, security #6, Codex #5/#6)", () => {
  it("records Cloudflare added are owned even when the run died right after the fix call: the next run reads the intent (fix_before)", async () => {
    const id = await created();
    // The re-read after the fix call fails: the stage parks, but the fix happened.
    const real = cf.handle;
    let fixed = false;
    cf.handle = async (input, init) => {
      const u = String(input);
      if (fixed && u.includes("/dns_records?name=")) return Response.json({ success: false, errors: [{ code: 10000, message: "boom" }], messages: [], result: null }, { status: 500 });
      const res = await real(input, init);
      if (u.includes("/email/sending/subdomains/") && u.endsWith("/dns") && init?.method === "POST") fixed = true;
      return res;
    };
    onCf(cf.handle);
    let r = await stage(id);
    cf.handle = real; onCf(real);
    expect(r.body.failed!.key).toBe("records_added");
    expect(cf.records).toHaveLength(6);
    const o = await owned(id);
    expect(o.records).toEqual([]);
    expect(o.fix_before).toEqual([]); // intent: nothing was there before our fix call
    r = await stage(id);
    expect(r.body.failed).toBeNull();
    expect((await owned(id)).records.sort()).toEqual(cf.records.map((x) => x.id).sort());
    expect((await owned(id)).fix_before).toBeNull();
    expect(r.body.records.every((x: any) => x.action === "added")).toBe(true);
  });

  it("a record another actor added between the reads is claimed only if it is one of the required records", async () => {
    const id = await created();
    const real = cf.handle;
    let injected = false;
    cf.handle = async (input, init) => {
      const res = await real(input, init);
      // Right after our fix call, someone adds an unrelated TXT and an exact copy-equivalent is already ours; the unrelated one must not be claimed.
      if (!injected && String(input).includes("/email/sending/subdomains/") && String(input).endsWith("/dns") && (init?.method ?? "GET") === "POST") { injected = true; cf.records.push({ id: "foreign-txt", type: "TXT", name: "cf-bounce.mail.example.com", content: "google-site-verification=abc" }); }
      return res;
    };
    onCf(cf.handle);
    await stage(id);
    expect((await owned(id)).records).not.toContain("foreign-txt");
    expect((await owned(id)).records).toHaveLength(6);
  });

  it("an adopted subscription is never owned, even when named ownsend-*; an owned one is only the one Ownsend created", async () => {
    const id = await created();
    confirmSend();
    for (let i = 0; i < 3; i++) await stage(id);
    cf.subscriptions.push({ id: "old", name: "ownsend-mail.example.com", enabled: false, events: ["message.delivered"], source: { type: "email.sending", zone_id: "zone1", domain: "mail.example.com" }, destination: { type: "queues.queue", queue_id: "q-events" } });
    await stage(id);
    expect((await owned(id)).subscription).toBe(false);
    // Disabled → repaired: enabled, events = union of the owner's and ours.
    expect(cf.subscriptions[0]).toMatchObject({ enabled: true });
    expect(cf.subscriptions[0].events).toHaveLength(6);
    await stage(id);
    await dash("DELETE", `/api/domains/${id}`);
    expect(cf.subscriptions).toHaveLength(1); // not ours to delete
  });

  it("a DKIM key that differs only in case is a different record; chunked and quoted TXT content compares equal", () => {
    const required: DnsRecord[] = cf.requiredFor("mail.example.com");
    const own = { records: [] as string[] };
    const dkim = required[4];
    const upper = { id: "k", type: "TXT", name: dkim.name, content: dkim.content.toUpperCase() };
    expect(compare(required, [upper], own, "reject").find((x) => x.name.includes("_domainkey"))).toMatchObject({ action: "differs" });
    const chunked = { id: "c", type: "TXT", name: dkim.name, content: `"${dkim.content.slice(0, 10)}" "${dkim.content.slice(10)}"` };
    expect(compare(required, [chunked], own, "reject").find((x) => x.name.includes("_domainkey"))).toMatchObject({ action: "identical", existing: dkim.content });
    // An unrelated TXT under the SPF name does not make the SPF row "differs".
    const other = { id: "o", type: "TXT", name: "cf-bounce.mail.example.com", content: "google-site-verification=abc" };
    expect(compare(required, [other], own, "reject").find((x) => x.type === "TXT" && x.name === "cf-bounce.mail.example.com")).toMatchObject({ action: "add", existing: null });
  });
});

describe("receiving ownership (Codex #1/#2/#3, security #1/#2/#5, failure-modes #4)", () => {
  it("a failure after routing was enabled keeps the ownership of routing; the retry does not re-enable and disable undoes it", async () => {
    const id = await onboarded("example.com");
    cf.fail(/\/email\/routing\/rules\/catch_all$/, 500, 1, "boom", 1, "PUT");
    const r = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(r.status).toBe(502);
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: true, catch_all_by_us: false });
    const ok = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(ok.status).toBe(200);
    expect(cf.calls.filter((c) => c.path.endsWith("/email/routing/enable"))).toHaveLength(1);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
  });

  it("the owner's disabled catch-all is saved before Ownsend replaces it and restored on disable", async () => {
    const id = await onboarded("example.com");
    const prev = { enabled: false, actions: [{ type: "forward", value: ["someone@example.org"] }], matchers: [{ type: "all" }], name: "Old catch-all" };
    cf.catchAll.set("zone1", prev);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect((await owned(id)).catch_all_prev).toEqual(prev);
    expect(cf.catchAll.get("zone1")!.actions).toEqual([{ type: "worker", value: ["ownsend"] }]);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.catchAll.get("zone1")).toEqual(prev);
    expect((await owned(id))).toMatchObject({ catch_all_by_us: false, catch_all_prev: null });
  });

  it("a catch-all Ownsend set but the owner repointed since is refused, not overwritten; a read failure on the catch-all is an error, not 'none'", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    cf.catchAll.set("zone1", { enabled: true, actions: [{ type: "forward", value: ["ops@example.org"] }], matchers: [{ type: "all" }] });
    const r = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "drop" });
    expect(r.status).toBe(409); expect(r.body.name).toBe("catch_all_in_use"); expect(r.body.message).toContain("any more");
    expect(cf.catchAll.get("zone1")!.actions[0].type).toBe("forward");
    cf.fail(/\/email\/routing\/rules\/catch_all$/, 500, 1, "boom", 1, "GET");
    const plan = await dash("GET", `/api/domains/${id}/receiving`);
    expect(plan.status).toBe(502);
  });

  it("subdomain routing already in place (Cloudflare MX under the name) is used, not owned, and not torn down", async () => {
    const id = await onboarded("mail.example.com");
    cf.records.push({ id: "pre-mx", type: "MX", name: "mail.example.com", content: "route1.mx.cloudflare.net", priority: 24 });
    const r = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(r.status).toBe(200);
    expect(cf.calls.some((c) => c.method === "POST" && c.path === "/zones/zone1/email/routing/dns")).toBe(false);
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: false, routing_records: [], catch_all_by_us: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.find((x) => x.id === "pre-mx")).toBeTruthy();
  });

  it("a wildcard MX on the zone pointing elsewhere refuses receiving for a subdomain", async () => {
    const id = await onboarded("mail.example.com");
    cf.records.push({ id: "wild", type: "MX", name: "*.example.com", content: "mx.fastmail.com", priority: 10 });
    const plan = await dash("GET", `/api/domains/${id}/receiving`);
    expect(plan.body).toMatchObject({ foreign_mx: true, can_enable: false });
    expect(plan.body.refusal).toContain("*.example.com");
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: true })).body.name).toBe("mx_in_use");
  });

  it("two domains in one zone share the catch-all and routing: disabling the first hands them to the second instead of tearing them down", async () => {
    const a = await onboarded("example.com");
    const b = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: true });
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: true });
    expect(await owned(a)).toMatchObject({ routing_enabled_by_us: true, catch_all_by_us: true });
    expect(await owned(b)).toMatchObject({ catch_all_by_us: false });
    const plan = await dash("GET", `/api/domains/${a}/remove-plan`);
    expect(plan.body.keeps).toEqual(expect.arrayContaining(["Email Routing catch-all (kept for mail.example.com)", "Email Routing on the zone (kept for mail.example.com)"]));
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: false });
    expect(cf.catchAll.get("zone1")!.enabled).toBe(true);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(await owned(a)).toMatchObject({ routing_enabled_by_us: false, catch_all_by_us: false });
    expect(await owned(b)).toMatchObject({ routing_enabled_by_us: true, catch_all_by_us: true });
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: false });
    expect(cf.catchAll.get("zone1")!.enabled).toBe(false);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
  });
});

describe("removal and re-add (failure-modes #2, Codex #17)", () => {
  it("re-adding a name whose removal left resources behind keeps owning them, and the next removal deletes them", async () => {
    const id = await onboarded();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 500, 1, "boom", 1, "DELETE");
    const r = await dash("DELETE", `/api/domains/${id}`);
    expect(r.body.removed).toBe(false);
    expect(await owned(id)).toMatchObject({ subdomain: true, records: [] });
    // The owner gives up on removing and adds the name back: the row is reused, the subdomain is still Ownsend's.
    await E.DB.prepare("UPDATE domains SET removed_at = ?2 WHERE id = ?1").bind(id, new Date().toISOString()).run(); // (as if the second DELETE had succeeded locally only)
    const again = await dash("POST", "/api/domains", { name: "mail.example.com" });
    expect(again.status).toBe(201);
    expect(again.body.domain.id).toBe(id);
    expect(await owned(id)).toMatchObject({ subdomain: true });
    expect((await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'domain.adopt'").first<any>()).n).toBe(0);
    expect((await dash("GET", `/api/domains/${id}/remove-plan`)).body.deletes).toContain("sending domain mail.example.com at Cloudflare");
  });

  it("removal resolves the domain's open alerts", async () => {
    const id = await created();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 400, 1004, "refused", 1, "POST");
    await stage(id);
    await sync(E);
    expect((await alerts()).map((a) => a.kind)).toEqual(["domain_failed"]);
    await dash("DELETE", `/api/domains/${id}`);
    expect(await alerts()).toEqual([]);
  });
});

describe("sync (failure-modes #5/#6/#7, correctness #3/#4, Codex #13/#15)", () => {
  it("no domain_failed during normal onboarding; drop drift at drop_set rewinds to dns_ready and opens it; the DNS re-check keeps the drift reason", async () => {
    const id = await created();
    await stage(id); // dns_ready (DNS complete)
    expect(await sync(E)).toMatchObject({ alerts_opened: 0 });
    await stage(id); // drop_set
    expect(await sync(E)).toMatchObject({ alerts_opened: 0 });
    expect(await alerts()).toEqual([]);
    // The owner turns the flag off in Cloudflare while the probe is pending.
    cf.subdomains.get((await row(id)).cf_subdomain_id)!.drop_suppressed_recipients = false;
    const r = await sync(E);
    expect(r.drift).toBe(1);
    expect((await row(id))).toMatchObject({ onboarding_stage: "dns_ready", drop_suppressed: 0, probe_json: null, sending_state: "verified" });
    expect((await row(id)).sending_reason).toMatch(/turned off in Cloudflare/);
    expect((await dash("GET", "/api/domains")).body.domains[0].pending_reason).toMatch(/turned off in Cloudflare/);
    expect((await alerts()).map((a) => [a.kind, a.text])).toEqual([["domain_failed", expect.stringMatching(/cannot send any more: Cloudflare stopped dropping mail to suppressed addresses/)]]);
    // Another sync (DNS still ready) does not wipe the reason.
    await sync(E);
    expect((await row(id)).sending_reason).toMatch(/turned off in Cloudflare/);
    // Resume: set the flag again, probe, subscribe, done → resolved.
    confirmSend();
    for (let i = 0; i < 4; i++) await stage(id);
    expect((await row(id)).onboarding_stage).toBe("done");
    expect((await row(id)).sending_reason).toBeNull();
    await sync(E);
    expect(await alerts()).toEqual([]);
  });

  it("a sending domain deleted at Cloudflare parks the row, drops the system grant and opens domain_failed; last_checked_at is stamped even when the check fails", async () => {
    const id = await onboarded();
    const id2 = await onboarded("notify.example.com");
    cf.subdomains.delete((await row(id)).cf_subdomain_id);
    await E.DB.prepare("UPDATE domains SET last_checked_at = ?2 WHERE id = ?1").bind(id, ago(60 * 60_000)).run();
    const r = await sync(E);
    expect(r.errors.some((e) => e.startsWith("mail.example.com: Cloudflare API 404"))).toBe(true);
    expect((await row(id))).toMatchObject({ sending_state: "failed", onboarding_stage: "failed", onboarding_failed_stage: "created" });
    expect((await row(id)).last_checked_at > ago(5_000)).toBe(true);
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id).first()).toBeNull();
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id2).first()).toBeTruthy();
    expect((await alerts()).map((a) => [a.kind, a.scope])).toEqual([["domain_failed", id]]);
    // A transient failure also stamps the check time, so the row does not monopolise the 25-row window.
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 500, 1, "boom", 1, "GET");
    await E.DB.prepare("UPDATE domains SET last_checked_at = ?2 WHERE id = ?1").bind(id2, ago(60 * 60_000)).run();
    await sync(E);
    expect((await row(id2)).last_checked_at > ago(5_000)).toBe(true);
  });

  it("events_silent sees past a recent send to the older unanswered one; token recovery needs a run that actually got answers", async () => {
    const id = await onboarded();
    await E.DB.prepare("UPDATE attempts SET created_at = ?2, cf_message_id = '<m1@x>', request_ip = '203.0.113.1' WHERE domain_id = ?1").bind(id, ago(2 * 60 * 60_000)).run();
    await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, charged, state, cf_message_id, request_ip, created_at, updated_at) VALUES ('em_recent', 'app_system', ?1, 'a@mail.example.com', 's', 1, 1, 'sent', '<m2@x>', '203.0.113.1', ?2, ?2)").bind(id, ago(5 * 60_000)).run();
    const r = await sync(E);
    expect(r.alerts_opened).toBe(1);
    expect((await alerts()).map((a) => a.kind)).toEqual(["events_silent"]);
    // Token: the subscriptions list fails with 403 and every domain read fails too → token_failed, no token_checked_at.
    await E.DB.prepare("UPDATE settings SET token_checked_at = NULL WHERE id = 1").run();
    cf.fail(/\/queues$/, 403, 0, "forbidden");
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 403, 0, "forbidden", 1, "GET");
    cf.fail(/\/email\/sending\/suppressions$/, 403, 0, "forbidden", 1, "GET");
    expect((await sync(E)).token_ok).toBe(false);
    expect((await E.DB.prepare("SELECT token_checked_at FROM settings").first<any>()).token_checked_at).toBeNull();
    // A run where nothing answered (transport-style 500s everywhere) is not a recovery either.
    cf.fail(/\/queues$/, 500, 1, "down");
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 500, 1, "down", 1, "GET");
    cf.fail(/\/email\/sending\/suppressions$/, 500, 1, "down", 1, "GET"); // the suppression sync is a Cloudflare read too
    expect((await sync(E)).token_ok).toBe(true);
    expect((await E.DB.prepare("SELECT token_checked_at FROM settings").first<any>()).token_checked_at).toBeNull();
    expect((await alerts()).map((a) => a.kind).sort()).toEqual(["events_silent", "token_failed"]);
    // A clean run recovers.
    await sync(E);
    expect((await E.DB.prepare("SELECT token_checked_at FROM settings").first<any>()).token_checked_at).toMatch(ISO);
    expect((await alerts()).map((a) => a.kind)).toEqual(["events_silent"]);
  });

  it("a corrupt dns_json on one domain does not stop the run for the others", async () => {
    const a = await onboarded("example.com");
    await onboarded("mail.example.com");
    await E.DB.prepare("UPDATE domains SET dns_json = 'not json' WHERE id = ?1").bind(a).run();
    const r = await sync(E);
    expect(r.domains).toBe(2);
  });
});

describe("alerts contract and audit (Codex #18, security #3)", () => {
  it("the list carries text/link/link_label and generated_at; ack returns the alert and writes an audit row; system-driven stages are audited as system", async () => {
    const id = await created();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 400, 1004, "refused", 1, "POST");
    await stage(id);
    await sync(E);
    const res = await dash("GET", "/api/alerts");
    expect(res.body.generated_at).toMatch(ISO);
    expect(res.body.alerts[0]).toMatchObject({ kind: "domain_failed", text: "mail.example.com: adding it stopped at “Add DNS records”: Cloudflare API 400 (1004): refused", link: `/app/domains/${id}`, link_label: "mail.example.com" });
    const ack = await dash("POST", `/api/alerts/${res.body.alerts[0].id}/ack`);
    expect(ack.status).toBe(200);
    expect(ack.body.alert).toMatchObject({ id: res.body.alerts[0].id, acknowledged_at: expect.stringMatching(ISO) });
    expect(await E.DB.prepare("SELECT actor, target FROM audit WHERE action = 'alert.ack'").first()).toEqual({ actor: OWNER.sub, target: res.body.alerts[0].id });
    // Queue-driven stages: actor "system".
    const id2 = await created("notify.example.com");
    await stage(id2); await stage(id2);
    confirmSend();
    await onJob(queueMsg({ kind: "domain.probe", domain_id: id2, try: 1 }), E);
    expect((await row(id2)).onboarding_stage).toBe("done");
    expect((await E.DB.prepare("SELECT actor, detail_json FROM audit WHERE action = 'domain.stage' AND target = ?1 AND actor = 'system' ORDER BY rowid").bind(id2).all<any>()).results.map((x) => JSON.parse(x.detail_json).stage)).toEqual(["subscribed", "done"]);
  });

  it("runStage with no actor still works for the queue path and parks with an audit row on failure", async () => {
    const id = await created();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 500, 1, "boom", 1, "POST");
    const o = await runStage(E, id, null);
    expect(o.failed).toEqual({ key: "records_added", error: "Cloudflare API 500 (1): boom" });
    expect((await E.DB.prepare("SELECT actor FROM audit WHERE action = 'domain.stage' ORDER BY rowid DESC LIMIT 1").first<any>()).actor).toBe("system");
    void actor;
  });
});

describe("verification round (removal fence, lock lease, catch-all re-read, sibling hand-over, sync)", () => {
  it("a removal cannot run while a stage is in flight, and a stage cannot finish on a removed row", async () => {
    const id = await created();
    confirmSend();
    for (let i = 0; i < 3; i++) await stage(id);
    // Slow subscription stage: the /queues read hangs until we let it go.
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const real = cf.handle;
    cf.handle = async (input, init) => { if (String(input).includes("/queues")) await gate; return real(input, init); };
    onCf(cf.handle);
    const inflight = stage(id);
    await new Promise((r) => setTimeout(r, 20));
    const del = await dash("DELETE", `/api/domains/${id}`);
    expect(del.status).toBe(409); expect(del.body.name).toBe("stage_running");
    release();
    expect((await inflight).body.domain.stage).toBe("subscribed");
    cf.handle = real; onCf(real);
    // Removed between a run's read and its write: the write is fenced, nothing leaks.
    await stage(id); // done
    const r2 = await dash("DELETE", `/api/domains/${id}`);
    expect(r2.body.removed).toBe(true);
    expect(cf.subscriptions).toEqual([]);
    expect((await stage(id)).status).toBe(409);
  });

  it("the lock is a lease with a token: a run cannot release a lease another run took after its own expired", async () => {
    const id = await created();
    // Simulate a stuck run whose lease expired, then a new run holding a fresh lease.
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?2, stage_lock_token = 'lk_old' WHERE id = ?1").bind(id, ago(1)).run();
    confirmSend();
    const r = await stage(id); // takes a fresh lease, runs, releases its own
    expect(r.body.domain.stage).toBe("dns_ready");
    expect((await row(id))).toMatchObject({ stage_lock_until: null, stage_lock_token: null });
    // A write guarded on a foreign token changes nothing.
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?2, stage_lock_token = 'lk_b' WHERE id = ?1").bind(id, new Date(Date.now() + 30_000).toISOString()).run();
    const res = await E.DB.prepare("UPDATE domains SET stage_lock_until = NULL, stage_lock_token = NULL WHERE id = ?1 AND stage_lock_token = 'lk_a'").bind(id).run();
    expect(res.meta.changes).toBe(0);
    expect((await stage(id)).status).toBe(409); // B's lease still holds
  });

  it("receiving changes take the same lock: enable/disable while a stage runs is 409, and vice versa", async () => {
    const id = await onboarded("example.com");
    await E.DB.prepare("UPDATE domains SET stage_lock_until = ?2, stage_lock_token = 'lk_x' WHERE id = ?1").bind(id, new Date(Date.now() + 30_000).toISOString()).run();
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: true })).body.name).toBe("stage_running");
    await E.DB.prepare("UPDATE domains SET stage_lock_until = NULL, stage_lock_token = NULL WHERE id = ?1").bind(id).run();
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: true })).status).toBe(200);
    expect((await row(id))).toMatchObject({ stage_lock_until: null, stage_lock_token: null });
  });

  it("a catch-all Ownsend set but the owner pointed elsewhere and disabled is refused, and teardown leaves it alone", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const theirs = { enabled: false, actions: [{ type: "forward", value: ["ops@example.org"] }], matchers: [{ type: "all" }], name: "Theirs" };
    cf.catchAll.set("zone1", theirs);
    const again = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "drop" });
    expect(again.status).toBe(409); expect(again.body.name).toBe("catch_all_in_use");
    expect(cf.catchAll.get("zone1")).toEqual(theirs);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.catchAll.get("zone1")).toEqual(theirs); // not "restored" over their rule
    expect(await owned(id)).toMatchObject({ catch_all_by_us: false, catch_all_prev: null });
    expect(cf.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/rules/catch_all"))).toHaveLength(1); // only the original enable
  });

  it("two siblings disabling at once: one wins, the other is told the zone is busy; nothing is orphaned", async () => {
    const a = await onboarded("example.com");
    const b = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: true });
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: true });
    const [ra, rb] = await Promise.all([dash("POST", `/api/domains/${a}/receiving`, { enabled: false }), dash("POST", `/api/domains/${b}/receiving`, { enabled: false })]);
    const codes = [ra.status, rb.status].sort();
    expect(codes[0]).toBe(200);
    const oa = await owned(a), ob = await owned(b);
    const stillOn = cf.catchAll.get("zone1")!.enabled;
    if (codes[1] === 200) { expect(stillOn).toBe(false); expect(oa.catch_all_by_us || ob.catch_all_by_us).toBe(false); }
    else { expect(stillOn).toBe(true); expect(oa.catch_all_by_us || ob.catch_all_by_us).toBe(true); } // the loser still owns what it kept
    expect((await row(a))).toMatchObject({ stage_lock_token: null }); expect((await row(b))).toMatchObject({ stage_lock_token: null });
  });

  it("sync writes the drop drift before the DNS check, so a failing dns/status read does not leave the domain sendable", async () => {
    const id = await onboarded();
    cf.subdomains.get((await row(id)).cf_subdomain_id)!.drop_suppressed_recipients = false;
    cf.fail(/\/dns\/status$/, 500, 1, "boom", 1, "GET");
    const r = await sync(E);
    expect(r.errors.some((e) => e.includes("boom"))).toBe(true);
    expect((await row(id))).toMatchObject({ drop_suppressed: 0, drop_suppressed_confirmed_at: null, onboarding_stage: "dns_ready" });
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id).first()).toBeNull();
  });

  it("sync leaves a half-removed row alone (no rewind to failed/created when the sending domain is gone) and alerts on a row that never reached Cloudflare", async () => {
    const id = await onboarded();
    cf.fail(/event_subscriptions\/subscriptions\//, 500, 1, "boom", 1, "DELETE");
    expect((await dash("DELETE", `/api/domains/${id}`)).body.removed).toBe(false);
    expect((await row(id))).toMatchObject({ onboarding_failed_stage: "remove", sending_state: "failed" });
    await sync(E);
    expect((await row(id))).toMatchObject({ onboarding_stage: "failed", onboarding_failed_stage: "remove" });
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id).first()).toBeNull();
    expect((await alerts()).map((x) => x.kind)).toEqual(["domain_failed"]);
    expect((await dash("DELETE", `/api/domains/${id}`)).body.removed).toBe(true);
    // A row parked at created (Cloudflare refused the creation) has no subdomain id yet and still gets its alert.
    cf.fail(/\/email\/sending\/subdomains$/, 400, 1003, "nope", 1, "POST");
    const bad = await dash("POST", "/api/domains", { name: "x.other.org" });
    expect(bad.body.failed.key).toBe("created");
    await sync(E);
    expect((await alerts()).map((x) => [x.kind, x.scope])).toEqual([["domain_failed", bad.body.domain.id]]);
  });

  it("the subscription list is followed through its pages, and the probe suppression is looked up with scope_type=account", async () => {
    const id = await created();
    confirmSend();
    for (let i = 0; i < 3; i++) await stage(id);
    for (let i = 0; i < 55; i++) cf.subscriptions.push({ id: `other${i}`, name: `other-${i}`, enabled: true, events: ["message.delivered"], source: { type: "email.sending", zone_id: "zone9", domain: `d${i}.example.net` }, destination: { type: "queues.queue", queue_id: "q-events" } });
    cf.subscriptions.push({ id: "mine", name: "ownsend-mail.example.com", enabled: true, events: ["message.delivered"], source: { type: "email.sending", zone_id: "zone1", domain: "mail.example.com" }, destination: { type: "queues.queue", queue_id: "q-events" } });
    await stage(id); // subscribed: must find "mine" on page 2 and reuse it
    expect(cf.subscriptions.filter((s) => s.source.domain === "mail.example.com")).toHaveLength(1);
    expect((await row(id)).event_subscription_id).toBe("mine");
    expect(cf.calls.filter((c) => c.method === "GET" && c.path.includes("/event_subscriptions/subscriptions?") && c.path.includes("page=2"))).toHaveLength(1);
    expect(cf.calls.some((c) => c.method === "GET" && c.path.includes("/email/sending/suppressions?") && c.path.includes("scope_type=account"))).toBe(true);
  });

  it("acknowledging writes the audit row atomically with the ack, and a re-created domain starts pending again", async () => {
    const id = await created();
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 400, 1004, "refused", 1, "POST");
    await stage(id); await sync(E);
    const al = (await alerts())[0];
    await Promise.all([dash("POST", `/api/alerts/${al.id}/ack`), dash("POST", `/api/alerts/${al.id}/ack`)]);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'alert.ack'").first<any>()).n).toBe(1);
    // Sending domain deleted at Cloudflare → parked failed/created with sending_state failed; resume re-creates and resets it.
    const id2 = await onboarded("notify.example.com");
    cf.subdomains.delete((await row(id2)).cf_subdomain_id);
    await sync(E);
    expect((await row(id2))).toMatchObject({ sending_state: "failed", onboarding_failed_stage: "created" });
    await E.DB.prepare("UPDATE domains SET cf_subdomain_id = NULL WHERE id = ?1").bind(id2).run();
    const r = await stage(id2);
    expect(r.body.domain.stage).toBe("created");
    expect((await row(id2))).toMatchObject({ sending_state: "pending", sending_reason: null });
  });
});

describe("Workers Free plan (10208, seen on the first fresh-account install)", () => {
  it("the probe stops on the first refusal with the upgrade reason, and queues no further try", async () => {
    const id = await created();
    await stage(id); await stage(id);
    cf.send = () => ({ status: 403, errors: [{ code: 10208, message: "email.sending.error.email.recipient_plan_restricted" }] });
    const r = await runProbe(E, id, { fromQueue: true, tryNo: 1 });
    expect(r).toBe("failed");
    const d = await row(id);
    expect(d.onboarding_stage).toBe("failed");
    expect(d.onboarding_failed_stage).toBe("drop_confirmed");
    expect(d.onboarding_error).toMatch(/Workers Free plan.*Workers Paid/);
    expect(JSON.parse(d.probe_json).tries).toBe(1);
    expect(cf.calls.filter((c) => c.path.endsWith("/email/sending/send"))).toHaveLength(1);
  });
});

describe("the onboarding alert clears when the domain recovers (seen on 8 Dec 2026)", () => {
  it("a Resume that confirms the drop resolves the domain_failed alert at once, without waiting for sync", async () => {
    const { openAlert } = await import("../src/alerts");
    const id = await created();
    await stage(id); await stage(id);
    cf.send = () => ({ status: 403, errors: [{ code: 10208, message: "email.sending.error.email.recipient_plan_restricted" }] });
    await runProbe(E, id, { fromQueue: true, tryNo: 1 });
    await openAlert(E, "domain_failed", id, { domain: "mail.example.com", failed_stage: "drop_confirmed", error: "plan" });
    expect((await alerts()).some((a) => a.kind === "domain_failed")).toBe(true);
    confirmSend();
    const r = await stage(id);
    expect(r.body.domain.stage).toBe("drop_confirmed");
    expect((await alerts()).some((a) => a.kind === "domain_failed")).toBe(false);
  });
});

// a subdomain's routing/dns call switches the zone's Email Routing on, with an apex SPF and a DKIM key.
describe("zone-level Email Routing that Ownsend's call switched on", () => {
  const zoneRecs = () => cf.records.filter((x) => x.name === "example.com" || x.name.endsWith("._domainkey.example.com")).map((x) => `${x.type} ${x.name}`).sort();

  it("a subdomain on a zone with routing off: the zone and the apex SPF and DKIM it brought are Ownsend's, and disabling deletes them and switches the zone off", async () => {
    const id = await onboarded("mail.example.com");
    expect(cf.routing.get("zone1")?.enabled ?? false).toBe(false);
    expect((await dash("POST", `/api/domains/${id}/receiving`, { enabled: true })).status).toBe(200);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(zoneRecs()).toEqual(["TXT cf2024-1._domainkey.example.com", "TXT example.com"]);
    const own = await owned(id);
    expect(own).toMatchObject({ routing_enabled_by_us: true, routing_zone_by_us: true });
    expect([...own.routing_zone_records].sort()).toEqual(cf.records.filter((x) => x.name === "example.com" || x.name === "cf2024-1._domainkey.example.com").map((x) => x.id).sort());
    expect(own.routing_records).toHaveLength(4);
    const plan = await dash("GET", `/api/domains/${id}/remove-plan`);
    expect(plan.body.deletes).toContain("Email Routing on example.com (switched off, with the 2 DNS record(s) it added)");

    const off = await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(off.status).toBe(200); expect((await row(id)).receiving_reason).toBeNull();
    expect(zoneRecs()).toEqual([]);
    expect(cf.records.filter((x) => x.name === "mail.example.com")).toEqual([]);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
    // The records are locked: they could only go after the zone-wide unlock (an empty body; a name unlocks a subdomain only).
    const unlocks = cf.calls.filter((c) => c.method === "PATCH" && c.path === "/zones/zone1/email/routing/dns");
    expect(unlocks.map((c) => c.body?.name ?? null)).toEqual(["mail.example.com", null]);
    // The zone is switched off only once its records are gone.
    const order = cf.calls.filter((c) => (c.method === "DELETE" && c.path.startsWith("/zones/zone1/dns_records/")) || c.path.endsWith("/email/routing/disable")).map((c) => c.method);
    expect(order.at(-1)).toBe("POST");
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: false, routing_zone_by_us: false, routing_zone_records: [], routing_records: [] });
  });

  it("a zone whose routing was already on stays on, and its apex records are not touched", async () => {
    const id = await onboarded("mail.example.com");
    cf.routing.set("zone1", { enabled: true, status: "ready" });
    cf.records.push({ id: "their-spf", type: "TXT", name: "example.com", content: "v=spf1 include:_spf.mx.cloudflare.net ~all", locked: true });
    cf.records.push({ id: "their-dkim", type: "TXT", name: "cf2024-1._domainkey.example.com", content: "v=DKIM1; k=rsa; p=THEIRS", locked: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: false });
    expect((await owned(id)).routing_zone_records ?? []).toEqual([]);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.map((x) => x.id)).toEqual(expect.arrayContaining(["their-spf", "their-dkim"]));
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(cf.calls.some((c) => c.method === "PATCH" && c.path === "/zones/zone1/email/routing/dns" && !c.body?.name)).toBe(false);
  });

  it("records that existed before the call are not claimed: another DKIM key and an SPF at the apex stay", async () => {
    const id = await onboarded("mail.example.com");
    cf.records.push({ id: "google-dkim", type: "TXT", name: "google._domainkey.example.com", content: "v=DKIM1; k=rsa; p=GOOGLE" });
    cf.records.push({ id: "deep-dkim", type: "TXT", name: "s1._domainkey.mail.example.com", content: "v=DKIM1; k=rsa; p=DEEP" });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const own = await owned(id);
    expect(own.routing_zone_records).toHaveLength(2);
    expect(own.routing_zone_records).not.toContain("google-dkim");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.map((x) => x.id)).toEqual(expect.arrayContaining(["google-dkim", "deep-dkim"]));
    expect(cf.records.some((x) => x.name === "cf2024-1._domainkey.example.com")).toBe(false);
  });

  it("a zone record that fails to delete keeps the zone on and owned; disabling again finishes", async () => {
    const id = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const dkim = cf.records.find((x) => x.name === "cf2024-1._domainkey.example.com")!.id;
    cf.fail(new RegExp(`/dns_records/${dkim}$`), 500, 1, "boom", 1, "DELETE");
    const first = await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect((await row(id)).receiving_reason).toContain(`routing record ${dkim}`);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: true, routing_zone_records: [dkim] });
    expect(cf.calls.some((c) => c.path.endsWith("/email/routing/disable"))).toBe(false);
    // Receiving is off now; turning it on again does not re-claim, and the next disable retries exactly the record left.
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(zoneRecs()).toEqual([]);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: false, routing_zone_records: [] });
  });

  it("a listing that fails after the call keeps the snapshot: the step reports the error, and the retry claims the records", async () => {
    const id = await onboarded("mail.example.com");
    // The TXT listing runs once for the snapshot and once after the call: the one after fails.
    cf.fail(/\/dns_records\?type=TXT/, 500, 1, "boom", 1, "GET", { skip: 1, query: true });
    const r = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(r.status).toBe(502);
    expect((await owned(id)).routing_pending).toMatchObject({ zone_off: true });
    expect((await owned(id)).routing_zone_records ?? []).toEqual([]);
    const ok = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(ok.status).toBe(200);
    expect(cf.calls.filter((c) => c.method === "POST" && c.path === "/zones/zone1/email/routing/dns")).toHaveLength(1);
    const own = await owned(id);
    expect(own).toMatchObject({ routing_pending: null, routing_zone_by_us: true });
    expect(own.routing_zone_records).toHaveLength(2);
    expect(own.routing_records).toHaveLength(4);
  });

  it("an answer lost after the call took effect: disabling settles the snapshot and takes everything down", async () => {
    const id = await onboarded("mail.example.com");
    // Cloudflare does the work, then the answer is lost (the fake fails the call after doing nothing, so run it twice).
    cf.fail(/\/email\/routing\/dns$/, 504, 1, "timeout", 1, "POST");
    const r = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(r.status).toBe(502);
    await cf.handle("https://api.cloudflare.com/client/v4/zones/zone1/email/routing/dns", { method: "POST", body: JSON.stringify({ name: "mail.example.com" }) });
    expect(zoneRecs()).toHaveLength(2);
    expect((await owned(id)).routing_pending).toMatchObject({ zone_off: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(zoneRecs()).toEqual([]);
    expect(cf.records.filter((x) => x.name === "mail.example.com")).toEqual([]);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
    expect(await owned(id)).toMatchObject({ routing_pending: null, routing_zone_by_us: false, routing_records: [], routing_zone_records: [] });
  });

  it("a key someone else adds while the call runs is not claimed (Email Routing's selector only), and an existing SPF is not replaced", async () => {
    const id = await onboarded("mail.example.com");
    cf.records.push({ id: "their-spf", type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all" });
    cf.onZoneOn = () => {
      cf.records.push({ id: "google-dkim", type: "TXT", name: "google._domainkey.example.com", content: "v=DKIM1; k=rsa; p=GOOGLE" });
      cf.records.push({ id: "bounce-dkim", type: "TXT", name: "cf-bounce._domainkey.example.com", content: "v=DKIM1; k=rsa; p=BOUNCE" });
    };
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const own = await owned(id);
    expect(own.routing_zone_records).toEqual([cf.records.find((x) => x.name === "cf2024-1._domainkey.example.com")!.id]);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.map((x) => x.id)).toEqual(expect.arrayContaining(["their-spf", "google-dkim", "bounce-dkim"]));
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
  });

  it("the owner's own catch-all, or another name routed in the zone, keeps the zone on", async () => {
    const a = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: true });
    cf.catchAll.set("zone1", { enabled: true, actions: [{ type: "forward", value: ["me@example.org"] }], matchers: [{ type: "all" }] });
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(zoneRecs()).toHaveLength(2);
    expect(await owned(a)).toMatchObject({ routing_zone_by_us: false });

    cf.catchAll.delete("zone1"); cf.routing.set("zone1", { enabled: false, status: "unconfigured" });
    cf.records = cf.records.filter((x) => !(x.name === "example.com" || x.name.endsWith("._domainkey.example.com") && x.name.startsWith("cf2024")));
    const b = await onboarded("news.example.com");
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: true });
    cf.records.push({ id: "shop-mx", type: "MX", name: "shop.example.com", content: "route1.mx.cloudflare.net", priority: 10 });
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(cf.records.some((x) => x.id === "shop-mx")).toBe(true);
  });

  it("the subdomain's own record left behind keeps the zone on, so enabling again still works", async () => {
    const id = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const mx = cf.records.find((x) => x.name === "mail.example.com" && x.type === "MX")!.id;
    cf.fail(new RegExp(`/dns_records/${mx}$`), 500, 1, "boom", 1, "DELETE");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(zoneRecs()).toHaveLength(2);
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: true, routing_records: [mx] });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false }).catch(() => undefined);
  });

  it("an apex disable that stopped halfway is finished when receiving is enabled again, and the zone comes back with its MX", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const dkim = cf.records.find((x) => x.name === "cf2024-1._domainkey.example.com")!.id;
    cf.fail(new RegExp(`/dns_records/${dkim}$`), 500, 1, "boom", 1, "DELETE");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    // TXT goes first: the failed DKIM stopped the run before any MX was deleted.
    expect(cf.records.filter((x) => x.name === "example.com" && x.type === "MX")).toHaveLength(3);
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: true, routing_zone_partial: true });
    const on = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(on.status).toBe(200);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(cf.records.filter((x) => x.name === "example.com" && x.type === "MX")).toHaveLength(3);
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: true, routing_zone_partial: false });
    expect((await owned(id)).routing_zone_records).toHaveLength(5);
  });

  it("apex receiving claims the MX, SPF and DKIM the zone switch-on adds, and disabling removes all of them", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect((await owned(id)).routing_zone_records).toHaveLength(5);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(zoneRecs().filter((x) => x.startsWith("MX example.com") || x === "TXT cf2024-1._domainkey.example.com" || x === "TXT example.com")).toEqual([]);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
  });

  it("siblings: the zone records go with the zone to the sibling that still receives, and leave with the last one", async () => {
    const a = await onboarded("mail.example.com");
    const b = await onboarded("news.example.com");
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: true });
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: true });
    expect(await owned(b)).toMatchObject({ routing_zone_by_us: false });
    const handed = (await owned(a)).routing_zone_records;
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: false });
    expect(zoneRecs()).toHaveLength(2);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(await owned(a)).toMatchObject({ routing_zone_by_us: false, routing_zone_records: [] });
    expect(await owned(b)).toMatchObject({ routing_zone_by_us: true, routing_zone_records: handed });
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: false });
    expect(zoneRecs()).toEqual([]);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
  });
});

describe("zone-level Email Routing the owner uses beyond Ownsend", () => {
  it("routing rules for addresses added since keep the zone on, with its records; Ownsend lets go of it", async () => {
    const id = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    cf.rules.set("zone1", [{ name: "hello", enabled: true, matchers: [{ type: "literal", field: "to", value: "hello@example.com" }], actions: [{ type: "forward", value: ["me@example.org"] }] }] as any);
    const plan = await dash("GET", `/api/domains/${id}/remove-plan`);
    expect(plan.body.keeps).toContain("Email Routing on example.com (something else uses it: your routing rules, catch-all or other addresses)");
    expect(plan.body.deletes.some((x: string) => x.startsWith("Email Routing on example.com"))).toBe(false);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(cf.records.filter((x) => x.name === "example.com" || x.name === "cf2024-1._domainkey.example.com")).toHaveLength(2);
    expect(cf.records.filter((x) => x.name === "mail.example.com")).toEqual([]); // the subdomain's own records still go
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: false, routing_zone_records: [], routing_enabled_by_us: false });
  });

  it("a disabled rule, or only the catch-all, does not count; an unreadable rule list keeps everything for a retry", async () => {
    const id = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    cf.rules.set("zone1", [{ name: "old", enabled: false, matchers: [{ type: "literal", field: "to", value: "old@example.com" }], actions: [] }, { name: "ca", enabled: true, matchers: [{ type: "all" }], actions: [] }] as any);
    cf.fail(/\/email\/routing\/rules$/, 500, 1, "boom", 1, "GET");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect((await row(id)).receiving_reason).toContain("routing in use:");
    expect(await owned(id)).toMatchObject({ routing_zone_by_us: true });
    expect((await owned(id)).routing_zone_records).toHaveLength(2);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
    expect(cf.records.filter((x) => x.name === "example.com" || x.name === "cf2024-1._domainkey.example.com")).toEqual([]);
  });
});

describe("zone-level routing: second review round", () => {
  const zoneRecs = () => cf.records.filter((x) => x.name === "example.com" || x.name.endsWith("._domainkey.example.com")).map((x) => `${x.type} ${x.name}`).sort();

  it("an SPF Cloudflare merges into keeps its id and stays the owner's; the rules list is read 50 a page", async () => {
    const id = await onboarded("mail.example.com");
    // Added by the owner a moment before the call, so only the snapshot (not the creation time) tells it apart.
    cf.records.push({ id: "their-spf", type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all", created_on: new Date(Date.now() - 30_000).toISOString() });
    cf.onZoneOn = () => { cf.records.find((x) => x.id === "their-spf")!.content = "v=spf1 include:_spf.google.com include:_spf.mx.cloudflare.net ~all"; };
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect((await owned(id)).routing_zone_records).not.toContain("their-spf");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.some((x) => x.id === "their-spf")).toBe(true);
    expect(cf.calls.some((c) => c.path.startsWith("/zones/zone1/email/routing/rules?per_page=50&page=1"))).toBe(true);
  });

  it("a snapshot settled later claims only what Cloudflare made around the call, and nothing another domain owns", async () => {
    const id = await onboarded("mail.example.com");
    cf.fail(/\/email\/routing\/dns$/, 504, 1, "timeout", 1, "POST");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    // Nothing was made by the call. Much later, the owner sets routing up for the name themselves.
    const at = (await owned(id)).routing_pending.at as string;
    await cf.handle("https://api.cloudflare.com/client/v4/zones/zone1/email/routing/dns", { method: "POST", body: JSON.stringify({ name: "mail.example.com" }) });
    const later = new Date(Date.parse(at) + 60 * 60_000).toISOString();
    for (const x of cf.records) if (x.name === "mail.example.com" || x.name === "example.com" || x.name.startsWith("cf2024-1.")) x.created_on = later;
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.filter((x) => x.name === "mail.example.com")).toHaveLength(4);
    expect(zoneRecs()).toHaveLength(2);
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
    expect(await owned(id)).toMatchObject({ routing_pending: null, routing_records: [], routing_zone_by_us: false });
  });

  it("a Cloudflare bounce MX that is not one of Ownsend's domains counts as routing in use", async () => {
    const id = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    cf.records.push({ id: "other-bounce", type: "MX", name: "cf-bounce.shop.example.com", content: "route1.mx.cloudflare.net", priority: 10 });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
  });

  it("a half-finished apex disable that finds the zone in use elsewhere is not reported as enabled", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const dkim = cf.records.find((x) => x.name === "cf2024-1._domainkey.example.com")!.id;
    cf.fail(new RegExp(`/dns_records/${dkim}$`), 500, 1, "boom", 1, "DELETE");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    cf.rules.set("zone1", [{ name: "hello", enabled: true, matchers: [{ type: "literal", field: "to", value: "hello@example.com" }], actions: [] }] as any);
    const on = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(on.status).toBe(409); expect(on.body.name).toBe("routing_incomplete");
    expect((await row(id)).receiving_state).toBe("off");
  });

  it("a failed listing of the apex records stops the zone teardown before any delete", async () => {
    const id = await onboarded("example.com");
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const before = cf.records.length;
    cf.fail(/\/dns_records\?name=example\.com/, 500, 1, "boom", 1, "GET", { skip: 0, query: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.records.length).toBe(before);
    expect((await row(id)).receiving_reason).toContain("routing records:");
    expect(cf.routing.get("zone1")!.enabled).toBe(true);
  });

  it("a snapshot settled after a sibling switched the zone on claims neither the sibling's records nor the zone", async () => {
    const b = await onboarded("news.example.com");
    cf.fail(/\/email\/routing\/dns$/, 504, 1, "timeout", 1, "POST");
    expect((await dash("POST", `/api/domains/${b}/receiving`, { enabled: true })).status).toBe(502);
    const a = await onboarded("mail.example.com");
    await dash("POST", `/api/domains/${a}/receiving`, { enabled: true });
    const aZone = (await owned(a)).routing_zone_records;
    expect(aZone).toHaveLength(2);
    await dash("POST", `/api/domains/${b}/receiving`, { enabled: true });
    const ob = await owned(b);
    expect(ob.routing_pending).toBeNull();
    expect(ob.routing_zone_by_us).toBe(false);
    expect(ob.routing_zone_records ?? []).toEqual([]);
    expect(await owned(a)).toMatchObject({ routing_zone_by_us: true, routing_zone_records: aZone });
  });
});
