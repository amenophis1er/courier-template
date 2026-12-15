import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb } from "./dash";
import { E, resetFake, onCf } from "./send";
import { measureDatabase } from "../src/jobs/sync";
import { RECHECK_MS, RECHECK_DAILY_MS, storedPermissions } from "../src/setup";

/**
 * Cloudflare's D1 API can refuse a token made seconds ago that every other product already accepts, and accept it a few
 * minutes later. A fresh install met that: the token test at hand-over recorded "D1: Read failed" and the Overview warned
 * about a permission that was there. For an hour after a token is connected, that line is "not confirmed yet" instead:
 * no warning, and the scheduled sync asks again. After the hour a failed line is still asked again about once a day, so
 * a result recorded wrongly, or a permission added since, does not stay wrong until someone presses Re-test.
 */
const TOKEN = "abcdefghijklmnopqrstuvwxyz0123456789ABCD";
let d1Refuses = 0; // how many of the next D1 calls answer with Cloudflare's authentication error
let d1Down = 0; // how many of the next D1 calls find Cloudflare unable to answer (503)
let d1Calls = 0;
let beforeD1: (() => Promise<void>) | null = null; // runs once, just before the next D1 call is answered
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });

/** The slice of the Cloudflare API the token test reads. */
function cf(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(String(input)); const path = url.pathname.replace("/client/v4", "");
  if (path === "/graphql") return Response.json({ data: { viewer: { accounts: [{ emailSendingAdaptive: [] }] } } });
  if (path === "/accounts") return ok([{ id: "acct1", name: "Main" }]);
  if (path.endsWith("/tokens/verify")) return ok({ id: "tok1", status: "active" });
  if (path === "/zones") return ok([{ id: "zone1", name: "example.com" }]);
  if (/\/subdomains\/preview$/.test(path)) return ok({ status: "unconfigured", records: [], errors: [] });
  if (/^\/zones\/[^/]+\/email\/routing$/.test(path)) return err(404, 10001, "not configured");
  if (/^\/accounts\/[^/]+\/queues$/.test(path)) return ok([{ queue_id: "q0", queue_name: "courier-events" }, { queue_id: "q1", queue_name: "courier-jobs" }]);
  if (/\/d1\/database/.test(path)) {
    d1Calls++;
    if (d1Down > 0) { d1Down--; return err(503, 10001, "Service unavailable"); }
    if (d1Refuses > 0) { d1Refuses--; return err(401, 10000, "Authentication error"); }
    return path.endsWith("/d1/database") ? ok([{ uuid: "d1-courier", name: "courier" }]) : ok({ uuid: "d1-courier", name: "courier", file_size: 4_194_304 });
  }
  return ok([]);
}

const row = () => E.DB.prepare("SELECT token_permissions_json, token_fingerprint, db_size_bytes_last FROM settings WHERE id = 1").first<{ token_permissions_json: string; token_fingerprint: string; db_size_bytes_last: number | null }>();
const stored = async () => JSON.parse((await row())!.token_permissions_json) as { fingerprint: string; token_set_at: string; checks: { name: string; ok: boolean; detail: string | null; pending?: boolean }[] };
const d1 = (checks: { name: string; ok: boolean; pending?: boolean; detail: string | null }[]) => checks.find((c) => c.name === "D1: Read")!;
const shown = async () => d1((await dash("GET", "/api/settings")).body.settings.token.permissions);
const warned = async () => (await dash("GET", "/api/overview")).body.needs_attention.some((x: { kind: string }) => x.kind === "db_unmeasured");
const connect = () => dash("POST", "/api/setup/token", { token: TOKEN });
/** Makes the connected token look `ms` old, in both places that say when it was connected. */
async function age(ms: number) {
  const at = new Date(Date.now() - ms).toISOString();
  const s = await stored(); s.token_set_at = at;
  await E.DB.prepare("UPDATE settings SET token_permissions_json = ?1 WHERE id = 1").bind(JSON.stringify(s)).run();
  const rec = (await E.KV.get<Record<string, unknown>>("token:v1", "json"))!;
  await E.KV.put("token:v1", JSON.stringify({ ...rec, set_at: at }));
}

beforeEach(async () => {
  await resetDb(); resetFake(); d1Refuses = 0; d1Down = 0; d1Calls = 0;
  await E.KV.delete("token:v1"); await E.KV.delete("setup:v1"); await E.KV.delete("account:v1"); await E.KV.delete("worker:v1");
  await E.DB.prepare("UPDATE settings SET wizard_step = NULL, token_permissions_json = NULL, token_fingerprint = NULL, db_size_bytes_last = NULL, owner_email = 'owner@example.com' WHERE id = 1").run();
  beforeD1 = null;
  onCf(async (i, init) => {
    if (beforeD1 && String(i).includes("/d1/database")) { const run = beforeD1; beforeD1 = null; await run(); }
    return cf(i, init);
  });
  await dash("POST", "/api/setup/claim", {});
});

describe("the D1 line of the token test, on a token connected moments ago", () => {
  it("D1 refuses once, then answers: connecting says 'not confirmed yet', the Overview does not warn, and the next sync records the line as passed", async () => {
    d1Refuses = 1;
    const r = await connect();
    expect(r.status).toBe(200);
    expect(d1(r.body.token.permissions)).toMatchObject({ ok: false, pending: true, required: false });
    // Stored as it was measured: failed, with Cloudflare's words. `pending` is worked out on reading, never stored.
    const s = await stored();
    expect(d1(s.checks)).toMatchObject({ ok: false, detail: expect.stringMatching(/Authentication error/) });
    expect(d1(s.checks)).not.toHaveProperty("pending");
    expect(Date.parse(s.token_set_at)).toBeGreaterThan(Date.now() - 60_000);
    expect(await shown()).toMatchObject({ ok: false, pending: true });
    expect(await warned()).toBe(false);

    // The sync asks again, and this time Cloudflare answers.
    const m = await measureDatabase(E);
    expect(m).toMatchObject({ measured: true, bytes: 4_194_304 });
    expect(await shown()).toEqual(expect.objectContaining({ ok: true, detail: "courier: 4.0 MB" }));
    expect(await shown()).not.toHaveProperty("pending");
    expect((await row())!.db_size_bytes_last).toBe(4_194_304);
    expect(await warned()).toBe(false);
  });

  it("D1 still refuses at the next sync: nothing is written, no error, still 'not confirmed yet', and the sync after that asks again", async () => {
    d1Refuses = 2;
    await connect();
    const before = (await row())!.token_permissions_json;
    expect(await measureDatabase(E)).toEqual({ measured: false, bytes: null, alert: null });
    expect((await row())!.token_permissions_json).toBe(before);
    expect(await shown()).toMatchObject({ ok: false, pending: true });
    expect(await warned()).toBe(false);
    expect((await measureDatabase(E)).measured).toBe(true);
    expect((await shown()).ok).toBe(true);
  });

  it("a token that really has no D1: Read: after the hour the line says failed and the Overview warns; the sync asks once a day, not at every run", async () => {
    d1Refuses = 99;
    await connect();
    await measureDatabase(E);
    expect(await warned()).toBe(false);
    await age(RECHECK_MS + 60_000);
    expect(await shown()).toMatchObject({ ok: false });
    expect(await shown()).not.toHaveProperty("pending");
    expect(await warned()).toBe(true);
    // The first run after the hour asks, is refused, and notes when it asked.
    let calls = d1Calls;
    const t0 = Date.now();
    expect(await measureDatabase(E, new Date(t0).toISOString())).toEqual({ measured: false, bytes: null, alert: null });
    expect(d1Calls).toBe(calls + 1);
    expect(await shown()).toMatchObject({ ok: false, detail: expect.stringMatching(/Authentication error/) });
    expect(await warned()).toBe(true);
    // The runs of the same day ask nothing.
    calls = d1Calls;
    for (const min of [15, 30, 12 * 60, 23 * 60 + 45]) await measureDatabase(E, new Date(t0 + min * 60_000).toISOString());
    expect(d1Calls).toBe(calls);
    // A day later it asks again, once.
    await measureDatabase(E, new Date(t0 + RECHECK_DAILY_MS).toISOString());
    await measureDatabase(E, new Date(t0 + RECHECK_DAILY_MS + 15 * 60_000).toISOString());
    expect(d1Calls).toBe(calls + 1);
    expect(await warned()).toBe(true);
  });

  it("a failure recorded before the hour existed (no connection time), on a token that has the permission: the next sync asks, the line passes and the warning goes", async () => {
    d1Refuses = 1;
    await connect();
    // As an older version stored it: the checks and the fingerprint, nothing else.
    const old = await stored();
    await E.DB.prepare("UPDATE settings SET token_permissions_json = ?1 WHERE id = 1").bind(JSON.stringify({ fingerprint: old.fingerprint, checks: old.checks })).run();
    expect(await shown()).toMatchObject({ ok: false });
    expect(await shown()).not.toHaveProperty("pending");
    expect(await warned()).toBe(true);
    expect(await measureDatabase(E)).toMatchObject({ measured: true, bytes: 4_194_304 });
    expect(await shown()).toEqual(expect.objectContaining({ ok: true, detail: "courier: 4.0 MB" }));
    expect(await warned()).toBe(false);
    expect((await row())!.db_size_bytes_last).toBe(4_194_304);
  });

  it("D1: Read added to the same token later: the daily question finds it, and the line passes without a Re-test", async () => {
    d1Refuses = 99;
    await connect();
    await age(RECHECK_MS + 60_000);
    const t0 = Date.now();
    await measureDatabase(E, new Date(t0).toISOString());
    expect(await warned()).toBe(true);
    d1Refuses = 0; // the owner adds the permission in Cloudflare's dashboard: same token, same fingerprint
    expect((await measureDatabase(E, new Date(t0 + 60 * 60_000).toISOString())).measured).toBe(false); // not asked yet today
    expect((await measureDatabase(E, new Date(t0 + RECHECK_DAILY_MS).toISOString())).measured).toBe(true);
    expect((await shown()).ok).toBe(true);
    expect(await stored()).not.toHaveProperty("d1_asked_at");
    expect(await warned()).toBe(false);
  });

  it("Cloudflare down at the daily question: nothing is noted, so the next run asks again", async () => {
    d1Refuses = 1;
    await connect();
    await age(RECHECK_MS + 60_000);
    const before = (await row())!.token_permissions_json;
    d1Down = 1;
    const t0 = Date.now();
    expect((await measureDatabase(E, new Date(t0).toISOString())).measured).toBe(false);
    expect((await row())!.token_permissions_json).toBe(before);
    expect((await measureDatabase(E, new Date(t0 + 15 * 60_000).toISOString())).measured).toBe(true);
    expect((await shown()).ok).toBe(true);
  });

  it("a new test of the token starts the day again: Re-test refused, then the next sync asks", async () => {
    d1Refuses = 99;
    await connect();
    await age(RECHECK_MS + 60_000);
    const t0 = Date.now();
    await measureDatabase(E, new Date(t0).toISOString());
    expect(await stored()).toHaveProperty("d1_asked_at");
    await dash("POST", "/api/settings/token/test");
    expect(await stored()).not.toHaveProperty("d1_asked_at");
    const calls = d1Calls;
    await measureDatabase(E, new Date(t0 + 15 * 60_000).toISOString());
    expect(d1Calls).toBe(calls + 1);
  });

  it("the hour is counted from when the token was connected, not from the last test: Re-test keeps a young token's line pending, and an old one's failed", async () => {
    d1Refuses = 99;
    await connect();
    let r = await dash("POST", "/api/settings/token/test");
    expect(r.status).toBe(200);
    expect(d1(r.body.token.permissions)).toMatchObject({ ok: false, pending: true });
    await age(RECHECK_MS + 60_000);
    r = await dash("POST", "/api/settings/token/test");
    expect(d1(r.body.token.permissions)).toMatchObject({ ok: false });
    expect(d1(r.body.token.permissions)).not.toHaveProperty("pending");
    expect(await warned()).toBe(true);
    // And Re-test still settles it at once when Cloudflare answers.
    d1Refuses = 0;
    r = await dash("POST", "/api/settings/token/test");
    expect(d1(r.body.token.permissions)).toMatchObject({ ok: true });
    expect(await warned()).toBe(false);
  });

  it("only the D1 line waits: another optional line failing is failed at once, and a stored test from before this change (no connection time) reads as before", async () => {
    d1Refuses = 99;
    await connect();
    const s = await stored();
    const fp = (await row())!.token_fingerprint;
    const failed = s.checks.map((c) => (c.name === "Account Analytics: Read" ? { ...c, ok: false } : c));
    const young = storedPermissions(JSON.stringify({ ...s, checks: failed }), fp)!;
    expect(young.find((c) => c.name === "Account Analytics: Read")).not.toHaveProperty("pending");
    expect(d1(young).pending).toBe(true);
    const old = storedPermissions(JSON.stringify({ fingerprint: fp, checks: s.checks }), fp)!;
    expect(d1(old)).toMatchObject({ ok: false });
    expect(d1(old)).not.toHaveProperty("pending");
  });

  it("the sync's answer is written only for the token it was asked about", async () => {
    d1Refuses = 1;
    await connect();
    // Another token is connected while the sync is asking Cloudflare: its results are its own and stay untouched.
    const other = JSON.stringify({ fingerprint: "ffffffffffffffff", checks: [{ name: "D1: Read", ok: false, required: false, detail: "refused" }], token_set_at: new Date().toISOString() });
    beforeD1 = async () => { await E.DB.prepare("UPDATE settings SET token_fingerprint = 'ffffffffffffffff', token_permissions_json = ?1 WHERE id = 1").bind(other).run(); };
    await measureDatabase(E);
    expect((await row())!.token_permissions_json).toBe(other);
  });
});
