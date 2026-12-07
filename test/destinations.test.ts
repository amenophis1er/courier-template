import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, onCf } from "./send";
import { FakeCloudflare } from "./cf-fake";

let cf: FakeCloudflare;
beforeEach(async () => {
  await resetDb();
  cf = new FakeCloudflare();
  onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
});

const audits = async (action: string) => (await E.DB.prepare("SELECT count(*) n FROM audit WHERE action = ?1").bind(action).first<{ n: number }>())!.n;

describe("destination addresses", () => {
  it("GET lists verified and pending from Cloudflare and the account's dashboard page", async () => {
    const r = await dash("GET", "/api/destinations");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ verified: ["ops@example.com", "owner@example.com"], pending: ["pending@example.com"], dashboard_url: expect.stringMatching(/^https:\/\/dash\.cloudflare\.com\/[^/]+\/email-service\/routing\/destination-addresses$/) });
    expect((await dash("GET", "/api/domains/dom_a/rules")).body.destinations_url).toBe(r.body.dashboard_url);
  });

  it("POST creates the address at Cloudflare (pending until its owner clicks the link), audits, and drops the rules cache", async () => {
    await dash("GET", "/api/domains/dom_a/rules"); // warms the 5-minute cache
    const r = await dash("POST", "/api/destinations", { email: "New.Person@Example.com" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ email: "new.person@example.com", verified: false, existed: false, pending: expect.arrayContaining(["new.person@example.com"]) });
    expect(cf.calls.some((c) => c.method === "POST" && c.path.endsWith("/email/routing/addresses"))).toBe(true);
    expect(await audits("destination.add")).toBe(1);
    // Not usable by a rule until verified.
    const put = await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "x", match: "exact", local_part: "x", action: "forward", target: "new.person@example.com", enabled: true }], catchall: "drop" });
    expect(put.status).toBe(422);
    // Verified at Cloudflare: Refresh (GET) sees it and the rule saves.
    cf.addresses.find((a) => a.email === "new.person@example.com")!.verified = "2026-12-07T00:00:00Z";
    expect((await dash("GET", "/api/destinations")).body.verified).toContain("new.person@example.com");
    expect((await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "x", match: "exact", local_part: "x", action: "forward", target: "new.person@example.com", enabled: true }], catchall: "drop" })).status).toBe(200);
  });

  it("POST of an address Cloudflare already has reports its state instead of failing; garbage is refused", async () => {
    let r = await dash("POST", "/api/destinations", { email: "owner@example.com" });
    expect(r.status).toBe(200); expect(r.body).toMatchObject({ existed: true, verified: true });
    r = await dash("POST", "/api/destinations", { email: "pending@example.com" });
    expect(r.status).toBe(200); expect(r.body).toMatchObject({ existed: true, verified: false });
    expect((await dash("POST", "/api/destinations", { email: "not an address" })).status).toBe(422);
    expect((await dash("POST", "/api/destinations", {})).status).toBe(422);
  });
});
