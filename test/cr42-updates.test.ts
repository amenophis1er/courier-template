import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { dash, resetDb } from "./dash";
import { compareVersions, checkForUpdate, updateView, VERSION_URL, CHANGELOG_URL } from "../src/updates";
import { RUNNERS } from "../src/jobs/scheduled";
import { patchSettings, updatePage, UPDATE_URL } from "../src/settings";
import { storeToken } from "../src/token";

const E = env as any;
const realFetch = globalThis.fetch;
const reply = (body: unknown, status = 200) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const calls: string[] = [];
const recording = (f: () => Promise<Response>) => (async (input: RequestInfo | URL) => { calls.push(String(input instanceof Request ? input.url : input)); return f(); }) as typeof fetch;
const audit = async () => (await E.DB.prepare("SELECT action, detail_json FROM audit WHERE action = 'settings.update' ORDER BY created_at, id").all()).results as { action: string; detail_json: string }[];

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("update:latest:v1"); await E.KV.delete("update:check:v1");
  calls.length = 0;
});
afterEach(() => { globalThis.fetch = realFetch; });

describe("compareVersions", () => {
  it("orders releases numerically and a -dev build between the release before it and its own release", () => {
    expect(compareVersions("0.1.9", "0.1.10")).toBe(-1);
    expect(compareVersions("0.2.0", "0.1.99")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.11-dev", "0.1.10")).toBe(1); // a dev build is not behind the release before it
    expect(compareVersions("0.1.18-dev", "0.1.18")).toBe(-1); // but is behind its own release
    expect(compareVersions("0.1.18", "0.1.18-dev")).toBe(1);
    expect(compareVersions("0.1.18-dev", "0.1.18-dev")).toBe(0);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0-rc.1.1")).toBe(-1);
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareVersions("v0.1.1", "0.1.1")).toBeNull();
    expect(compareVersions("0.1", "0.1.1")).toBeNull();
    expect(compareVersions("", "0.1.1")).toBeNull();
  });
});

describe("checkForUpdate", () => {
  it("fetches version.json, caches the release, and the changelog link is always ownsend.dev's", async () => {
    const r = await checkForUpdate(E, recording(reply({ version: "999.0.0", released_at: "2026-12-09T22:00:00-05:00", changelog_url: "https://evil.example/x" })));
    expect(calls).toEqual([VERSION_URL]);
    expect(r.ok).toBe(true);
    expect(r.latest).toMatchObject({ version: "999.0.0", released_at: "2026-12-10T03:00:00.000Z", changelog_url: `${CHANGELOG_URL}#v999-0-0` });
    const v = await updateView(E);
    expect(v).toMatchObject({ check: true, available: true, latest: { version: "999.0.0" } });
  });

  it("an older or equal release is not available; a version that is not a plain X.Y.Z is refused and the last answer kept", async () => {
    await checkForUpdate(E, reply({ version: "0.0.1" }) as typeof fetch);
    expect((await updateView(E)).available).toBe(false);
    for (const bad of [{ version: "1.0.0-rc.1" }, { version: "<b>9</b>" }, { version: 9 }, {}, "not json", "x".repeat(5000)]) {
      const r = await checkForUpdate(E, reply(bad) as typeof fetch);
      expect(r.ok).toBe(false);
      expect(r.latest?.version).toBe("0.0.1");
    }
  });

  it("asks once, without following redirects and with a timeout; a body past 4 KB is refused even when it is valid JSON", async () => {
    let init: RequestInit | undefined;
    await checkForUpdate(E, (async (_u: RequestInfo | URL, i?: RequestInit) => { init = i; return new Response(JSON.stringify({ version: "0.0.1" })); }) as typeof fetch);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // The options must be ones the Workers runtime takes: redirect "error" is refused without a compatibility flag.
    expect(() => new Request(VERSION_URL, init)).not.toThrow();
    // A redirect is not followed: it fails like any other answer that is not 2xx.
    // (The redirect carries a valid newer release, so only the status check can refuse it.)
    const moved = await checkForUpdate(E, (async () => new Response(JSON.stringify({ version: "999.0.0" }), { status: 302, headers: { location: "https://elsewhere.example.com/version.json" } })) as typeof fetch);
    expect(moved.ok).toBe(false);
    expect(moved.latest?.version).toBe("0.0.1");
    const big = await checkForUpdate(E, reply({ version: "999.0.0", pad: "x".repeat(5000) }) as typeof fetch);
    expect(big.ok).toBe(false);
    expect(big.latest?.version).toBe("0.0.1");
    // A stream that never ends is cut at the limit, not read to the end.
    let pulled = 0;
    const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); } });
    expect((await checkForUpdate(E, (async () => new Response(endless)) as typeof fetch)).ok).toBe(false);
    expect(pulled).toBeLessThan(20);
  });

  it("a failing or unreachable site shows nothing new and never throws", async () => {
    expect(await checkForUpdate(E, reply("", 500) as typeof fetch)).toEqual({ latest: null, ok: false });
    expect(await checkForUpdate(E, (async () => { throw new TypeError("network down"); }) as typeof fetch)).toEqual({ latest: null, ok: false });
    expect(await updateView(E)).toEqual({ check: true, latest: null, available: false });
  });

  it("off: no request at all, and nothing is shown even with a cached newer release", async () => {
    await checkForUpdate(E, reply({ version: "999.0.0" }) as typeof fetch);
    expect((await dash("PATCH", "/api/settings", { updates: { check: false } })).status).toBe(200);
    const r = await checkForUpdate(E, recording(reply({ version: "999.0.1" })));
    expect(calls).toEqual([]);
    expect(r.ok).toBe(false);
    expect(await updateView(E)).toEqual({ check: false, latest: null, available: false });
  });

  it("the daily sweep runs the check, and with the check off it makes no request", async () => {
    globalThis.fetch = recording(reply({ version: "999.0.0" }));
    const lease = { name: "retention", token: "t", until: new Date(Date.now() + 60_000).toISOString(), stopAt: Date.now() + 50_000 };
    await RUNNERS.retention(E, lease);
    expect(calls).toContain(VERSION_URL);
    expect((await updateView(E)).available).toBe(true);
    calls.length = 0;
    await dash("PATCH", "/api/settings", { updates: { check: false } });
    await RUNNERS.retention(E, lease);
    expect(calls).not.toContain(VERSION_URL);
  });
});

describe("settings", () => {
  it("GET carries the update view; PATCH turns the check off and on, audited once per real change; a bad value is a 422", async () => {
    expect((await dash("GET", "/api/settings")).body.settings.about.update).toEqual({ check: true, latest: null, available: false });
    const off = await dash("PATCH", "/api/settings", { updates: { check: false } });
    expect(off.body.settings.about.update.check).toBe(false);
    expect(await E.KV.get("update:check:v1")).toBe("off");
    await dash("PATCH", "/api/settings", { updates: { check: false } }); // no change, no audit
    const on = await dash("PATCH", "/api/settings", { updates: { check: true } });
    expect(on.body.settings.about.update.check).toBe(true);
    expect(await E.KV.get("update:check:v1")).toBeNull();
    expect((await audit()).map((a) => JSON.parse(a.detail_json))).toEqual([{ updates: { check: false } }, { updates: { check: true } }]);
    for (const bad of [{ updates: { check: "no" } }, { updates: true }, { updates: {} }]) {
      const r = await dash("PATCH", "/api/settings", bad);
      expect(r.status).toBe(422);
    }
    expect(await E.KV.get("update:check:v1")).toBeNull();
  });

  it("a refused section leaves the update check unchanged", async () => {
    const r = await dash("PATCH", "/api/settings", { updates: { check: false }, retention: { metadata_days: 1 } });
    expect(r.status).toBe(422);
    expect(await E.KV.get("update:check:v1")).toBeNull();
  });

  it("a refused token leaves the update check unchanged", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }] }), { status: 401, headers: { "content-type": "application/json" } })) as typeof fetch;
    const r = await dash("PATCH", "/api/settings", { updates: { check: false }, token: { value: "x".repeat(40) } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await E.KV.get("update:check:v1")).toBeNull();
  });

  it("a database failure puts the switch back", async () => {
    const broken = { ...E, DB: { prepare: (sql: string) => E.DB.prepare(sql), batch: async () => { throw new Error("d1 down"); } } };
    await expect(patchSettings(broken, { updates: { check: false }, retention: { metadata_days: 30 } }, { sub: "s", ip: "203.0.113.9" })).rejects.toThrow("d1 down");
    expect(await E.KV.get("update:check:v1")).toBeNull();
    const alone = { ...E, DB: { prepare: (sql: string) => ({ ...E.DB.prepare(sql), bind: (...a: unknown[]) => ({ run: async () => { throw new Error("d1 down"); }, _a: a }) }) } };
    await expect(patchSettings(alone, { updates: { check: false } }, { sub: "s", ip: "203.0.113.9" })).rejects.toThrow("d1 down");
    expect(await E.KV.get("update:check:v1")).toBeNull();
  });

  it("POST /api/settings/updates/check checks now; off, it refuses with 409", async () => {
    globalThis.fetch = reply({ version: "999.0.0" }) as typeof fetch;
    const r = await dash("POST", "/api/settings/updates/check");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, update: { available: true, latest: { version: "999.0.0" } } });
    await dash("PATCH", "/api/settings", { updates: { check: false } });
    expect((await dash("POST", "/api/settings/updates/check")).status).toBe(409);
  });
});

describe("update link", () => {
  it("names the account in the installer page's fragment, and falls back to the plain sign-in when the account is unknown or malformed", async () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(updatePage(id)).toBe(`https://install.ownsend.dev/install/#update=${id}`);
    for (const bad of [null, undefined, "", "acct1", "abc", "g".repeat(32), id.slice(1), id.toUpperCase(), `${id}&x=1`, `${id}0`, `x\n${id}`, `${id}\nx`]) expect(updatePage(bad)).toBe(UPDATE_URL);
    expect((await dash("GET", "/api/settings")).body.settings.about.update_url).toBe(UPDATE_URL); // no token stored here
    await storeToken(E, "cf-test-token-value", id, { sub: "sub-owner", ip: "203.0.113.9" });
    expect((await dash("GET", "/api/settings")).body.settings.about.update_url).toBe(`https://install.ownsend.dev/install/#update=${id}`);
    await E.KV.delete("token:v1"); // test/dash.ts: a test cleans what it puts in KV
  });
});
