import { describe, it, expect, beforeEach, vi } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, cfPlan, call, calls, appWithKey, msg } from "./send";
import { FakeCloudflare, type FakeSuppression } from "./cf-fake";
import { syncSuppressions, mapSuppression, AS_OF_KEY, syncTuning, TOMBSTONE_MS } from "../src/suppressions";
const SYNC_PER_PAGE = 100;
const TUNING_DEFAULTS = { ...syncTuning }; // captured before beforeEach lowers the page size for the fake
import { retention, sweep, SWEEP_BATCH, FIXED_DAYS } from "../src/jobs/retention";
import { sendAlertNotices, systemSender } from "../src/notices";
import { openAlert, resolveAlert, alertView, listAlerts } from "../src/alerts";
import { sync, bounceRateAlerts } from "../src/jobs/sync";
import { RUNNERS } from "../src/jobs/scheduled";
import { systemGrantsSync, ensureProbeSuppression } from "../src/domains";
import { plusMs, nowIso, newId } from "../src/ids";

/** the suppression list (cache, sync, add/remove), retention (rule 13), alert notices and the bounce-rate alert. */
let cf: FakeCloudflare;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const lease = (ms = 60_000) => ({ name: "x", token: "t", until: "", stopAt: Date.now() + ms });
const sups = () => E.DB.prepare("SELECT * FROM suppressions ORDER BY address_norm, scope").all<any>().then((r) => r.results);
const live = () => count("suppressions", "misses < 2");
const count = (t: string, where = "1=1") => E.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`).first<{ n: number }>().then((r) => r!.n);
const audit = (action: string) => E.DB.prepare("SELECT * FROM audit WHERE action = ?1 ORDER BY created_at").bind(action).all<any>().then((r) => r.results);
const cfSup = (over: Partial<FakeSuppression> & { email: string }): FakeSuppression => ({ id: `cf_${over.email.replace(/\W/g, "_")}`, scope: { type: "account" }, reason: "hard_bounce", read_only: true, expires_at: null, created_at: "2026-11-20T00:00:00Z", note: null, ...over });

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete(AS_OF_KEY);
  resetFake();
  cf = new FakeCloudflare();
  onCf(cf.handle);
  await connect();
  syncTuning.perPage = SYNC_PER_PAGE; syncTuning.maxPages = 50;
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE settings SET owner_email = ?1, alert_to = NULL, alert_cooldown_hours = 6, alert_bounce_rate_pct = 5, alert_bounce_min_recipients = 20, retention_metadata_days = 90 WHERE id = 1").bind(OWNER.email).run();
});

describe("suppressions: sync", () => {
  it("maps Cloudflare's entries (reason, scope, source, read-only, probe) and pages with the cursor", async () => {
    for (let i = 0; i < 2 * SYNC_PER_PAGE + 5; i++) cf.suppressions.push(cfSup({ email: `u${i}@example.org`, reason: ["hard_bounce", "soft_bounce", "complaint", "manual", "policy"][i % 5], read_only: i % 5 !== 3, expires_at: i % 5 === 1 ? "2027-01-01T00:00:00Z" : null }));
    cf.suppressions.push(cfSup({ email: "Dom.Scoped@Example.org", scope: { type: "sending_domain", value: "A.Example.com." }, reason: "manual", read_only: false }));
    cf.suppressions.push(cfSup({ email: "suppressed-probe@a.example.com", reason: "manual", read_only: false, note: "courier_probe" }));
    const r = await syncSuppressions(E);
    expect(r).toMatchObject({ seen: 2 * SYNC_PER_PAGE + 7, deleted: 0, partial: false, as_of: expect.stringMatching(ISO) });
    const pages = cf.calls.filter((c) => c.path.includes("/email/sending/suppressions"));
    expect(pages).toHaveLength(3);
    expect(pages[0].path).not.toContain("cursor="); expect(pages[1].path).toContain("cursor="); expect(pages[2].path).toContain("cursor=");
    const rows = await sups();
    const by = Object.fromEntries(rows.map((x) => [`${x.address_norm}|${x.scope}`, x]));
    expect(by["u0@example.org|account"]).toMatchObject({ reason: "bounce_hard", source: "cloudflare", read_only: 1, cf_id: "cf_u0_example_org", expires_at: null, misses: 0 });
    expect(by["u1@example.org|account"]).toMatchObject({ reason: "bounce_soft", expires_at: "2027-01-01T00:00:00Z" });
    expect(by["u2@example.org|account"]).toMatchObject({ reason: "complaint" });
    expect(by["u3@example.org|account"]).toMatchObject({ reason: "manual", source: "owner", read_only: 0 });
    expect(by["u4@example.org|account"]).toMatchObject({ reason: "policy", source: "cloudflare" });
    expect(by["dom.scoped@example.org|a.example.com"]).toMatchObject({ reason: "manual", source: "owner" });
    expect(by["suppressed-probe@a.example.com|account"]).toMatchObject({ reason: "courier_probe", source: "courier", read_only: 0 });
    expect(await E.KV.get(AS_OF_KEY, "json")).toMatchObject({ at: r.as_of, count: r.seen, partial: false });
    // Pure mapping: an unknown reason is kept (cut), a probe by address without the note is still the probe.
    expect(mapSuppression({ id: "x", email: "A@B.co", reason: "something_new" }).reason).toBe("something_new");
    expect(mapSuppression({ id: "x", email: "suppressed-probe@m.example", reason: "manual" })).toMatchObject({ reason: "courier_probe", source: "courier" });
  });

  it("a row missing from two consecutive syncs is deleted; one miss keeps it; reappearing resets the count; a partial read counts no misses", async () => {
    cf.suppressions.push(cfSup({ email: "gone@example.org" }), cfSup({ email: "stays@example.org" }));
    await syncSuppressions(E);
    cf.suppressions = cf.suppressions.filter((s) => s.email !== "gone@example.org");
    const gone = async () => (await sups()).find((x) => x.address_norm === "gone@example.org");
    // Partial read: page 2 fails → what page 1 returned is upserted, nothing is a miss.
    for (let i = 0; i < SYNC_PER_PAGE; i++) cf.suppressions.push(cfSup({ email: `pad${i}@example.org` }));
    const origHandle = cf.handle;
    let n = 0;
    onCf(async (i, init) => { const u = String(i); if (u.includes("/email/sending/suppressions?") && u.includes("cursor=") && n++ === 0) return Response.json({ success: false, errors: [{ code: 1, message: "down" }], messages: [], result: null }, { status: 500 }); return origHandle(i, init); });
    let r = await syncSuppressions(E);
    expect(r).toMatchObject({ partial: true, deleted: 0, seen: SYNC_PER_PAGE });
    expect(await gone()).toMatchObject({ misses: 0 });
    onCf(cf.handle);
    // Full read: one miss.
    r = await syncSuppressions(E);
    expect(r).toMatchObject({ partial: false, deleted: 0, seen: SYNC_PER_PAGE + 1 });
    expect(await gone()).toMatchObject({ misses: 1 });
    expect((await sups()).find((x) => x.address_norm === "stays@example.org")).toMatchObject({ misses: 0 });
    // Back at Cloudflare: the count resets; gone again: one miss, kept.
    cf.suppressions.push(cfSup({ email: "gone@example.org" }));
    await syncSuppressions(E);
    expect(await gone()).toMatchObject({ misses: 0 });
    cf.suppressions = cf.suppressions.filter((s) => s.email !== "gone@example.org");
    await syncSuppressions(E);
    expect(await gone()).toMatchObject({ misses: 1 });
    // Second consecutive miss: deleted (its last upsert is older than a tombstone's life, as it is in production after two sync intervals).
    await E.DB.prepare("UPDATE suppressions SET synced_at = ?1 WHERE address_norm = 'gone@example.org'").bind(plusMs(nowIso(), -TOMBSTONE_MS - 1000)).run();
    r = await syncSuppressions(E);
    expect(r.deleted).toBe(1);
    expect(await gone()).toBeUndefined();
    expect(await count("suppressions")).toBe(SYNC_PER_PAGE + 1);
  });

  it("a full last page without a cursor is a partial read (an unrecognised cursor field must never empty the cache)", async () => {
    cf.suppressions.push(cfSup({ email: "keep@example.org" }));
    await syncSuppressions(E);
    cf.suppressions = [];
    for (let i = 0; i < SYNC_PER_PAGE; i++) cf.suppressions.push(cfSup({ email: `p${i}@example.org` }));
    const origHandle = cf.handle;
    onCf(async (i, init) => { const res = await origHandle(i, init); if (!String(i).includes("/email/sending/suppressions?")) return res; const j = await res.json() as any; j.result_info = { count: j.result.length, per_page: SYNC_PER_PAGE }; return Response.json(j); });
    const r = await syncSuppressions(E);
    expect(r).toMatchObject({ seen: SYNC_PER_PAGE, partial: true, deleted: 0 });
    expect((await sups()).find((x) => x.address_norm === "keep@example.org")).toMatchObject({ misses: 0 });
    onCf(cf.handle);
  });

  it("a sync that read Cloudflare before the owner removed an entry does not bring it back (tombstone), and the next sync sweeps the tombstone", async () => {
    cf.suppressions.push(cfSup({ email: "a@example.org" }), cfSup({ id: "cf_own", email: "own@example.org", reason: "manual", read_only: false }));
    await syncSuppressions(E);
    // Interleave: the sync's read completes, then the DELETE lands, then the sync's writes run.
    const origHandle = cf.handle;
    let deleted: Promise<any> | null = null;
    onCf(async (i, init) => { const res = await origHandle(i, init); if (String(i).includes("/email/sending/suppressions?") && !deleted) { deleted = dash("DELETE", "/api/suppressions/cf_own"); await deleted; } return res; });
    const r = await syncSuppressions(E);
    onCf(cf.handle);
    expect((await deleted!).body).toEqual({ ok: true });
    expect(r.seen).toBe(2);
    expect((await dash("GET", "/api/suppressions")).body.suppressions.map((x: any) => x.address)).toEqual(["a@example.org"]);
    expect((await dash("GET", "/api/suppressions")).body.total).toBe(1);
    expect(await count("suppressions", "address_norm = 'own@example.org' AND misses >= 2")).toBe(1); // the stale upsert skipped the tombstone, which outlives the run
    const { key } = await appWithKey();
    const sent = await call(key, msg({ to: ["own@example.org"] }));
    expect(sent.status).toBe(200); // not suppressed any more
    // A second stale reader (two syncs overlapped the removal, e.g. cron + "Refresh now") still finds the tombstone and skips it.
    await syncSuppressions(E);
    expect(await count("suppressions", "address_norm = 'own@example.org' AND misses >= 2")).toBe(1);
    expect((await dash("GET", "/api/suppressions")).body.total).toBe(1);
    // An hour later the sweep drops it.
    await E.DB.prepare("UPDATE suppressions SET synced_at = ?1 WHERE address_norm = 'own@example.org'").bind(plusMs(nowIso(), -TOMBSTONE_MS - 1000)).run();
    cf.suppressions = cf.suppressions.filter((x) => x.email !== "own@example.org");
    expect((await syncSuppressions(E)).deleted).toBe(1);
    expect(await count("suppressions", "address_norm = 'own@example.org'")).toBe(0);
    // Between the removal and the next sync the tombstone is invisible to the list and the pre-check.
    cf.suppressions.push(cfSup({ id: "cf_t", email: "t@example.org", reason: "manual", read_only: false }));
    await syncSuppressions(E);
    expect((await dash("DELETE", "/api/suppressions/cf_t")).body).toEqual({ ok: true });
    expect(await count("suppressions", "address_norm = 't@example.org' AND misses >= 2")).toBe(1);
    expect((await dash("GET", "/api/suppressions?address=t%40")).body.suppressions).toEqual([]);
    expect((await call(key, msg({ to: ["t@example.org"] }))).status).toBe(200);
    expect((await dash("DELETE", "/api/suppressions/cf_t")).status).toBe(404);
    // Adding the address again right after a removal revives the tombstone (the owner's write is unconditional).
    await dash("DELETE", `/api/suppressions/cf_a_example_org`).then((x) => expect(x.status).toBe(409)); // read-only
    expect((await dash("POST", "/api/suppressions", { address: "t@example.org" })).status).toBe(201);
    expect(await count("suppressions", "address_norm = 't@example.org' AND misses < 2")).toBe(1);
    expect((await call(key, msg({ to: ["t@example.org"], subject: "after the re-add" }))).status).toBe(422);
    expect(await live()).toBe(2);
  });

  it("an empty intermediate page with a cursor is not the end; an empty list over a non-empty cache is a partial read", async () => {
    for (let i = 0; i < 2 * SYNC_PER_PAGE + 5; i++) cf.suppressions.push(cfSup({ email: `e${i}@example.org` }));
    const origHandle = cf.handle;
    onCf(async (i, init) => {
      const res = await origHandle(i, init); const u = String(i);
      if (!u.includes("/email/sending/suppressions?")) return res;
      const j = await res.json() as any;
      // Cloudflare's bounded scan: the first page comes back empty but with a cursor pointing at the real start.
      if (!u.includes("cursor=")) { j.result = []; j.result_info = { count: 0, per_page: SYNC_PER_PAGE, next_cursor: "0" }; }
      return Response.json(j);
    });
    let r = await syncSuppressions(E);
    onCf(cf.handle);
    expect(r).toMatchObject({ seen: 2 * SYNC_PER_PAGE + 5, partial: false });
    expect(cf.calls.filter((c) => c.path.includes("/email/sending/suppressions")).length).toBe(4);
    // Everything gone from Cloudflare at once: unknown, not missing (the cache keeps its rows, nothing is counted).
    cf.suppressions = [];
    r = await syncSuppressions(E);
    expect(r).toMatchObject({ seen: 0, partial: true, deleted: 0 });
    expect(await count("suppressions", "misses > 0")).toBe(0);
    expect((await sync(E)).suppressions_partial).toBe(true);
  });

  it("production paging reads 1000 per page for 50 pages; past the cap the read is partial", async () => {
    expect(TUNING_DEFAULTS).toEqual({ perPage: 1000, maxPages: 50 });
    syncTuning.maxPages = 1;
    for (let i = 0; i < SYNC_PER_PAGE + 1; i++) cf.suppressions.push(cfSup({ email: `c${i}@example.org` }));
    expect(await syncSuppressions(E)).toMatchObject({ seen: SYNC_PER_PAGE, partial: true, deleted: 0 });
    expect((await sync(E)).suppressions_partial).toBe(true);
  });

  it("re-ensuring the probe suppression resets a miss (the sync and the probe agree on one row)", async () => {
    expect(await ensureProbeSuppression(E, "a.example.com")).toEqual({ created: true });
    await E.DB.prepare("UPDATE suppressions SET misses = 1, expires_at = '2020-01-01T00:00:00Z' WHERE address_norm = 'suppressed-probe@a.example.com'").run();
    expect(await ensureProbeSuppression(E, "a.example.com")).toEqual({ created: false });
    expect((await sups()).find((x) => x.address_norm === "suppressed-probe@a.example.com")).toMatchObject({ misses: 0, expires_at: null });
  });

  it("the sync job skips the suppression read on an exhausted lease", async () => {
    cf.suppressions.push(cfSup({ email: "a@example.org" }));
    const r = await sync(E, { ...lease(), stopAt: Date.now() - 1 });
    expect(r.suppressions).toBeNull();
    expect(cf.calls.some((c) => c.path.includes("/email/sending/suppressions"))).toBe(false);
    expect((await sync(E)).suppressions).toBe(1);
  });

  it("sync keeps last_hit_attempt_id and created_at across upserts; the first page's failure throws and changes nothing", async () => {
    cf.suppressions.push(cfSup({ email: "hit@example.org" }));
    await syncSuppressions(E);
    await E.DB.prepare("UPDATE suppressions SET last_hit_attempt_id = 'em_X', created_at = '2026-01-01T00:00:00.000Z'").run();
    cf.suppressions[0].expires_at = "2027-02-02T00:00:00Z";
    await syncSuppressions(E);
    expect((await sups())[0]).toMatchObject({ last_hit_attempt_id: "em_X", created_at: "2026-01-01T00:00:00.000Z", expires_at: "2027-02-02T00:00:00Z" });
    cf.fail(/\/email\/sending\/suppressions$/, 403, 10000, "forbidden", 1, "GET");
    await expect(syncSuppressions(E)).rejects.toThrow(/forbidden/);
    expect((await sups())[0]).toMatchObject({ misses: 0 });
    // The sync job reports it and keeps going; an auth failure marks the token.
    cf.fail(/\/email\/sending\/suppressions$/, 403, 10000, "forbidden", 1, "GET");
    const r = await sync(E);
    expect(r.suppressions).toBeNull();
    expect(r.errors.some((e) => e.startsWith("suppressions: Cloudflare API 403"))).toBe(true);
    expect(r.token_ok).toBe(false);
    expect(await sync(E)).toMatchObject({ suppressions: 1, token_ok: true });
  });
});

describe("suppressions: API", () => {
  it("GET lists the cache with filters (comma lists, address substring with escaping), total unfiltered, as_of from the last sync", async () => {
    cf.suppressions.push(cfSup({ email: "ana@example.com" }), cfSup({ email: "lee@example.org", reason: "complaint" }), cfSup({ email: "kim_x@example.co", reason: "soft_bounce", expires_at: "2027-01-01T00:00:00Z" }),
      cfSup({ email: "manual@example.net", reason: "manual", read_only: false }), cfSup({ email: "suppressed-probe@a.example.com", reason: "manual", read_only: false, note: "courier_probe" }));
    expect((await dash("GET", "/api/suppressions")).body).toEqual({ suppressions: [], total: 0, as_of: null });
    await dash("POST", "/api/suppressions/refresh");
    const all = await dash("GET", "/api/suppressions");
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(5);
    expect(all.body.as_of).toMatch(ISO);
    expect(all.body.suppressions).toHaveLength(5);
    const ana = all.body.suppressions.find((s: any) => s.address === "ana@example.com");
    expect(ana).toEqual({ id: "cf_ana_example_com", address: "ana@example.com", scope: "account", reason: "bounce_hard", source: "cloudflare", expires_at: null, last_hit: null, synced_at: expect.stringMatching(ISO), read_only: true });
    expect(all.body.suppressions.find((s: any) => s.address.startsWith("suppressed-probe@"))).toMatchObject({ reason: "courier_probe", source: "courier", probe: true, read_only: false });
    expect((await dash("GET", "/api/suppressions?reason=complaint,bounce_soft")).body.suppressions.map((s: any) => s.address).sort()).toEqual(["kim_x@example.co", "lee@example.org"]);
    expect((await dash("GET", "/api/suppressions?source=owner")).body.suppressions.map((s: any) => s.address)).toEqual(["manual@example.net"]);
    expect((await dash("GET", "/api/suppressions?scope=account&reason=manual")).body).toMatchObject({ total: 5 });
    expect((await dash("GET", "/api/suppressions?address=_x")).body.suppressions.map((s: any) => s.address)).toEqual(["kim_x@example.co"]); // `_` is literal, not a wildcard
    expect((await dash("GET", "/api/suppressions?address=%25")).body.suppressions).toEqual([]);
    expect((await dash("GET", "/api/suppressions?address=%5C")).body.suppressions).toEqual([]);
    expect((await dash("GET", `/api/suppressions?address=${encodeURIComponent("kim_x@example.co".padEnd(120, "z"))}`)).body.suppressions).toEqual([]); // longer than D1's 50-byte LIKE cap: still answers
    expect((await dash("GET", "/api/suppressions?address=kim_x%40example.co")).body.suppressions).toHaveLength(1);
    expect((await dash("GET", "/api/suppressions?address=EXAMPLE.ORG")).body.suppressions.map((s: any) => s.address)).toEqual(["lee@example.org"]);
  });

  it("POST adds at Cloudflare first, then the cache, with an audit row; 201 shape; 409 on a duplicate; 422 on a bad address; 502 when Cloudflare refuses", async () => {
    const r = await dash("POST", "/api/suppressions", { address: " Former.Customer@Example.NET " });
    expect(r.status).toBe(201);
    expect(r.body.suppression).toEqual({ id: expect.stringMatching(/^sup\d+$/), address: "former.customer@example.net", scope: "account", reason: "manual", source: "owner", expires_at: null, last_hit: null, synced_at: expect.stringMatching(ISO), read_only: false });
    const post = cf.calls.find((c) => c.method === "POST" && c.path.endsWith("/email/sending/suppressions"));
    expect(post?.body).toEqual({ email: "former.customer@example.net", scope: { type: "account" }, note: "added in Ownsend" });
    expect(await audit("suppression.add")).toMatchObject([{ actor: OWNER.sub, target: "former.customer@example.net", detail_json: expect.stringContaining('"scope":"account"') }]);
    expect(await sups()).toMatchObject([{ address_norm: "former.customer@example.net", scope: "account", reason: "manual", source: "owner", read_only: 0, cf_id: r.body.suppression.id }]);
    // Duplicate: from the cache, without a Cloudflare call.
    const before = cf.calls.length;
    const dup = await dash("POST", "/api/suppressions", { address: "FORMER.customer@example.net" });
    expect(dup.status).toBe(409); expect(dup.body.name).toBe("suppression_exists");
    expect(cf.calls.length).toBe(before);
    // Bad addresses.
    for (const bad of ["", "nope", "Ann <ann@example.org>", "a@b", "two@x.example, three@x.example", 5]) {
      const b = await dash("POST", "/api/suppressions", { address: bad });
      expect([b.status, b.body.name]).toEqual([422, "validation_error"]);
    }
    // Ownsend's probe pattern is not the owner's to add.
    expect((await dash("POST", "/api/suppressions", { address: "suppressed-probe@a.example.com" })).status).toBe(422);
    // Cloudflare refuses: 502 provider_error, nothing cached, no audit.
    cf.fail(/\/email\/sending\/suppressions$/, 500, 1, "down", 1, "POST");
    const bad = await dash("POST", "/api/suppressions", { address: "x@example.org" });
    expect(bad.status).toBe(502); expect(bad.body.name).toBe("provider_error");
    expect(await live()).toBe(1);
    expect(await audit("suppression.add")).toHaveLength(1);
    // Cloudflare already has it (cache stale): adopted into the cache, answered 409.
    cf.suppressions.push(cfSup({ email: "stale@example.org", reason: "complaint" }));
    const st = await dash("POST", "/api/suppressions", { address: "stale@example.org" });
    expect(st.status).toBe(409); expect(st.body.message).toMatch(/refreshed/);
    expect((await sups()).find((x) => x.address_norm === "stale@example.org")).toMatchObject({ reason: "complaint", read_only: 1 });
  });

  it("DELETE removes at Cloudflare and in the cache with an audit row; 404 unknown; 409 read_only; 409 for the probe; a 404 from Cloudflare is tolerated", async () => {
    cf.suppressions.push(cfSup({ id: "cf_ro", email: "ro@example.org" }), cfSup({ id: "cf_probe", email: "suppressed-probe@a.example.com", reason: "manual", read_only: false, note: "courier_probe" }));
    await dash("POST", "/api/suppressions/refresh");
    const added = (await dash("POST", "/api/suppressions", { address: "bye@example.org" })).body.suppression;
    expect(await live()).toBe(3);
    const ok = await dash("DELETE", `/api/suppressions/${added.id}`);
    expect(ok.body).toEqual({ ok: true });
    expect(cf.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/email/sending/suppressions/${added.id}`))).toBe(true);
    expect(cf.suppressions.some((s) => s.email === "bye@example.org")).toBe(false);
    expect(await live()).toBe(2);
    expect((await dash("GET", "/api/suppressions")).body.total).toBe(2);
    expect(await audit("suppression.remove")).toMatchObject([{ target: "bye@example.org" }]);
    expect((await dash("DELETE", "/api/suppressions/cf_nope")).status).toBe(404);
    expect((await dash("DELETE", `/api/suppressions/${added.id}`)).status).toBe(404); // gone already
    const ro = await dash("DELETE", "/api/suppressions/cf_ro");
    expect([ro.status, ro.body.name]).toEqual([409, "read_only"]);
    const pr = await dash("DELETE", "/api/suppressions/cf_probe");
    expect([pr.status, pr.body.name]).toEqual([409, "probe_address"]);
    expect(await live()).toBe(2);
    // the test address of a domain Ownsend no longer has is a leftover, said so in the list, and can be removed.
    cf.suppressions.push(cfSup({ id: "cf_left", email: "suppressed-probe@gone.example.com", reason: "manual", read_only: false, note: "courier_probe" }));
    await seedDomain("dom_gone", "removed.example.com");
    await E.DB.prepare("UPDATE domains SET removed_at = ?1 WHERE id = 'dom_gone'").bind(new Date().toISOString()).run();
    cf.suppressions.push(cfSup({ id: "cf_left2", email: "suppressed-probe@removed.example.com", reason: "manual", read_only: false, note: "courier_probe" }));
    await dash("POST", "/api/suppressions/refresh");
    const probes = (await dash("GET", "/api/suppressions?reason=courier_probe")).body.suppressions.map((x: any) => [x.address, x.probe ?? false, x.leftover ?? false]).sort();
    expect(probes).toEqual([["suppressed-probe@a.example.com", true, false], ["suppressed-probe@gone.example.com", true, true], ["suppressed-probe@removed.example.com", true, true]]);
    for (const id of ["cf_left", "cf_left2"]) expect((await dash("DELETE", `/api/suppressions/${id}`)).body, id).toEqual({ ok: true });
    expect(cf.suppressions.filter((x) => /^suppressed-probe@/.test(x.email)).map((x) => x.email)).toEqual(["suppressed-probe@a.example.com"]);
    expect((await dash("DELETE", "/api/suppressions/cf_probe")).status).toBe(409); // the live domain's entry is still protected
    expect(await live()).toBe(2);
    // The owner removed it in the Cloudflare dashboard meanwhile: Cloudflare says 404, the cache row still goes.
    const again = (await dash("POST", "/api/suppressions", { address: "twice@example.org" })).body.suppression;
    cf.suppressions = cf.suppressions.filter((s) => s.id !== again.id);
    expect((await dash("DELETE", `/api/suppressions/${again.id}`)).body).toEqual({ ok: true });
    expect(await count("suppressions", "address_norm = 'twice@example.org' AND misses < 2")).toBe(0);
    // Any other Cloudflare failure keeps the row.
    const keep = (await dash("POST", "/api/suppressions", { address: "keep@example.org" })).body.suppression;
    cf.fail(/\/email\/sending\/suppressions\/[^/]+$/, 500, 1, "down", 1, "DELETE");
    expect((await dash("DELETE", `/api/suppressions/${keep.id}`)).status).toBe(502);
    expect(await count("suppressions", "address_norm = 'keep@example.org' AND misses < 2")).toBe(1);
    // Mutations need the dashboard origin.
    expect((await dash("DELETE", `/api/suppressions/${keep.id}`, undefined, { origin: null })).status).toBe(403);
    expect((await dash("POST", "/api/suppressions", { address: "o@example.org" }, { origin: null })).status).toBe(403);
    expect((await dash("POST", "/api/suppressions/refresh", undefined, { origin: null })).status).toBe(403);
    // `local:` ids: a cache row without a Cloudflare id (none today, but the view promises one) is removable without a Cloudflare call; unknown → 404.
    expect((await dash("DELETE", "/api/suppressions/local:nobody@x.example|account")).status).toBe(404);
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, cf_id, read_only, synced_at, created_at) VALUES ('nocf@example.org', 'account', 'manual', 'owner', NULL, 0, ?1, ?1)").bind(nowIso()).run();
    const nocf = (await dash("GET", "/api/suppressions?address=nocf")).body.suppressions[0];
    expect(nocf.id).toBe("local:nocf@example.org|account");
    const dels = cf.calls.filter((c) => c.method === "DELETE").length;
    expect((await dash("DELETE", `/api/suppressions/${encodeURIComponent(nocf.id)}`)).body).toEqual({ ok: true });
    expect(cf.calls.filter((c) => c.method === "DELETE").length).toBe(dels);
    expect(await count("suppressions", "address_norm = 'nocf@example.org' AND misses < 2")).toBe(0);
    // A row that has a Cloudflare id is addressed by that id only; a `|` in the local part is kept with the address.
    expect((await dash("DELETE", `/api/suppressions/${encodeURIComponent("local:keep@example.org|account")}`)).status).toBe(404);
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, cf_id, read_only, synced_at, created_at) VALUES ('a|b@example.org', 'account', 'manual', 'owner', NULL, 0, ?1, ?1)").bind(nowIso()).run();
    expect((await dash("DELETE", `/api/suppressions/${encodeURIComponent("local:a|b@example.org|account")}`)).body).toEqual({ ok: true });
  });

  it("refresh answers {as_of, count} and 502 when Cloudflare is down", async () => {
    cf.suppressions.push(cfSup({ email: "a@example.org" }), cfSup({ email: "b@example.org" }));
    const r = await dash("POST", "/api/suppressions/refresh");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ as_of: expect.stringMatching(ISO), count: 2 });
    expect(await audit("suppression.refresh")).toMatchObject([{ actor: OWNER.sub, detail_json: JSON.stringify({ count: 2, deleted: 0, partial: false }) }]);
    cf.fail(/\/email\/sending\/suppressions$/, 503, 1, "down", 1, "GET");
    const bad = await dash("POST", "/api/suppressions/refresh");
    expect([bad.status, bad.body.name]).toEqual([502, "provider_error"]);
  });

  it("a send to a suppressed address stamps last_hit (shown as {id, at}); a sending-domain scope only applies to that domain", async () => {
    cf.suppressions.push(cfSup({ email: "ann@example.org" }), cfSup({ email: "bob@example.org", scope: { type: "sending_domain", value: "other.example" }, reason: "manual", read_only: false }),
      cfSup({ id: "cf_ann_other", email: "ann@example.org", scope: { type: "sending_domain", value: "other.example" }, reason: "manual", read_only: false }),
      cfSup({ id: "cf_ann_expired", email: "ann@example.org", scope: { type: "sending_domain", value: "a.example.com" }, reason: "soft_bounce", expires_at: "2020-01-01T00:00:00Z" }));
    await dash("POST", "/api/suppressions/refresh");
    const { key } = await appWithKey();
    const r = await call(key, msg({ to: ["ann@example.org", "bob@example.org", "cat@example.org"] }));
    expect(r.status).toBe(200);
    const recs = (await E.DB.prepare("SELECT address_norm, status FROM recipients WHERE attempt_id = ?1 ORDER BY address_norm").bind(r.body.id).all<any>()).results;
    expect(recs).toEqual([{ address_norm: "ann@example.org", status: "suppressed" }, { address_norm: "bob@example.org", status: "sent" }, { address_norm: "cat@example.org", status: "sent" }]);
    const list = (await dash("GET", "/api/suppressions")).body.suppressions;
    expect(list.find((s: any) => s.id === "cf_ann_example_org").last_hit).toEqual({ id: r.body.id, at: expect.stringMatching(ISO) });
    expect(list.find((s: any) => s.address === "bob@example.org")).toMatchObject({ scope: "other.example", last_hit: null });
    // Only the rows that actually suppressed the send are stamped: not ann's other-domain row, not her expired one.
    expect(list.find((s: any) => s.id === "cf_ann_other").last_hit).toBeNull();
    expect(list.find((s: any) => s.id === "cf_ann_expired").last_hit).toBeNull();
    // All suppressed → 422, no attempt, no stamp change.
    const all = await call(key, msg({ to: ["ann@example.org"] }));
    expect([all.status, all.body.name]).toEqual([422, "all_recipients_suppressed"]);
    expect((await sups()).find((x) => x.address_norm === "ann@example.org" && x.scope === "account").last_hit_attempt_id).toBe(r.body.id);
  });
});

// ---- retention -------------------------------------------------------------------------------------------------------

async function seedAttempt(id: string, createdAt: string, o: { body?: boolean; payload?: boolean; app?: string } = {}) {
  const app = o.app ?? "app_system";
  const body = o.body ? `bodies/${id}.json` : null;
  if (body) await E.R2.put(body, "{}");
  await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, state, body_r2_key, body_expires_at, created_at, updated_at) VALUES (?1, ?2, 'dom_a', 'x@a.example.com', 's', 1, 'sent', ?3, ?4, ?5, ?5)")
    .bind(id, app, body, body ? plusMs(createdAt, 7 * 86_400_000) : null, createdAt).run();
  await E.DB.prepare("INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, rank, created_at, updated_at) VALUES (?1, ?2, 'r@example.org', 'r@example.org', 'to', 'sent', 0, 1, ?3, ?3)").bind(`rc_${id}`, id, createdAt).run();
  await E.DB.prepare("INSERT INTO events (id, type, event_at, received_at, attempt_id, recipient_id) VALUES (?1, 'email.sent', ?2, ?2, ?3, ?4)").bind(`ev_${id}`, createdAt, id, `rc_${id}`).run();
  await E.DB.prepare("INSERT INTO idem (app_id, key, fingerprint, attempt_id, state, expires_at, created_at) VALUES (?1, ?2, 'fp', ?3, 'done', ?4, ?5)").bind(app, `k:${id}`, id, plusMs(createdAt, 100 * 86_400_000), createdAt).run();
  const pk = o.payload ? `payloads/${id}.json` : null;
  if (pk) await E.R2.put(pk, "{}");
  await E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, payload_json, payload_r2_key, endpoint_url, state, attempts, deadline_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'email.sent', ?4, ?5, ?6, 'https://h.example/x', 'delivered', 1, ?7, ?7, ?7)")
    .bind(`dl_${id}`, app, `evt_${id}`, id, pk ? null : "{}", pk, createdAt).run();
}
async function seedInbound(id: string, expiresAt: string | null, objects = true) {
  if (objects) { await E.R2.put(`inbound/${id}.eml`, "raw"); await E.R2.put(`inbound/${id}.json`, "{}"); await E.R2.put(`inbound/${id}/att/0`, "a"); await E.R2.put(`inbound/${id}/att/1`, "b"); }
  await E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, size_bytes, raw_r2_key, parsed_r2_key, expires_at, created_at, updated_at) VALUES (?1, 'dom_a', 'done', 'f@x.example', 't@a.example.com', 10, ?2, ?3, ?4, ?5, ?5)")
    .bind(id, objects ? `inbound/${id}.eml` : null, objects ? `inbound/${id}.json` : null, expiresAt, nowIso()).run();
}
const r2Has = async (key: string) => !!(await E.R2.head(key));

describe("a replay keeps the payload it shares with the delivery it replays", () => {
  const dl = (id: string, createdAt: string, replayOf = "") => E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, payload_json, payload_r2_key, endpoint_url, state, attempts, deadline_at, replay_of, created_at, updated_at) VALUES (?1, 'app_x', 'evt_shared', 'inbound.received', 'in_kept', NULL, 'payloads/shared.json', 'https://h.example/x', 'delivered', 1, ?2, ?3, ?2, ?2)").bind(id, createdAt, replayOf).run();
  it("the old delivery goes at the daily run, the object stays while the replay does, and goes with it", async () => {
    await E.R2.put("payloads/shared.json", "{\"text\":\"body\"}");
    await dl("dl_orig", plusMs(nowIso(), -100 * 86_400_000));
    await dl("dl_replay", nowIso(), "dl_orig");
    let r = await retention(E);
    expect(r.tables.deliveries).toMatchObject({ deleted: 1, objects: 0, done: true });
    expect((await E.DB.prepare("SELECT id FROM deliveries WHERE subject_id = 'in_kept'").all<any>()).results.map((x) => x.id)).toEqual(["dl_replay"]);
    expect(await r2Has("payloads/shared.json")).toBe(true);
    // The replay ages out too: the last row pointing at the object takes it along.
    await E.DB.prepare("UPDATE deliveries SET created_at = ?1 WHERE id = 'dl_replay'").bind(plusMs(nowIso(), -100 * 86_400_000)).run();
    r = await retention(E);
    expect(r.tables.deliveries).toMatchObject({ deleted: 1, objects: 1, done: true });
    expect(await r2Has("payloads/shared.json")).toBe(false);
    // Two old rows sharing one object, swept together: one object, both rows.
    await E.R2.put("payloads/shared.json", "{}");
    await dl("dl_a", plusMs(nowIso(), -100 * 86_400_000)); await dl("dl_b", plusMs(nowIso(), -99 * 86_400_000), "dl_a");
    r = await retention(E);
    expect(r.tables.deliveries).toMatchObject({ deleted: 2, objects: 1, done: true });
    expect(await r2Has("payloads/shared.json")).toBe(false);
  });
});

describe("retention (rule 13)", () => {
  it("sweeps every table by its predicate, objects before rows, children before attempts, and keeps what is still inside retention", async () => {
    const now = nowIso();
    const old = (days: number) => plusMs(now, -days * 86_400_000);
    // Attempts: one past metadata retention (90 d) with a body object and an R2 payload, one fresh with an expired body object only.
    await seedAttempt("em_old", old(91), { body: true, payload: true });
    await seedAttempt("em_fresh", old(1), { body: true });
    await E.DB.prepare("UPDATE attempts SET body_expires_at = ?1 WHERE id = 'em_fresh'").bind(plusMs(now, -60_000)).run();
    await seedAttempt("em_keep", old(2));
    // Orphan events, inbound, inbound_seen, idem, rejections, bursts, budgets, dead letters, alerts, audit: one old, one fresh each.
    await E.DB.prepare("INSERT INTO events (id, type, event_at, received_at) VALUES ('ev_orphan_old', 'email.sent', ?1, ?1), ('ev_orphan_new', 'email.sent', ?2, ?2)").bind(old(91), old(1)).run();
    await seedInbound("in_old", plusMs(now, -1000)); await seedInbound("in_new", plusMs(now, 86_400_000)); await seedInbound("in_noexp", null, false);
    await E.DB.prepare("INSERT INTO inbound_seen (dedup_key, inbound_id, hits, expires_at) VALUES ('k_old', 'in_old', 1, ?1), ('k_new', 'in_new', 1, ?2)").bind(plusMs(now, -1), plusMs(now, 86_400_000)).run();
    await E.DB.prepare("INSERT INTO idem (app_id, key, fingerprint, state, expires_at, created_at) VALUES ('app_system', 'k:old', 'f', 'done', ?1, ?1), ('app_system', 'k:new', 'f', 'done', ?2, ?2)").bind(plusMs(now, -1), plusMs(now, 3_600_000)).run();
    await E.DB.prepare("INSERT INTO rejections (id, reason, request_ip, created_at) VALUES ('rj_old', 'x', '1.1.1.1', ?1), ('rj_new', 'x', '1.1.1.1', ?2)").bind(old(FIXED_DAYS.rejections + 1), old(FIXED_DAYS.rejections - 1)).run();
    await E.DB.prepare("INSERT INTO bursts (app_id, minute, used) VALUES ('app_system', ?1, 1), ('app_system', ?2, 1)").bind(old(2).slice(0, 16), now.slice(0, 16)).run();
    await E.DB.prepare("INSERT INTO budgets (app_id, day, limit_recipients, used) VALUES ('app_system', ?1, 10, 1), ('app_system', ?2, 10, 1)").bind(old(36).slice(0, 10), now.slice(0, 10)).run();
    await E.DB.prepare("INSERT INTO dead_letters (id, queue, body_json, error, received_at) VALUES ('dl_old', 'q', '{}', 'e', ?1), ('dl_new', 'q', '{}', 'e', ?2)").bind(old(31), old(29)).run();
    await E.DB.prepare("INSERT INTO alerts (id, kind, scope, state, opened_at, resolved_at) VALUES ('al_res_old', 'db_size', 'db', 'resolved', ?1, ?1), ('al_res_new', 'db_size', 'db2', 'resolved', ?2, ?2), ('al_open_old', 'db_size', 'db3', 'open', ?1, NULL)").bind(old(91), old(89)).run();
    await E.DB.prepare("INSERT INTO audit (id, actor, action, created_at) VALUES ('au_old', 'a', 'x', ?1), ('au_new', 'a', 'x', ?2)").bind(old(366), old(364)).run();
    // Deliveries not under an attempt (inbound subjects): one old with an R2 payload, one fresh.
    await E.R2.put("payloads/in_old.json", "{}");
    await E.DB.prepare("INSERT INTO deliveries (id, app_id, event_id, event_type, subject_id, payload_json, payload_r2_key, endpoint_url, state, attempts, deadline_at, created_at, updated_at) VALUES ('dl_in_old', 'app_system', 'evt_in_old', 'inbound.received', 'in_x', NULL, 'payloads/in_old.json', 'https://h.example/x', 'dead', 7, ?1, ?1, ?1), ('dl_in_new', 'app_system', 'evt_in_new', 'inbound.received', 'in_y', '{}', NULL, 'https://h.example/x', 'delivered', 1, ?2, ?2, ?2)").bind(old(91), old(1)).run();
    // An expired inbound row whose keys were never written (crash before the D1 write) but whose objects exist: swept by prefix.
    await E.R2.put("inbound/in_nokeys.eml", "raw"); await E.R2.put("inbound/in_nokeys/att/0", "a");
    await seedInbound("in_nokeys", plusMs(now, -500), false);

    const r = await retention(E, lease());
    expect(r.ok).toBe(true);
    expect(Object.fromEntries(Object.entries(r.tables).map(([k, t]) => [k, [t.deleted, t.objects, t.done]]))).toEqual({
      bodies: [0, 2, true], inbound: [2, 6, true], inbound_seen: [1, 0, true], idem: [1, 0, true], rejections: [1, 0, true], scheduled_attachments: [0, 0, true], bursts: [1, 0, true], budgets: [1, 0, true], dead_letters: [1, 0, true],
      alerts: [1, 0, true], audit: [1, 0, true], attempts: [1, 1, true], events_orphans: [1, 0, true], deliveries: [1, 1, true],
    });
    // Attempts: the old one and all its children are gone (its body went in the bodies sweep, its payload here); the fresh one keeps its row, lost its expired body object and key, keeps body_expires_at.
    expect(await count("attempts")).toBe(2);
    expect(await count("recipients", "attempt_id = 'em_old'")).toBe(0);
    expect(await count("events", "attempt_id = 'em_old'")).toBe(0);
    expect(await count("deliveries", "subject_id = 'em_old'")).toBe(0);
    expect(await count("idem", "attempt_id = 'em_old'")).toBe(0);
    expect(await r2Has("bodies/em_old.json")).toBe(false); expect(await r2Has("payloads/em_old.json")).toBe(false);
    expect(await r2Has("bodies/em_fresh.json")).toBe(false);
    expect(await E.DB.prepare("SELECT body_r2_key, body_expires_at FROM attempts WHERE id = 'em_fresh'").first()).toEqual({ body_r2_key: null, body_expires_at: expect.stringMatching(ISO) });
    expect((await dash("GET", "/api/emails/em_fresh")).body.body).toMatchObject({ state: "expired" });
    expect(await count("recipients", "attempt_id = 'em_keep'")).toBe(1);
    // Inbound: every object under the prefix and the row; the fresh one and the row without expiry stay.
    for (const k of ["inbound/in_old.eml", "inbound/in_old.json", "inbound/in_old/att/0", "inbound/in_old/att/1"]) expect(await r2Has(k)).toBe(false);
    for (const k of ["inbound/in_new.eml", "inbound/in_new/att/1"]) expect(await r2Has(k)).toBe(true);
    expect((await E.DB.prepare("SELECT id FROM inbound ORDER BY id").all<any>()).results.map((x) => x.id)).toEqual(["in_new", "in_noexp"]);
    expect(await r2Has("inbound/in_nokeys.eml")).toBe(false); expect(await r2Has("inbound/in_nokeys/att/0")).toBe(false);
    expect(await r2Has("payloads/in_old.json")).toBe(false);
    expect((await E.DB.prepare("SELECT id FROM deliveries WHERE subject_id IN ('in_x', 'in_y')").all<any>()).results.map((x) => x.id)).toEqual(["dl_in_new"]);
    expect((await E.DB.prepare("SELECT dedup_key FROM inbound_seen").all<any>()).results.map((x) => x.dedup_key)).toEqual(["k_new"]);
    expect(await count("idem", "key = 'k:old'")).toBe(0); expect(await count("idem", "key = 'k:new'")).toBe(1);
    expect(await count("rejections")).toBe(1); expect(await count("bursts")).toBe(1); expect(await count("budgets")).toBe(1); expect(await count("dead_letters")).toBe(1);
    expect((await E.DB.prepare("SELECT id FROM alerts ORDER BY id").all<any>()).results.map((x) => x.id)).toEqual(["al_open_old", "al_res_new"]); // open alerts are never swept
    expect(await count("audit", "id = 'au_old'")).toBe(0); expect(await count("audit", "id = 'au_new'")).toBe(1);
    expect(await count("events", "id = 'ev_orphan_old'")).toBe(0); expect(await count("events", "id = 'ev_orphan_new'")).toBe(1);
    // A second run finds nothing.
    const again = await retention(E, lease());
    expect(Object.values(again.tables).every((t) => t.deleted === 0 && t.objects === 0 && t.done)).toBe(true);
  });

  it("shortening retention_metadata_days in settings takes effect at the next run", async () => {
    await seedAttempt("em_30", plusMs(nowIso(), -31 * 86_400_000));
    expect((await retention(E)).tables.attempts.deleted).toBe(0);
    await E.DB.prepare("UPDATE settings SET retention_metadata_days = 30 WHERE id = 1").run();
    expect((await retention(E)).tables.attempts.deleted).toBe(1);
  });

  it("the object sweeps loop past 100 rows and 90-id chunks, and stop at the clock after one round", async () => {
    const old = plusMs(nowIso(), -91 * 86_400_000);
    const stmts = [];
    for (let i = 0; i < 250; i++) {
      stmts.push(E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, state, body_r2_key, body_expires_at, created_at, updated_at) VALUES (?1, 'app_system', 'dom_a', 'x@a.example.com', 's', 1, 'sent', ?2, ?3, ?3, ?3)").bind(`em_${i}`, `bodies/em_${i}.json`, old));
      stmts.push(E.DB.prepare("INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, rank, created_at, updated_at) VALUES (?1, ?2, 'r@example.org', 'r@example.org', 'to', 'sent', 0, 1, ?3, ?3)").bind(`rc_${i}`, `em_${i}`, old));
    }
    for (let i = 0; i < stmts.length; i += 100) await E.DB.batch(stmts.slice(i, i + 100));
    for (let i = 0; i < 250; i++) await E.R2.put(`bodies/em_${i}.json`, "{}");
    // Clock already past: exactly one round of 100 per sweep.
    const stopped = await retention(E, { name: "retention", token: "t", until: "", stopAt: Date.now() + 1 });
    expect(stopped.tables.bodies).toEqual({ deleted: 0, objects: 100, done: false });
    expect(await count("attempts", "body_r2_key IS NULL")).toBe(100);
    const rest = await retention(E, lease());
    expect(rest.tables.bodies).toEqual({ deleted: 0, objects: 150, done: true });
    expect(rest.tables.attempts).toEqual({ deleted: 250, objects: 0, done: true });
    expect(await count("attempts")).toBe(0); expect(await count("recipients")).toBe(0);
    expect(await r2Has("bodies/em_249.json")).toBe(false);
  });

  it("the generic sweep loops in batches of 500 until the table is clean, and stops at the clock", async () => {
    const old = plusMs(nowIso(), -10 * 86_400_000);
    const stmts = [];
    for (let i = 0; i < SWEEP_BATCH * 2 + 7; i++) stmts.push(E.DB.prepare("INSERT INTO rejections (id, reason, request_ip, created_at) VALUES (?1, 'x', '1.1.1.1', ?2)").bind(`rj_${i}`, old));
    for (let i = 0; i < stmts.length; i += 100) await E.DB.batch(stmts.slice(i, i + 100));
    // A clock already past: one batch, not done.
    const stopped = await sweep(E, "rejections", "created_at < ?1", [nowIso()], { stopAt: Date.now() - 1 });
    expect(stopped).toEqual({ deleted: SWEEP_BATCH, objects: 0, done: false });
    const rest = await sweep(E, "rejections", "created_at < ?1", [nowIso()], { stopAt: Date.now() + 60_000 });
    expect(rest).toEqual({ deleted: SWEEP_BATCH + 7, objects: 0, done: true });
    expect(await count("rejections")).toBe(0);
  });

  it("an exhausted lease records every remaining table as not done; the runner stores the report and throws on a table error; a storage failure leaves rows for the next run", async () => {
    await seedAttempt("em_old", plusMs(nowIso(), -91 * 86_400_000), { body: true });
    const r = await retention(E, { name: "retention", token: "t", until: "", stopAt: Date.now() - 1 });
    expect(r.ok).toBe(false);
    expect(Object.values(r.tables).every((t) => t.error === "lease exhausted")).toBe(true);
    expect(await count("attempts")).toBe(1);
    // R2 down: bodies and attempts (which delete body objects) fail and keep their rows; the other tables still run.
    const spy = vi.spyOn(E.R2, "delete").mockRejectedValue(new Error("R2 unavailable"));
    await E.DB.prepare("INSERT INTO rejections (id, reason, request_ip, created_at) VALUES ('rj_old', 'x', '1.1.1.1', ?1)").bind(plusMs(nowIso(), -8 * 86_400_000)).run();
    await expect(RUNNERS.retention(E, lease())).rejects.toThrow(/attempts: R2 unavailable/);
    const cur = JSON.parse((await E.DB.prepare("SELECT cursor_json FROM jobs WHERE name = 'retention'").first<any>()).cursor_json);
    expect(cur.ok).toBe(false);
    expect(cur.tables.attempts).toMatchObject({ done: false, error: "R2 unavailable" });
    expect(cur.tables.bodies).toMatchObject({ done: false, error: "R2 unavailable" });
    expect(cur.tables.rejections).toEqual({ deleted: 1, objects: 0, done: true });
    expect(await count("attempts")).toBe(1);
    expect((await E.DB.prepare("SELECT body_r2_key FROM attempts WHERE id = 'em_old'").first<any>()).body_r2_key).toBe("bodies/em_old.json"); // the key stays while the object does
    expect(await r2Has("bodies/em_old.json")).toBe(true);
    spy.mockRestore();
    await RUNNERS.retention(E, lease());
    expect(await count("attempts")).toBe(0);
    expect(await r2Has("bodies/em_old.json")).toBe(false);
    expect(JSON.parse((await E.DB.prepare("SELECT cursor_json FROM jobs WHERE name = 'retention'").first<any>()).cursor_json).ok).toBe(true);
  });
});

// ---- alert notices and the bounce-rate alert -------------------------------------------------------------------------

const alertRows = () => E.DB.prepare("SELECT * FROM alerts ORDER BY opened_at, id").all<any>().then((r) => r.results);
const sentMails = () => calls.filter((c) => /\/email\/sending\/send$/.test(new URL(c.url).pathname)).map((c) => c.body);
async function systemReady() { await systemGrantsSync(E); await E.DB.prepare("UPDATE settings SET alert_to = 'alerts@example.net' WHERE id = 1").run(); }

describe("alert notices", () => {
  it("an opened alert sends one notice through the system app (idempotent, logged), a resolved one a recovery notice; nothing twice", async () => {
    await systemReady();
    expect(await systemSender(E)).toBe("courier@a.example.com");
    await openAlert(E, "domain_failed", "dom_a", { domain: "a.example.com", failed_stage: "dns_ready", error: "DNS not ready" });
    let r = await sendAlertNotices(E, "courier.example.com");
    expect(r).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    const mails = sentMails();
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ from: { address: "courier@a.example.com", name: "Ownsend" }, to: [{ address: "alerts@example.net" }], subject: "[Ownsend] a.example.com: adding it stopped at “Verify DNS”: DNS not ready" });
    expect(mails[0].text).toContain("https://courier.example.com/app/domains/dom_a");
    expect(mails[0].text).toContain("Kind: domain_failed");
    const [al] = await alertRows();
    expect(al.last_notified_at).toMatch(ISO); expect(al.recovery_notified_at).toBeNull();
    // On the normal path: an attempt of the system app with the idempotency claim.
    const att = await E.DB.prepare("SELECT app_id, key_id, from_addr, state, idem_key FROM attempts").first<any>();
    expect(att).toEqual({ app_id: "app_system", key_id: null, from_addr: "courier@a.example.com", state: "sent", idem_key: expect.stringMatching(new RegExp(`^alert:${al.id}:open:\\d{4}-\\d{2}-\\d{2}T\\d{2}$`)) });
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    expect(sentMails()).toHaveLength(1);
    // A crash before the stamp: the retry in the same hour replays the idempotent send, no second mail; even when the detail changed meanwhile (409 on the key = already sent).
    const bucket = att.idem_key.split(":").pop()!;
    await E.DB.prepare("UPDATE alerts SET last_notified_at = NULL WHERE id = ?1").bind(al.id).run();
    expect(await sendAlertNotices(E, "courier.example.com", `${bucket}`)).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    expect(sentMails()).toHaveLength(1);
    expect((await alertRows())[0].last_notified_at).toMatch(ISO);
    await E.DB.prepare("UPDATE alerts SET last_notified_at = NULL WHERE id = ?1").bind(al.id).run();
    await openAlert(E, "domain_failed", "dom_a", { domain: "a.example.com", failed_stage: "dns_ready", error: "DNS still not ready" });
    expect(await sendAlertNotices(E, "courier.example.com", `${bucket}`)).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    expect(sentMails()).toHaveLength(1);
    expect((await alertRows())[0].last_notified_at).toMatch(ISO);
    // Resolve → one recovery notice.
    await resolveAlert(E, "domain_failed", "dom_a");
    r = await sendAlertNotices(E);
    expect(r).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    expect(sentMails()[1]).toMatchObject({ subject: expect.stringMatching(/^\[Ownsend\] Resolved: a\.example\.com/) });
    expect(sentMails()[1].text).toContain("Resolved:");
    expect((await alertRows())[0].recovery_notified_at).toMatch(ISO);
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    expect(await count("attempts")).toBe(2);
    // The key taken by a *refused* earlier attempt is not "sent": a 5xx refusal leaves the row for the next hour, even when the detail changed since.
    cfPlan({ status: 400, errors: [{ code: 1000, message: "boom" }] }); // an unmapped 4xx from Cloudflare is a 502 provider_error for the caller
    await openAlert(E, "db_size", "db-x", { size: "7 GB" });
    r = await sendAlertNotices(E, "courier.example.com", `${bucket}`);
    expect(r.sent).toBe(0); expect(r.errors).toEqual([expect.stringMatching(/502 provider_error/)]);
    resetFake();
    await E.DB.prepare("UPDATE alerts SET detail_json = ?1 WHERE scope = 'db-x'").bind(JSON.stringify({ size: "7.5 GB" })).run();
    r = await sendAlertNotices(E, "courier.example.com", `${bucket}`);
    expect(r.sent).toBe(0); expect(r.errors).toEqual([expect.stringMatching(/502 notice_refused_earlier/)]);
    expect((await alertRows()).find((x) => x.scope === "db-x").last_notified_at).toBeNull();
    expect(await sendAlertNotices(E, "courier.example.com", "2027-01-01T00")).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
      });

  it("cooldown per (kind, scope): a re-open within alert_cooldown_hours is held (no mail, no recovery later); another scope is not; after the cooldown it mails again", async () => {
    await systemReady();
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "x" });
    await sendAlertNotices(E);
    await resolveAlert(E, "events_silent", "dom_a");
    await sendAlertNotices(E);
    expect(sentMails()).toHaveLength(2);
    const first = (await alertRows())[0];
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "y" });
    await openAlert(E, "events_silent", "dom_b", { domain: "b.example.com", last_send_at: "y" });
    await openAlert(E, "forward_failed", "dom_a", { domain: "a.example.com", error: "z" }); // same scope, other kind: not held
    let r = await sendAlertNotices(E);
    expect(r).toMatchObject({ sent: 2, held: 1 });
    expect(sentMails()).toHaveLength(4);
    expect(sentMails().map((m) => m.subject).slice(2).sort()).toEqual(["[Ownsend] a.example.com: forwarding failed: z", "[Ownsend] b.example.com: no delivery events from Cloudflare since the send at y"]);
    await resolveAlert(E, "forward_failed", "dom_a"); await sendAlertNotices(E);
    const rows = await alertRows();
    const held = rows.find((x) => x.scope === "dom_a" && x.state === "open");
    expect(held.last_notified_at).toBe(first.last_notified_at);
    expect(held.recovery_notified_at).toMatch(ISO);
    await resolveAlert(E, "events_silent", "dom_a");
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    expect(sentMails()).toHaveLength(5);
    // Cooldown over: the next re-open mails.
    await E.DB.prepare("UPDATE alerts SET last_notified_at = ?1 WHERE scope = 'dom_a'").bind(plusMs(nowIso(), -7 * 3_600_000)).run();
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com" });
    r = await sendAlertNotices(E);
    expect(r).toMatchObject({ sent: 1, held: 0 });
    // Cooldown 0 disables holding.
    await E.DB.prepare("UPDATE settings SET alert_cooldown_hours = 0 WHERE id = 1").run();
    await resolveAlert(E, "events_silent", "dom_a"); await sendAlertNotices(E);
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com" });
    expect(await sendAlertNotices(E)).toMatchObject({ sent: 1, held: 0 });
  });

  it("without an owner address or a sendable domain nothing is sent and the alert waits; resolved-before-notified is skipped silently; a refused send is reported and retried", async () => {
    await openAlert(E, "token_failed", "token", { error: "403" });
    let r = await sendAlertNotices(E);
    expect(r.sent).toBe(0);
    expect(r).toMatchObject({ errors: [], waiting: "no sendable domain for the system app" }); // waiting, not failing: a fresh install's sync stays green
    expect(sentMails()).toHaveLength(0);
    await systemGrantsSync(E);
    await E.DB.prepare("UPDATE settings SET alert_to = NULL, owner_email = NULL WHERE id = 1").run();
    r = await sendAlertNotices(E);
    expect(r).toMatchObject({ errors: [], waiting: "no owner address (alert_to or owner_email)" });
    await E.DB.prepare("UPDATE settings SET owner_email = ?1 WHERE id = 1").bind(OWNER.email).run();
    // Cloudflare refuses the send: reported, not stamped; the same hour replays the refusal (502), the next hour tries fresh.
    cfPlan({ status: 400, errors: [{ code: 1000, message: "boom" }] });
    r = await sendAlertNotices(E, undefined, "2026-12-06T10");
    expect(r.sent).toBe(0); expect(r.errors).toHaveLength(1); expect(r.errors[0]).toMatch(/^al_.* 502 provider_error/);
    expect((await alertRows())[0].last_notified_at).toBeNull();
    resetFake();
    r = await sendAlertNotices(E, undefined, "2026-12-06T10");
    expect(r.sent).toBe(0); expect(r.errors[0]).toMatch(/502 provider_error/); // the replay of the failed attempt
    expect(sentMails()).toHaveLength(0);
    r = await sendAlertNotices(E, undefined, "2026-12-06T11");
    expect(r).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    expect(sentMails()[0].to).toEqual([{ address: OWNER.email }]);
    expect(sentMails()[0].subject).toBe("[Ownsend] Cloudflare refused the API token: 403");
    // Opened and resolved between two runs: no mail at all.
    await openAlert(E, "db_size", "db", { size: "7.1 GB" }); await resolveAlert(E, "db_size", "db");
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 1, errors: [] });
    expect(sentMails()).toHaveLength(1);
    // A refusal by configuration (here: the owner's address itself suppressed) is reported once and the row stamped, so it never blocks later alerts.
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, cf_id, read_only, synced_at, created_at) VALUES (?1, 'account', 'manual', 'owner', 'cf_o', 0, ?2, ?2)").bind(OWNER.email, nowIso()).run();
    await openAlert(E, "events_silent", "dom_a", { domain: "a.example.com", last_send_at: "x" });
    r = await sendAlertNotices(E);
    expect(r.sent).toBe(0); expect(r.errors).toEqual([expect.stringMatching(/422 all_recipients_suppressed/)]);
    expect((await alertRows()).find((x) => x.kind === "events_silent").last_notified_at).toMatch(ISO);
    expect(await sendAlertNotices(E)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    await E.DB.prepare("DELETE FROM suppressions WHERE cf_id = 'cf_o'").run();
    // A detail with line breaks and control characters still makes a one-line subject.
    await openAlert(E, "forward_failed", "dom_a", { domain: "a.example.com", error: "line one\r\nline two\u0007" });
    expect(await sendAlertNotices(E)).toMatchObject({ sent: 1 });
    expect(sentMails().at(-1).subject).toBe("[Ownsend] a.example.com: forwarding failed: line one line two");
    // The lease's cut-off stops the loop before any send.
    await openAlert(E, "db_size", "db-lease", { size: "x" });
    expect(await sendAlertNotices(E, undefined, undefined, Date.now() - 1)).toEqual({ sent: 0, held: 0, skipped: 0, errors: [] });
    expect(await sendAlertNotices(E)).toMatchObject({ sent: 1 });
    // A 202 unknown (no answer from Cloudflare) counts as sent: nothing can tell.
    cfPlan({ throw: true });
    await openAlert(E, "db_size", "db-unknown", { size: "x" });
    expect(await sendAlertNotices(E)).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    expect((await alertRows()).find((x) => x.scope === "db-unknown").last_notified_at).toMatch(ISO);
    resetFake();
    // The kill switch does not stop alert mail (system app).
    await E.DB.prepare("UPDATE settings SET kill_switch = 1 WHERE id = 1").run();
    await openAlert(E, "db_size", "db", { size: "7.2 GB" });
    expect(await sendAlertNotices(E)).toMatchObject({ sent: 1 });
  });

  it("the sync runner sends notices after moving alerts and records them in cursor_json", async () => {
    await systemReady();
    await openAlert(E, "db_size", "db", { size: "7.5 GB" });
    await RUNNERS.sync(E, lease());
    const cur = JSON.parse((await E.DB.prepare("SELECT cursor_json FROM jobs WHERE name = 'sync'").first<any>()).cursor_json);
    expect(cur.notices).toEqual({ sent: 1, held: 0, skipped: 0, errors: [] });
    expect(sentMails()).toHaveLength(1);
    // A notice error surfaces as the job's last_error.
    await E.DB.prepare("UPDATE settings SET alert_to = 'nobody@a.example.com' WHERE id = 1").run();
    await E.DB.prepare("INSERT INTO suppressions (address_norm, scope, reason, source, cf_id, read_only, synced_at, created_at) VALUES ('nobody@a.example.com', 'account', 'manual', 'owner', 'cf_n', 0, ?1, ?1)").bind(nowIso()).run();
    cf.suppressions.push(cfSup({ id: "cf_n", email: "nobody@a.example.com", reason: "manual", read_only: false }));
    await openAlert(E, "db_size", "db2", { size: "8 GB" });
    await expect(RUNNERS.sync(E, lease())).rejects.toThrow(/notices: al_.* 422 all_recipients_suppressed/);
  });

  it("the scheduled sync records a notice refusal in the job's last_error", async () => {
    await systemGrantsSync(E);
    await E.DB.prepare("UPDATE settings SET alert_to = 'nobody@a.example.com' WHERE id = 1").run();
    cf.suppressions.push(cfSup({ id: "cf_n", email: "nobody@a.example.com", reason: "manual", read_only: false }));
    await openAlert(E, "db_size", "db3", { size: "8 GB" });
    const { scheduled } = await import("../src/jobs/scheduled");
    const pending: Promise<unknown>[] = [];
    await scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now(), noRetry() {} } as unknown as ScheduledController, E, { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
    await Promise.all(pending);
    const job = await E.DB.prepare("SELECT last_error, lease_until FROM jobs WHERE name = 'sync'").first<any>();
    expect(job.last_error).toMatch(/notices: al_.* 422 all_recipients_suppressed/);
    expect(job.lease_until).toBeNull();
  });
});

describe("system app on the public API", () => {
  it("a key row planted for the system app is refused as invalid_api_key: only notices and probes carry the system identity", async () => {
    const { systemKey } = await import("./send");
    const k = await systemKey();
    const r = await call(k, msg({ from: "courier@a.example.com" }));
    expect([r.status, r.body.name]).toEqual([401, "invalid_api_key"]);
  });
});

describe("bounce-rate alert", () => {
  const ageWindow = async () => { const t = plusMs(nowIso(), -2 * 3_600_000); await E.DB.prepare("UPDATE attempts SET created_at = ?1").bind(t).run(); await E.DB.prepare("UPDATE recipients SET created_at = ?1").bind(t).run(); };
  async function seedRecipients(appId: string, n: number, bounced: number, ago = 60_000) {
    const at = plusMs(nowIso(), -ago);
    const aid = newId("em");
    await E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, state, created_at, updated_at) VALUES (?1, ?2, 'dom_a', 'x@a.example.com', 's', ?3, 'sent', ?4, ?4)").bind(aid, appId, n, at).run();
    const stmts = [];
    for (let i = 0; i < n; i++) stmts.push(E.DB.prepare("INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, rank, created_at, updated_at) VALUES (?1, ?2, ?3, ?3, 'to', ?4, 1, 6, ?5, ?5)").bind(newId("rc"), aid, `r${i}@example.org`, i < bounced ? (i % 2 ? "bounced_soft" : "bounced_hard") : "delivered", at));
    for (let i = 0; i < stmts.length; i += 50) await E.DB.batch(stmts.slice(i, i + 50));
  }
  it("opens per app and per domain over the threshold with enough recipients in the last hour, excludes the system app and suppressed rows, resolves when the window clears", async () => {
    const { app } = await appWithKey();
    await seedRecipients(app.id, 19, 19); // below the minimum: not judged
    expect(await bounceRateAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    await seedRecipients(app.id, 6, 0); // 25 recipients, 19 bounced → 76 %
    await seedRecipients("app_system", 50, 50); // system app: excluded from the app scope, and from the domain scope too
    await seedRecipients(app.id, 10, 0, 30_000); // suppressed rows: not recipients of anything
    await E.DB.prepare("UPDATE recipients SET status = 'suppressed' WHERE attempt_id = (SELECT id FROM attempts WHERE recipient_count = 10)").run();
    expect(await bounceRateAlerts(E)).toEqual({ opened: 2, resolved: 0 });
    const rows = await alertRows();
    expect(rows.map((x) => [x.kind, x.scope, x.state]).sort()).toEqual([["bounce_rate", `app:${app.id}`, "open"], ["bounce_rate", "domain:dom_a", "open"]]);
    const v = alertView(rows.find((x) => x.scope.startsWith("app:")));
    expect(v.text).toBe("shop: bounce rate 76 % over the last hour (19 of 25 recipients)");
    expect(v.link).toBe(`/app/apps/${app.id}`); expect(v.link_label).toBe("shop");
    expect(alertView(rows.find((x) => x.scope.startsWith("domain:")))).toMatchObject({ text: "a.example.com: bounce rate 76 % over the last hour (19 of 25 recipients)", link: "/app/domains/dom_a" });
    expect((await listAlerts(E)).map((a) => a.kind)).toEqual(["bounce_rate", "bounce_rate"]);
    // Idempotent; the detail follows the latest numbers.
    expect(await bounceRateAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    // The window clears (recipients older than an hour) → resolved.
    await ageWindow();
    expect(await bounceRateAlerts(E)).toEqual({ opened: 0, resolved: 2 });
    expect((await alertRows()).every((x) => x.state === "resolved")).toBe(true);
    // Boundaries: exactly the minimum is judged; exactly the threshold opens; just under (rounds to 5.0 %) does not.
    await seedRecipients(app.id, 20, 1); // 5 of 100 would be 5 %; here 1 of 20 = 5 %
    expect(await bounceRateAlerts(E)).toEqual({ opened: 2, resolved: 0 });
    await ageWindow();
    expect(await bounceRateAlerts(E)).toEqual({ opened: 0, resolved: 2 });
    await seedRecipients(app.id, 101, 5); // 4.95 %: displayed as 5.0 but under the threshold
    expect(await bounceRateAlerts(E)).toEqual({ opened: 0, resolved: 0 });
    await ageWindow();
    // Through sync: the same, plus a notice.
    await systemReady();
    await seedRecipients(app.id, 20, 2); // 10 %
    const r = await sync(E);
    expect(r.alerts_opened).toBe(2);
    expect(await count("alerts", "state = 'open'")).toBe(2);
  });
});
