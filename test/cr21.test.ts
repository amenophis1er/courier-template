import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, resetFake, onCf, call, msg, appWithKey } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { sync, measureDatabase } from "../src/jobs/sync";
import { storeToken } from "../src/token";
import { DB_ALERT_BYTES } from "../src/overview";

// the D1 size is measured through Cloudflare's REST metadata when the token has D1: Read, which arms the growth guard.
let cf: FakeCloudflare;
const GB = 1024 ** 3;
const perms = (d1ok: boolean) => JSON.stringify({ fingerprint: "", checks: [{ name: "Zone: Read", ok: true, required: true, detail: null }, { name: "D1: Read", ok: d1ok, required: false, detail: null }] });
async function connectWith(d1ok: boolean) {
  // storeToken writes the fingerprint; the permissions JSON must carry the same one to count (storedPermissions).
  await storeToken(E, "cf-test-token-value", "acct", { sub: "sub-owner", ip: "203.0.113.9" });
  const fp = await E.DB.prepare("SELECT token_fingerprint FROM settings WHERE id = 1").first<{ token_fingerprint: string }>();
  await E.DB.prepare("UPDATE settings SET token_permissions_json = ?1 WHERE id = 1").bind(perms(d1ok).replace('"fingerprint":""', `"fingerprint":"${fp!.token_fingerprint}"`)).run();
}
const sizeRow = () => E.DB.prepare("SELECT db_size_bytes_last FROM settings WHERE id = 1").first<{ db_size_bytes_last: number | null }>().then((r) => r!.db_size_bytes_last);
const alerts = () => E.DB.prepare("SELECT kind, scope, state, detail_json FROM alerts WHERE kind = 'db_size'").all<any>().then((r) => r.results);

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1");
  resetFake();
  cf = new FakeCloudflare(); onCf(cf.handle);
  await seedDomain("dom_a", "a.example.com");
});

describe("D1 size", () => {
  it("a token without D1: Read: nothing is measured or written to the size; D1 is asked once, then not again that day", async () => {
    await connectWith(false);
    cf.fail(/\/d1\/database/, 403, 10000, "Authentication error", 10);
    const t0 = Date.now();
    const m = await measureDatabase(E, new Date(t0).toISOString());
    expect(m).toEqual({ measured: false, bytes: null, alert: null });
    expect(await sizeRow()).toBeNull();
    expect(cf.calls.filter((c) => c.path.includes("/d1/")).length).toBe(1);
    cf.calls.length = 0;
    expect(await measureDatabase(E, new Date(t0 + 15 * 60_000).toISOString())).toEqual({ measured: false, bytes: null, alert: null });
    expect(cf.calls.some((c) => c.path.includes("/d1/"))).toBe(false);
    expect(await sizeRow()).toBeNull();
  });
  it("with D1: Read: sync writes db_size_bytes_last, the Settings view and the account panel show it; the alert opens at 7 GB and resolves below", async () => {
    await connectWith(true);
    const r = await sync(E);
    expect(r.errors.filter((e) => e.startsWith("db size"))).toEqual([]);
    expect(await sizeRow()).toBe(4_194_304);
    expect((await dash("GET", "/api/settings")).body.settings.retention.db_size_bytes).toBe(4_194_304);
    expect(await alerts()).toEqual([]);
    cf.databases[0].file_size = 7.2 * GB;
    expect((await measureDatabase(E)).alert).toBe("opened");
    const [a] = await alerts(); expect(a).toMatchObject({ scope: "db", state: "open" }); expect(JSON.parse(a.detail_json).size).toBe("7.2 GB");
    expect((await dash("GET", "/api/overview")).body.needs_attention.some((x: any) => x.kind === "db_size")).toBe(true);
    cf.databases[0].file_size = 6 * GB;
    expect((await measureDatabase(E)).alert).toBe("resolved");
    expect((await alerts())[0].state).toBe("resolved");
  });
  it("the guard is now armed: at 9 GB a send is refused with storage_full; the cached size is what the guard reads", async () => {
    await connectWith(true);
    const { key } = await appWithKey();
    cf.databases[0].file_size = 9.5 * GB;
    await measureDatabase(E);
    expect(await sizeRow()).toBe(9.5 * GB);
    const r = await call(key, msg());
    expect(r.status).toBe(503); expect(r.body.name).toBe("storage_full");
  });
  it("the lookup is by exact name among search results, across pages; a stale permissions JSON (other token) or a lease past its deadline skips", async () => {
    await connectWith(true);
    cf.databases.unshift({ uuid: "d1-staging", name: "ownsend-staging", file_size: 999 });
    expect((await measureDatabase(E)).bytes).toBe(4_194_304);
    expect(cf.calls.some((c) => c.path.includes("/d1/database/d1-ownsend-uuid"))).toBe(true);
    // A permissions JSON measured on another token does not count.
    await E.DB.prepare("UPDATE settings SET token_permissions_json = ?1 WHERE id = 1").bind(perms(true).replace('"fingerprint":""', '"fingerprint":"0000000000000000"')).run();
    cf.calls.length = 0;
    expect((await measureDatabase(E)).measured).toBe(false); expect(cf.calls.some((c) => c.path.includes("/d1/"))).toBe(false);
    // Out of lease time: sync skips the measurement.
    await connectWith(true); cf.databases[1].file_size = 8 * GB;
    await sync(E, { stopAt: Date.now() - 1 } as any);
    expect(await sizeRow()).toBe(4_194_304);
  });
  it("the alert boundary is exactly 7 GB", async () => {
    await connectWith(true);
    cf.databases[0].file_size = DB_ALERT_BYTES - 1;
    expect((await measureDatabase(E)).alert).toBeNull(); expect(await alerts()).toEqual([]);
    cf.databases[0].file_size = DB_ALERT_BYTES;
    expect((await measureDatabase(E)).alert).toBe("opened");
  });
  it("a D1-only 403 (permission removed since the probe) is a report line: token_ok stays true, no token_failed alert, the previous size stays", async () => {
    await connectWith(true);
    await measureDatabase(E);
    cf.fail(/\/d1\/database/, 403, 10000, "Authentication error", 10);
    const r = await sync(E);
    expect(r.token_ok).toBe(true);
    expect(r.errors.some((e) => /^db size: .*Authentication error/.test(e))).toBe(true);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM alerts WHERE kind = 'token_failed' AND state = 'open'").first<{ n: number }>())!.n).toBe(0);
    expect(await sizeRow()).toBe(4_194_304);
  });
  it("a renamed or missing database is a report line, not a token alert; the previous measurement stays", async () => {
    await connectWith(true);
    await measureDatabase(E);
    cf.databases[0].name = "elsewhere";
    const r = await sync(E);
    expect(r.errors.some((e) => /db size: .*no D1 database named ownsend/.test(e))).toBe(true);
    expect(r.token_ok).toBe(true);
    expect(await sizeRow()).toBe(4_194_304);
  });
});
