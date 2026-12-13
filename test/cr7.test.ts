import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { dash, resetDb, OWNER } from "./dash";
import { E, connect, resetFake, onCf, cfPlan, call, appWithKey, msg } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { runProbe, systemGrantsSync, probeAddress, STAGES, recheckRecords } from "../src/domains";
import { sync } from "../src/jobs/sync";
import { onJob } from "../src/jobs/queue";
import { RUNNERS } from "../src/jobs/scheduled";

/** domain onboarding (W2, screens 5.1–5.3), sync drift and alerts, receiving, removal. */
let cf: FakeCloudflare;
const row = (id: string) => E.DB.prepare("SELECT * FROM domains WHERE id = ?1").bind(id).first<any>();
const owned = async (id: string) => JSON.parse((await row(id)).owned_json);
const stage = (id: string) => dash("POST", `/api/domains/${id}/stage`);
const confirmSend = () => { cf.send = (body) => ({ result: { message_id: "<probe@example.com>", delivered: [], queued: [body.to[0].address], permanent_bounces: [], suppressed_recipients: [body.to[1].address] } }); };

async function created(name = "mail.example.com", dmarc = "reject") {
  const r = await dash("POST", "/api/domains", { name, dmarc });
  if (r.status !== 201) throw new Error(`create ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.domain.id as string;
}
/** Runs the pipeline to done with a confirming probe. */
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

describe("preview and create", () => {
  it("previews the six records against the zone: add / identical / differs, and reports a zone that is not on the account", async () => {
    cf.records.push({ id: "x1", type: "TXT", name: "cf-bounce.mail.example.com", content: "v=spf1 include:elsewhere.net ~all" });
    cf.records.push({ id: "x2", type: "TXT", name: "_dmarc.mail.example.com", content: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com" });
    const r = await dash("POST", "/api/domains", { name: "Mail.Example.com.", preview: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: "mail.example.com", zone: "example.com", zone_found: true });
    const by = Object.fromEntries(r.body.records.map((x: any) => [`${x.type} ${x.name} ${x.priority ?? ""}`.trim(), x]));
    expect(by["MX cf-bounce.mail.example.com 69"].action).toBe("add");
    expect(by["TXT cf-bounce.mail.example.com"]).toMatchObject({ action: "differs", existing: "v=spf1 include:elsewhere.net ~all" });
    expect(by["TXT _dmarc.mail.example.com"]).toMatchObject({ action: "identical" });
    expect(by["TXT cf-bounce._domainkey.mail.example.com"].action).toBe("add");
    expect(cf.subdomains.size).toBe(0); // preview has no side effect
    const nz = await dash("POST", "/api/domains", { name: "mail.unknown.net", preview: true });
    expect(nz.body).toMatchObject({ zone_found: false, zone: null, records: [] });
    expect((await dash("POST", "/api/domains", { name: "not a host", preview: true })).status).toBe(400);
  });

  it("creates the sending domain at stage created, refuses duplicates, and adopts a subdomain that already exists at Cloudflare", async () => {
    const r = await dash("POST", "/api/domains", { name: "mail.example.com" });
    expect(r.status).toBe(201);
    expect(r.body.domain).toMatchObject({ name: "mail.example.com", zone: "example.com", stage: "created", sending: "pending", sendable: false, apps_granted: 0 });
    expect(r.body.records).toHaveLength(6);
    expect(await owned(r.body.domain.id)).toMatchObject({ subdomain: true, records: [] });
    const dup = await dash("POST", "/api/domains", { name: "MAIL.example.com" });
    expect(dup.status).toBe(409); expect(dup.body.name).toBe("domain_exists");
    // Pre-existing at Cloudflare: adopted, not owned.
    cf.subdomains.set("pre", { tag: "pre", zone: "zone2", name: "other.org", drop_suppressed_recipients: true, preview_enabled: false });
    const a = await dash("POST", "/api/domains", { name: "other.org" });
    expect(a.status).toBe(201);
    expect(await owned(a.body.domain.id)).toMatchObject({ subdomain: false });
    expect((await row(a.body.domain.id))).toMatchObject({ cf_subdomain_id: "pre", drop_suppressed: 1, preview_enabled: 0 });
    expect((await dash("POST", "/api/domains", { name: "mail.unknown.net" })).body.name).toBe("zone_not_found");
    const list = await dash("GET", "/api/domains");
    expect(list.body.domains.map((d: any) => d.name)).toEqual(["mail.example.com", "other.org"]);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action = 'domain.create'").first<any>()).n).toBe(2);
  });
});

describe("stages", () => {
  it("records_added adds only what is missing, owns the ids, verifies when ready; then drop_set, probe, subscription, done", async () => {
    cf.records.push({ id: "pre-dmarc", type: "TXT", name: "_dmarc.mail.example.com", content: "v=DMARC1; p=none" });
    const id = await created();
    let r = await stage(id);
    expect(r.body.failed).toBeNull();
    // DNS was complete right after the fix, so verification ran in the same stage.
    expect(r.body.domain).toMatchObject({ stage: "dns_ready", sending: "verified" });
    const acts = r.body.records.map((x: any) => x.action);
    expect(acts.filter((a: string) => a === "added")).toHaveLength(5);
    expect(r.body.records.find((x: any) => x.name.startsWith("_dmarc."))).toMatchObject({ action: "differs", existing: "v=DMARC1; p=none" });
    expect((await owned(id)).records).toHaveLength(5);
    expect(r.body.records.every((x: any) => x.verification?.status === "ready")).toBe(true);
    // drop_set: flag on, probe suppression created and cached.
    r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "drop_set", drop_suppressed: true, drop_suppressed_confirmed_at: null, sendable: false });
    expect(cf.subdomains.get((await row(id)).cf_subdomain_id)!.drop_suppressed_recipients).toBe(true);
    expect(cf.suppressions.map((s) => s.email)).toEqual([probeAddress("mail.example.com")]);
    expect(await E.DB.prepare("SELECT reason, source, scope FROM suppressions WHERE address_norm = ?1").bind(probeAddress("mail.example.com")).first()).toMatchObject({ reason: "courier_probe", source: "courier", scope: "account" });
    // drop_confirmed: a probe send through the system app, recorded in the log.
    confirmSend();
    r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "drop_confirmed", probe: { tries: 1, last: "confirmed" } });
    expect(r.body.domain.drop_suppressed_confirmed_at).toBeTruthy();
    const a = await E.DB.prepare("SELECT * FROM attempts WHERE app_id = 'app_system'").first<any>();
    expect(a).toMatchObject({ domain_id: id, from_addr: "courier@mail.example.com", state: "partial", recipient_count: 2, charged: 1 });
    const recs = await E.DB.prepare("SELECT address, status FROM recipients WHERE attempt_id = ?1 ORDER BY address").bind(a.id).all<any>();
    expect(recs.results).toEqual([{ address: OWNER.email, status: "sent" }, { address: probeAddress("mail.example.com"), status: "suppressed" }]);
    const probeCall = cf.calls.find((c) => c.path.endsWith("/email/sending/send"));
    expect(probeCall!.body.to.map((t: any) => t.address)).toEqual([OWNER.email, probeAddress("mail.example.com")]);
    // subscribed: six events, source email.sending, into the courier-events queue.
    r = await stage(id);
    expect(r.body.domain.stage).toBe("subscribed");
    expect(cf.subscriptions).toHaveLength(1);
    expect(cf.subscriptions[0]).toMatchObject({ name: "courier-mail.example.com", enabled: true, source: { type: "email.sending", zone_id: "zone1", domain: "mail.example.com" }, destination: { type: "queues.queue", queue_id: "q-events" } });
    expect(cf.subscriptions[0].events).toHaveLength(6);
    expect((await row(id))).toMatchObject({ event_subscription_id: cf.subscriptions[0].id });
    expect((await row(id)).subscription_ok_at).toBeTruthy();
    // done: sendable, system grant written.
    r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "done", sendable: true, sending: "verified" });
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id).first()).toBeTruthy();
    // Running the stage on a done domain changes nothing.
    expect((await stage(id)).body.domain.stage).toBe("done");
    // The detail view.
    const d = await dash("GET", `/api/domains/${id}`);
    expect(d.status).toBe(200);
    expect(d.body.domain.stage).toBe("done");
    expect(d.body.stages).toEqual(STAGES);
    expect(d.body.receiving).toMatchObject({ subscription: "active", catchall: "forward_owner" });
    expect(d.body.sending).toMatchObject({ sent_24h: 1 });
    expect(d.body.failed).toBeNull();
    // And an app granted the domain can send.
    const { key } = await appWithKey({ grants: [id] });
    cf.send = null; // the default send fake answers the app's send
    const ok = await call(key, msg({ from: "Shop <orders@mail.example.com>" }));
    expect(ok.status).toBe(200);
  });

  it("verification not ready keeps the stage with per-record reasons; a re-check moves on when ready; a failed stage is parked and resumed", async () => {
    const id = await created();
    cf.dnsStatus.set([...cf.subdomains.keys()][0], ["dkim.missing"]);
    let r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "records_added", sending: "pending", pending_reason: "dkim.missing" });
    const dkim = r.body.records.find((x: any) => x.name.includes("._domainkey."));
    expect(dkim.verification).toMatchObject({ status: "pending", reason: "dkim.missing" });
    expect(r.body.records.find((x: any) => x.type === "MX").verification.status).toBe("ready"); // rows Cloudflare does not complain about are ready
    // Verify stage with the same answer: still records_added, no failure.
    r = await stage(id);
    expect(r.body.domain.stage).toBe("records_added");
    expect(r.body.failed).toBeNull();
    // Re-check via GET records once Cloudflare sees it.
    cf.dnsStatus.set([...cf.subdomains.keys()][0], "ready");
    const rc = await dash("GET", `/api/domains/${id}/records`);
    expect(rc.status).toBe(200);
    expect(rc.body.status).toBe("ready");
    expect(rc.body.checked_at).toBeTruthy();
    expect((await row(id))).toMatchObject({ sending_state: "verified", onboarding_stage: "records_added" });
    r = await stage(id);
    expect(r.body.domain.stage).toBe("dns_ready");
    // A Cloudflare failure during drop_set parks the domain; resume retries the same stage.
    cf.fail(/\/email\/sending\/subdomains\/[^/]+$/, 500, 10000, "boom", 1, "PATCH");
    r = await stage(id);
    expect(r.body.domain.stage).toBe("failed");
    expect(r.body.failed).toMatchObject({ key: "drop_set" });
    expect(r.body.failed.error).toContain("boom");
    expect((await dash("GET", "/api/domains")).body.domains[0]).toMatchObject({ stage: "failed", failed_error: expect.stringContaining("boom") });
    r = await stage(id);
    expect(r.body.domain.stage).toBe("drop_set");
    expect(r.body.failed).toBeNull();
    const au = await E.DB.prepare("SELECT detail_json FROM audit WHERE action = 'domain.stage' ORDER BY created_at").all<any>();
    expect(au.results.map((x) => JSON.parse(x.detail_json).ok)).toContain(false);
  });

  it("a DNS fix that fails marks the rows failed with Cloudflare's text and parks at records_added; the DMARC p=none choice is Ownsend's own record", async () => {
    const id = await created("mail.example.com", "none");
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 400, 1004, "DNS write refused", 1, "POST");
    let r = await stage(id);
    expect(r.body.failed).toMatchObject({ key: "records_added" });
    const failedRows = r.body.records.filter((x: any) => x.action === "failed");
    expect(failedRows).toHaveLength(5);
    expect(failedRows[0].error).toContain("DNS write refused");
    // The DMARC record was created by Ownsend before the fix failed, with p=none, and is owned.
    const dm = cf.records.find((x) => x.name === "_dmarc.mail.example.com");
    expect(dm!.content).toBe('"v=DMARC1; p=none; rua=mailto:dmarc@example.com"'); // one quoted string, as Cloudflare writes TXT
    expect((await owned(id)).records).toEqual([dm!.id]);
    r = await stage(id);
    expect(r.body.failed).toBeNull();
    expect(r.body.domain.stage).toBe("dns_ready");
    expect(r.body.records.find((x: any) => x.name.startsWith("_dmarc."))).toMatchObject({ action: "added", value: expect.stringContaining("p=none") });
    expect((await owned(id)).records).toHaveLength(6);
    // Creating the DMARC record a second time does not happen on resume (idempotent).
    expect(cf.records.filter((x) => x.name === "_dmarc.mail.example.com")).toHaveLength(1);
  });

  it("the probe retries up to 10 times then fails; resume probes again; a replayed queue message is ignored; a queue-confirmed probe finishes the pipeline", async () => {
    const id = await created();
    await stage(id); await stage(id);
    expect((await row(id)).onboarding_stage).toBe("drop_set");
    // Default send fake queues every recipient: the probe address is not dropped → not confirmed.
    let r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "drop_set", probe: { tries: 1 } });
    expect(r.body.domain.probe.last).toContain("not in suppressed_recipients");
    // Queue path: replay of try 1 is skipped; tries 2..10 run.
    const ack = { ack: () => {}, retry: () => {}, attempts: 1 } as any;
    let res = await runProbe(E, id, { fromQueue: true, tryNo: 1 });
    expect(res).toBe("skipped");
    for (let t = 2; t <= 9; t++) { res = await runProbe(E, id, { fromQueue: true, tryNo: t }); expect(res).toBe("retry"); }
    res = await runProbe(E, id, { fromQueue: true, tryNo: 10 });
    expect(res).toBe("failed");
    expect((await row(id))).toMatchObject({ onboarding_stage: "failed", onboarding_failed_stage: "drop_confirmed" });
    expect((await E.DB.prepare("SELECT count(*) AS n FROM attempts WHERE app_id = 'app_system'").first<any>()).n).toBe(10);
    // Resume: the probe runs again from the stage button, and this time confirms.
    confirmSend();
    r = await stage(id);
    expect(r.body.domain).toMatchObject({ stage: "drop_confirmed" });
    expect(r.body.domain.probe.tries).toBe(11);
    // A second domain confirmed from the queue continues to done on its own.
    const id2 = await created("notify.example.com");
    await stage(id2); await stage(id2);
    await onJob({ body: { kind: "domain.probe", domain_id: id2, try: 1 }, ...ack }, E);
    expect((await row(id2))).toMatchObject({ onboarding_stage: "done" });
    expect(cf.subscriptions.map((s) => s.source.domain)).toEqual(["notify.example.com"]);
  });

  it("probe refusals and transport errors count as tries and are recorded as failed/unknown attempts; a missing owner address is a clear 409", async () => {
    const id = await created();
    await stage(id); await stage(id);
    cf.send = () => ({ status: 400, errors: [{ code: 10205, message: "recipient suppressed" }] });
    let r = await stage(id);
    expect(r.body.domain.probe).toMatchObject({ tries: 1, last: expect.stringContaining("10205") });
    expect((await E.DB.prepare("SELECT state, cf_error_code FROM attempts WHERE app_id = 'app_system'").first<any>())).toMatchObject({ state: "failed", cf_error_code: "10205" });
    cf.send = () => ({ status: 503, errors: [{ code: 0, message: "down" }] });
    r = await stage(id);
    expect(r.body.domain.probe.tries).toBe(2);
    expect((await E.DB.prepare("SELECT state FROM attempts WHERE app_id = 'app_system' ORDER BY created_at DESC LIMIT 1").first<any>()).state).toBe("unknown");
    await E.DB.prepare("UPDATE settings SET owner_email = NULL, alert_to = NULL WHERE id = 1").run();
    r = await stage(id);
    expect(r.body.failed).toMatchObject({ key: "drop_confirmed", error: expect.stringContaining("alert_to") });
  });

  it("subscribe reuses an existing subscription for the domain (patching its events) and fails clearly when the queue is missing", async () => {
    const id = await created();
    confirmSend();
    await stage(id); await stage(id); await stage(id);
    cf.subscriptions.push({ id: "old", name: "manual", enabled: true, events: ["message.delivered"], source: { type: "email.sending", zone_id: "zone1", domain: "mail.example.com" }, destination: { type: "queues.queue", queue_id: "q-events" } });
    let r = await stage(id);
    expect(r.body.domain.stage).toBe("subscribed");
    expect(cf.subscriptions).toHaveLength(1);
    expect(cf.subscriptions[0].events).toHaveLength(6);
    expect((await row(id)).event_subscription_id).toBe("old");
    expect((await owned(id)).subscription).toBe(false); // not ours to delete
    const id2 = await created("notify.example.com");
    await stage(id2); await stage(id2); await stage(id2);
    cf.queues = cf.queues.filter((q) => q.queue_name !== "courier-events");
    r = await stage(id2);
    expect(r.body.failed).toMatchObject({ key: "subscribed", error: expect.stringContaining("courier-events") });
  });
});

describe("sync", () => {
  it("drop flag turned off in Cloudflare → unsendable, back to dns_ready, system grant gone, domain_failed open; fixed → resolved", async () => {
    const id = await onboarded();
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id).first()).toBeTruthy();
    cf.subdomains.get((await row(id)).cf_subdomain_id)!.drop_suppressed_recipients = false;
    const r1 = await sync(E);
    expect(r1.drift).toBe(1);
    expect((await row(id))).toMatchObject({ drop_suppressed: 0, drop_suppressed_confirmed_at: null, onboarding_stage: "dns_ready" });
    expect((await dash("GET", "/api/domains")).body.domains[0].sendable).toBe(false);
    expect(await E.DB.prepare("SELECT 1 FROM grants WHERE app_id = 'app_system' AND domain_id = ?1").bind(id).first()).toBeNull();
    const al = await dash("GET", "/api/alerts");
    expect(al.body.alerts.map((a: any) => [a.kind, a.scope])).toEqual([["domain_failed", id]]);
    // Second run: no duplicate alert.
    await sync(E);
    expect((await dash("GET", "/api/alerts")).body.alerts).toHaveLength(1);
    // Resume onboarding from dns_ready: drop_set, probe, subscription (reused), done.
    confirmSend();
    for (let i = 0; i < 4; i++) await stage(id);
    expect((await row(id)).onboarding_stage).toBe("done");
    expect(cf.subscriptions).toHaveLength(1);
    await sync(E);
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    expect((await dash("GET", "/api/alerts?state=all")).body.alerts[0]).toMatchObject({ kind: "domain_failed", state: "resolved" });
  });

  it("DNS drift unverifies with a dated reason, subscription health, probe suppression re-created, token failure alert and recovery", async () => {
    const id = await onboarded();
    const tag = (await row(id)).cf_subdomain_id;
    cf.dnsStatus.set(tag, ["spf.foreign"]);
    cf.suppressions = []; // someone deleted the probe suppression
    cf.subscriptions[0].events = ["message.delivered"]; // and trimmed the subscription
    const okAt = (await row(id)).subscription_ok_at;
    await new Promise((r) => setTimeout(r, 3));
    const r1 = await sync(E);
    expect(r1.drift).toBe(1);
    const d = await row(id);
    expect(d.sending_state).toBe("pending");
    expect(d.sending_reason).toMatch(/^was ready, now failing: spf\.foreign/);
    const dj = JSON.parse(d.dns_json);
    expect(dj.drift_since).toBeTruthy();
    expect(dj.records.find((x: any) => /^v=spf1/.test(x.value)).verification).toMatchObject({ status: "failed", reason: "spf.foreign", drift_since: dj.drift_since });
    expect(cf.suppressions.map((s) => s.email)).toEqual([probeAddress("mail.example.com")]);
    // The trimmed subscription of a finished domain is repaired by the sync: every event type is back.
    expect(d.subscription_ok_at > okAt).toBe(true);
    expect([...cf.subscriptions[0].events].sort()).toEqual(["message.bounced", "message.complained", "message.deferred", "message.delivered", "message.failed", "message.rejected"]);
    const det = await dash("GET", `/api/domains/${id}`);
    expect(det.body.records.find((x: any) => x.type === "MX").verification.status).toBe("ready");
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => a.kind)).toEqual(["domain_failed"]);
    // Back to ready: verified again, drift cleared, alert resolved, subscription refreshed once events are back.
    cf.dnsStatus.set(tag, "ready");
    cf.subscriptions[0].events = [...cf.subscriptions[0].events, "message.deferred", "message.bounced", "message.failed", "message.rejected", "message.complained"];
    await new Promise((r) => setTimeout(r, 3));
    await sync(E);
    const d2 = await row(id);
    expect(d2.sending_state).toBe("verified");
    expect(JSON.parse(d2.dns_json).drift_since).toBeNull();
    expect(d2.subscription_ok_at > okAt).toBe(true);
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    // Token failure: a 403 on the queues call opens token_failed and the runner throws; recovery resolves it and stamps token_checked_at.
    cf.fail(/\/queues$/, 403, 10000, "Authentication error");
    await expect(RUNNERS.sync(E, { name: "sync", token: "t", until: "", stopAt: Date.now() + 60_000 })).rejects.toThrow("token_failed");
    expect((await dash("GET", "/api/alerts")).body.alerts.map((a: any) => [a.kind, a.scope])).toEqual([["token_failed", "token"]]);
    await E.DB.prepare("UPDATE settings SET token_checked_at = NULL WHERE id = 1").run();
    await RUNNERS.sync(E, { name: "sync", token: "t", until: "", stopAt: Date.now() + 60_000 });
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    expect((await E.DB.prepare("SELECT token_checked_at, (SELECT cursor_json FROM jobs WHERE name = 'sync') AS cur FROM settings").first<any>()).token_checked_at).toBeTruthy();
  });

  it("events_silent opens when a domain sent over an hour ago and no event followed, resolves when events arrive; alerts can be acknowledged", async () => {
    const id = await onboarded();
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    // The probe does not count (sent before the subscription existed): first make sure of that, then make it an app send.
    await E.DB.prepare("UPDATE attempts SET created_at = ?2, cf_message_id = '<m@x>' WHERE domain_id = ?1").bind(id, twoHoursAgo).run();
    await sync(E);
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    await E.DB.prepare("UPDATE attempts SET request_ip = '203.0.113.1' WHERE domain_id = ?1").bind(id).run();
    await sync(E);
    const open = (await dash("GET", "/api/alerts")).body.alerts;
    expect(open.map((a: any) => a.kind)).toEqual(["events_silent"]);
    expect((await dash("POST", `/api/alerts/${open[0].id}/ack`)).status).toBe(200);
    expect((await dash("POST", `/api/alerts/${open[0].id}/ack`)).status).toBe(404);
    expect((await dash("GET", "/api/alerts")).body.alerts[0].acknowledged_at).toBeTruthy();
    await E.DB.prepare("UPDATE domains SET events_last_seen_at = ?2 WHERE id = ?1").bind(id, new Date().toISOString()).run();
    await sync(E);
    expect((await dash("GET", "/api/alerts")).body.alerts).toEqual([]);
    expect((await dash("GET", `/api/domains/${id}`)).body.events.silent).toBe(false);
  });

  it("system grants follow sendability", async () => {
    const id = await onboarded();
    await E.DB.prepare("INSERT INTO domains (id, zone_id, zone_name, name, sending_state, drop_suppressed, created_at, updated_at) VALUES ('dom_x', 'zone1', 'example.com', 'x.example.com', 'verified', 0, ?1, ?1)").bind(new Date().toISOString()).run();
    await E.DB.prepare("INSERT INTO grants (app_id, domain_id, created_at) VALUES ('app_system', 'dom_x', ?1)").bind(new Date().toISOString()).run();
    const r = await systemGrantsSync(E);
    expect(r).toEqual({ added: 0, removed: 1 });
    expect((await E.DB.prepare("SELECT domain_id FROM grants WHERE app_id = 'app_system'").all<any>()).results.map((x) => x.domain_id)).toEqual([id]);
  });
});

describe("receiving, patch, removal", () => {
  it("refuses to enable receiving when MX points at a mail provider; enables on an apex with Ownsend's catch-all; disables what it created", async () => {
    const id = await onboarded("example.com");
    cf.records.push({ id: "mx-g", type: "MX", name: "example.com", content: "aspmx.l.google.com", priority: 1 });
    const plan = await dash("GET", `/api/domains/${id}/receiving`);
    expect(plan.body).toMatchObject({ foreign_mx: true, can_enable: false, routing: { enabled: false } });
    expect(plan.body.refusal).toContain("aspmx.l.google.com");
    const refused = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "drop" });
    expect(refused.status).toBe(409); expect(refused.body.name).toBe("mx_in_use");
    cf.records = cf.records.filter((r) => r.id !== "mx-g");
    const on = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "drop" });
    expect(on.status).toBe(200);
    expect(on.body.domain.receiving).toBe("enabled");
    expect(cf.routing.get("zone1")).toMatchObject({ enabled: true });
    expect(cf.catchAll.get("zone1")).toMatchObject({ enabled: true, actions: [{ type: "worker", value: ["courier"] }], matchers: [{ type: "all" }] });
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: true, catch_all_by_us: true });
    expect((await row(id)).receiving_default).toBe("drop");
    // Idempotent: enabling again changes nothing and keeps ownership flags.
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true, default: "forward_owner" });
    expect(cf.calls.filter((c) => c.path.endsWith("/email/routing/enable"))).toHaveLength(1);
    const off = await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(off.body.domain.receiving).toBe("off");
    expect(cf.catchAll.get("zone1")!.enabled).toBe(false);
    expect(cf.routing.get("zone1")!.enabled).toBe(false);
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: false, catch_all_by_us: false });
    expect((await E.DB.prepare("SELECT count(*) AS n FROM audit WHERE action LIKE 'domain.receiving.%'").first<any>()).n).toBe(3);
  });

  it("a subdomain uses routing/dns; a catch-all that is enabled and not Ownsend's is refused; routing already on is left alone and not disabled later", async () => {
    const id = await onboarded("mail.example.com");
    cf.routing.set("zone1", { enabled: true, status: "ready" });
    cf.catchAll.set("zone1", { enabled: true, actions: [{ type: "forward", value: ["someone@example.org"] }], matchers: [{ type: "all" }] });
    const r = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(r.status).toBe(409); expect(r.body.name).toBe("catch_all_in_use");
    cf.catchAll.set("zone1", { enabled: false, actions: [{ type: "drop" }], matchers: [{ type: "all" }] });
    const ok = await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    expect(ok.status).toBe(200);
    expect(cf.calls.some((c) => c.method === "POST" && c.path === "/zones/zone1/email/routing/dns" && c.body.name === "mail.example.com")).toBe(true);
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: true, catch_all_by_us: true });
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: false });
    expect(cf.routing.get("zone1")!.enabled).toBe(true); // zone-level routing was not ours (subdomain routing is removed instead)
    // Subdomain routing is undone by deleting the records Cloudflare added for us, never with the zone-wide routing/dns DELETE.
    expect(cf.calls.some((c) => c.method === "DELETE" && c.path.startsWith("/zones/zone1/email/routing/dns"))).toBe(false);
    expect(cf.calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/zones/zone1/dns_records/"))).toHaveLength(4);
    expect(cf.records.filter((r) => r.name === "mail.example.com")).toEqual([]);
    expect(await owned(id)).toMatchObject({ routing_enabled_by_us: false, routing_records: [], catch_all_by_us: false });
  });

  it("PATCH toggles preview_enabled at Cloudflare and the receiving default; validation errors are 422", async () => {
    const id = await onboarded();
    const r = await dash("PATCH", `/api/domains/${id}`, { preview_enabled: false, receiving_default: "drop" });
    expect(r.status).toBe(200);
    expect(r.body.domain).toMatchObject({ preview_enabled: false });
    expect(cf.subdomains.get((await row(id)).cf_subdomain_id)!.preview_enabled).toBe(false);
    expect((await row(id)).receiving_default).toBe("drop");
    expect((await dash("PATCH", `/api/domains/${id}`, { receiving_default: "bounce" })).status).toBe(422);
  });

  it("records Cloudflare made with the sending domain: the plan says Cloudflare removes them, except _dmarc, which stays", async () => {
    // Cloudflare creates every record itself when the sending subdomain is made on a Cloudflare zone; Ownsend sees them as identical.
    for (const r of cf.requiredFor("mail.example.com")) cf.records.push({ id: cf.id("rec"), ...r });
    const id = await onboarded();
    const plan = (await dash("GET", `/api/domains/${id}/remove-plan`)).body;
    expect(plan.deletes).toEqual(expect.arrayContaining(["MX cf-bounce.mail.example.com (removed by Cloudflare with the sending domain)", "TXT cf-bounce._domainkey.mail.example.com (removed by Cloudflare with the sending domain)", "sending domain mail.example.com at Cloudflare"]));
    expect(plan.keeps).toEqual(["TXT _dmarc.mail.example.com (made by Cloudflare, which leaves it in place; harmless, delete it in DNS if you like)"]);
  });

  it("p=none chosen and Cloudflare writes DMARC p=reject with the sending domain: Ownsend sets it to p=none, owns it, removal deletes it", async () => {
    cf.createMakesRecords = true;
    const id = await created("mail.example.com", "none");
    const dm = () => cf.records.filter((x) => x.name === "_dmarc.mail.example.com");
    // Set to p=none at the first step already, so the first table shows the choice (not "differs").
    expect(dm().map((x) => x.content)).toEqual(['"v=DMARC1; p=none; rua=mailto:dmarc@example.com"']); // quoted, as Cloudflare writes TXT
    expect((await dash("GET", `/api/domains/${id}`)).body.records.find((x: any) => x.name === "_dmarc.mail.example.com")).toMatchObject({ action: "added" });
    confirmSend();
    for (let i = 0; i < 6; i++) { const r = await stage(id); if (r.body.domain.stage === "done") break; if (r.body.failed) throw new Error(JSON.stringify(r.body.failed)); }
    expect(dm()).toHaveLength(1);
    expect(dm()[0].content).toBe('"v=DMARC1; p=none; rua=mailto:dmarc@example.com"');
    expect((await owned(id))).toMatchObject({ records: [dm()[0].id], dmarc_before: null });
    const view = (await dash("GET", `/api/domains/${id}`)).body;
    expect(view.records.find((x: any) => x.name === "_dmarc.mail.example.com")).toMatchObject({ action: "added", existing: "v=DMARC1; p=none; rua=mailto:dmarc@example.com" });
    const plan = (await dash("GET", `/api/domains/${id}/remove-plan`)).body;
    expect(plan.deletes).toContain("TXT _dmarc.mail.example.com");
    expect(plan.keeps).toEqual([]);
  });

  it("with Cloudflare's quoted values, Ownsend's own p=none DMARC (no DMARC made with the domain) is written as one quoted string", async () => {
    cf.quoteRequired = true;
    const id = await created("mail.example.com", "none");
    await stage(id);
    const dm = cf.records.filter((x) => x.name === "_dmarc.mail.example.com");
    expect(dm.map((x) => x.content)).toEqual(['"v=DMARC1; p=none; rua=mailto:dmarc@example.com"']);
    expect((await owned(id)).records).toContain(dm[0].id);
  });

  it("an SPF error from Cloudflare marks the SPF row, with the quoted values the real API returns", async () => {
    cf.quoteRequired = true;
    const id = await created();
    cf.dnsStatus.set((await row(id)).cf_subdomain_id, ["spf.wrong"]);
    const r = await stage(id);
    const spf = r.body.records.find((x: any) => x.type === "TXT" && x.name === "cf-bounce.mail.example.com");
    expect(spf.verification?.status).not.toBe("ready");
  });

  it("the create call succeeds but the stage fails after it; the retry still finds Cloudflare's DMARC new and sets it to p=none", async () => {
    cf.createMakesRecords = true;
    cf.fail(/\/email\/sending\/subdomains\/[^/]+\/dns$/, 500, 1000, "lost", 1, "GET");
    const r = await dash("POST", "/api/domains", { name: "mail.example.com", dmarc: "none" });
    const id = r.body.domain.id as string;
    expect(r.body.failed).not.toBeNull();
    expect((await row(id)).cf_subdomain_id).toBeNull(); // the tag was never saved
    confirmSend();
    for (let i = 0; i < 7; i++) { const s = await stage(id); if (s.body.domain.stage === "done") break; }
    const dm = cf.records.filter((x) => x.name === "_dmarc.mail.example.com");
    expect(dm.map((x) => x.content)).toEqual(['"v=DMARC1; p=none; rua=mailto:dmarc@example.com"']);
    expect((await owned(id)).records).toContain(dm[0].id);
  });

  it("a refused create drops the snapshot: a DMARC the owner adds before resuming stays theirs", async () => {
    cf.fail(/\/email\/sending\/subdomains$/, 400, 1000, "refused", 1, "POST");
    const r = await dash("POST", "/api/domains", { name: "mail.example.com", dmarc: "none" });
    const id = r.body.domain.id as string;
    expect(r.body.failed).not.toBeNull();
    expect((await owned(id)).dmarc_before ?? null).toBeNull();
    cf.records.push({ id: "owner-dm", type: "TXT", name: "_dmarc.mail.example.com", content: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com" });
    cf.createMakesRecords = true;
    for (let i = 0; i < 3; i++) await stage(id);
    expect(cf.records.find((x) => x.id === "owner-dm")!.content).toContain("p=reject");
    expect((await owned(id)).records).not.toContain("owner-dm");
  });

  it("a sending domain that already existed (409) drops the snapshot taken in that run", async () => {
    cf.subdomains.set("pre", { tag: "pre", zone: "zone1", name: "mail.example.com", drop_suppressed_recipients: false, preview_enabled: true });
    const id = await created("mail.example.com", "none");
    expect((await owned(id))).toMatchObject({ subdomain: false, dmarc_before: null });
  });

  it("p=reject chosen: Cloudflare's DMARC is left as it is and not claimed", async () => {
    cf.createMakesRecords = true;
    const id = await onboarded();
    const dm = cf.records.find((x) => x.name === "_dmarc.mail.example.com")!;
    expect(dm.content).toContain("p=reject");
    expect((await owned(id)).records).not.toContain(dm.id);
  });

  it("p=reject chosen and Ownsend's fix call made the DMARC: owned, and p=reject", async () => {
    const id = await onboarded(); // the fake's create writes nothing: the fix call adds the DMARC, which Ownsend claims
    const dm = cf.records.find((x) => x.name === "_dmarc.mail.example.com")!;
    expect((await owned(id)).records).toContain(dm.id);
    expect(dm.content).toBe("v=DMARC1; p=reject; rua=mailto:dmarc@example.com");
  });

  it("a run that claimed Cloudflare's DMARC but stopped before editing it finishes the edit next time", async () => {
    cf.createMakesRecords = true;
    const id = await created("mail.example.com", "none");
    const dm = cf.records.find((x) => x.name === "_dmarc.mail.example.com")!;
    dm.content = "v=DMARC1; p=reject; rua=mailto:dmarc@example.com"; // as if the edit never happened
    const o = await owned(id);
    await E.DB.prepare("UPDATE domains SET owned_json = ?1 WHERE id = ?2").bind(JSON.stringify({ ...o, records: [dm.id], dmarc_before: null }), id).run();
    expect(dm.content).toContain("p=reject");
    await stage(id);
    expect(dm.content).toBe('"v=DMARC1; p=none; rua=mailto:dmarc@example.com"');
  });

  it("p=none chosen but the owner's own DMARC p=reject was there first: left alone, shown as differs, not claimed", async () => {
    cf.createMakesRecords = true;
    cf.records.push({ id: "owner-dm", type: "TXT", name: "_dmarc.mail.example.com", content: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com" });
    const before = cf.records.length;
    const id = await created("mail.example.com", "none");
    const owner = cf.records.find((x) => x.id === "owner-dm")!;
    expect(owner.content).toBe("v=DMARC1; p=reject; rua=mailto:dmarc@example.com");
    expect(cf.records.filter((x) => x.name === "_dmarc.mail.example.com")).toHaveLength(1);
    expect((await owned(id)).records).toEqual([]);
    expect(cf.records.length).toBeGreaterThan(before);
    await stage(id); // the records step
    expect(owner.content).toBe("v=DMARC1; p=reject; rua=mailto:dmarc@example.com");
    expect((await owned(id)).records.includes("owner-dm")).toBe(false);
    const view = (await dash("GET", `/api/domains/${id}`)).body;
    expect(view.records.find((x: any) => x.name === "_dmarc.mail.example.com")).toMatchObject({ action: "differs" });
  });

  it("a record Ownsend created and someone changed since is planned for deletion, as removal deletes it", async () => {
    const id = await onboarded();
    const mine = cf.records.find((x) => x.name === "_dmarc.mail.example.com")!;
    mine.content = "v=DMARC1; p=quarantine"; // edited in place: same id, Ownsend's
    await recheckRecords(E, id);
    const plan = (await dash("GET", `/api/domains/${id}/remove-plan`)).body;
    expect(plan.deletes).toContain("TXT _dmarc.mail.example.com (created by Ownsend, changed since)");
    expect(plan.keeps).toEqual([]);
    // A stored view from before the flag existed still tells: the owned ids it does not account for are counted.
    const row = await E.DB.prepare("SELECT dns_json FROM domains WHERE id = ?1").bind(id).first<any>();
    const old = JSON.parse(row.dns_json); for (const rec of old.records) delete rec.owned;
    await E.DB.prepare("UPDATE domains SET dns_json = ?2 WHERE id = ?1").bind(id, JSON.stringify(old)).run();
    expect((await dash("GET", `/api/domains/${id}/remove-plan`)).body.deletes).toContain("1 more DNS record(s) Ownsend created");
  });

  it("removal is refused while a non-system app holds a grant; the plan lists what goes; removal deletes only what Ownsend owns and re-adding reuses the row", async () => {
    cf.records.push({ id: "pre-dmarc", type: "TXT", name: "_dmarc.mail.example.com", content: "v=DMARC1; p=none" });
    const id = await onboarded();
    await dash("POST", `/api/domains/${id}/receiving`, { enabled: true });
    const { app } = await appWithKey({ grants: [id] });
    const blocked = await dash("DELETE", `/api/domains/${id}`);
    expect(blocked.status).toBe(409); expect(blocked.body.name).toBe("domain_granted"); expect(blocked.body.message).toContain("shop");
    expect((await dash("GET", `/api/domains/${id}`)).body.grants).toEqual([{ id: app.id, name: "shop", default_from_uses_domain: false }]);
    await dash("DELETE", `/api/apps/${app.id}/grants/${id}`);
    const plan = await dash("GET", `/api/domains/${id}/remove-plan`);
    expect(plan.body.blocked_by).toEqual([]);
    expect(plan.body.deletes).toEqual(expect.arrayContaining(["MX cf-bounce.mail.example.com", "4 Email Routing record(s) for mail.example.com", "sending domain mail.example.com at Cloudflare", "event subscription", "Email Routing catch-all (disabled)"]));
    expect(plan.body.keeps).toEqual(["TXT _dmarc.mail.example.com"]);
    await E.DB.prepare("INSERT INTO rules (id, domain_id, position, name, match_type, action, enabled, created_at, updated_at) VALUES ('rule_1', ?1, 0, 'r', 'catch_all', 'drop', 1, ?2, ?2)").bind(id, new Date().toISOString()).run();
    const recordsBefore = cf.records.length;
    const r = await dash("DELETE", `/api/domains/${id}`);
    expect(r.status).toBe(200);
    expect(r.body.errors).toEqual([]);
    expect(r.body.domain.removed_at).toBeTruthy();
    expect(cf.records.map((x) => x.id)).toEqual(["pre-dmarc"]); // the pre-existing DMARC stays
    expect(recordsBefore).toBe(12); // six sending records, the four subdomain routing records, and the apex SPF and DKIM that switching the zone on brought
    expect(cf.subdomains.size).toBe(0);
    expect(cf.subscriptions).toEqual([]);
    expect(cf.catchAll.get("zone1")!.enabled).toBe(false);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM grants WHERE domain_id = ?1").bind(id).first<any>()).n).toBe(0);
    expect(await E.DB.prepare("SELECT enabled, disabled_reason FROM rules WHERE id = 'rule_1'").first()).toEqual({ enabled: 0, disabled_reason: "domain_removed" });
    expect((await dash("GET", "/api/domains")).body.domains[0]).toMatchObject({ removed_at: expect.any(String), sendable: false });
    // Removing again is a no-op; re-adding the same name reuses the row.
    expect((await dash("DELETE", `/api/domains/${id}`)).status).toBe(200);
    const again = await dash("POST", "/api/domains", { name: "mail.example.com" });
    expect(again.status).toBe(201);
    expect(again.body.domain).toMatchObject({ id, stage: "created", removed_at: null, sending: "pending" });
    expect(await owned(id)).toMatchObject({ subdomain: true, records: [], subscription: false });
  });

  it("removal reports Cloudflare failures and keeps the row until a later DELETE finishes the job; a 404 on an owned record is not an error", async () => {
    const id = await onboarded();
    cf.records = cf.records.filter((r) => r.type !== "MX"); // someone deleted the MX records already
    cf.fail(/event_subscriptions\/subscriptions\//, 500, 1, "subscription boom", 1, "DELETE");
    const r = await dash("DELETE", `/api/domains/${id}`);
    expect(r.status).toBe(200);
    expect(r.body.errors).toEqual([expect.stringContaining("subscription boom")]);
    expect(r.body.removed).toBe(false);
    expect(r.body.domain.removed_at).toBeNull();
    expect(r.body.domain.stage).toBe("failed");
    expect(cf.subscriptions).toHaveLength(1);
    // Everything that did get deleted is no longer owned, so the retry touches only the subscription.
    expect(await owned(id)).toMatchObject({ records: [], subdomain: false, subscription: true });
    const r2 = await dash("DELETE", `/api/domains/${id}`);
    expect(r2.body).toMatchObject({ errors: [], removed: true });
    expect(cf.subscriptions).toEqual([]);
    expect(cf.calls.filter((c) => c.method === "DELETE" && c.path.includes("/dns_records/")).length).toBe(6); // not repeated
  });

  it("unknown domain ids are 404 everywhere; a removed domain refuses stages", async () => {
    for (const [m, p] of [["GET", "/api/domains/dom_nope"], ["POST", "/api/domains/dom_nope/stage"], ["GET", "/api/domains/dom_nope/records"], ["DELETE", "/api/domains/dom_nope"], ["GET", "/api/domains/dom_nope/receiving"]] as const) {
      expect((await dash(m, p)).status, `${m} ${p}`).toBe(404);
    }
    const id = await created();
    await dash("DELETE", `/api/domains/${id}`);
    expect((await stage(id)).status).toBe(409);
    expect((await dash("GET", `/api/domains/${id}/records`)).status).toBe(409);
  });

  it("GET /api/zones lists the account's active zones", async () => {
    const r = await dash("GET", "/api/zones");
    expect(r.body.zones).toEqual([{ id: "zone1", name: "example.com" }, { id: "zone2", name: "other.org" }]);
    cfPlan({});
  });
});
