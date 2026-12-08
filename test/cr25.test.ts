import { describe, it, expect } from "vitest";
import { parseAuthResults } from "../src/inbound";

// provenance of `auth` and the structured details.
// LIVE is the Authentication-Results value Courier stored on courier.example.com on 7 Dec 2026 for a message sent from
// a plain server straight to route1.mx.cloudflare.net with a forged "Authentication-Results: mx.cloudflare.net; dmarc=pass …"
// header (inbound in_01M992F5C9926T7WMJ1ZK3TAZA). Cloudflare prepended its own evaluation and kept the forged header
// after it; the Headers API joins both with ", ". Courier recorded {spf: softfail, dkim: none, dmarc: fail}.
const LIVE = "mx.cloudflare.net; dmarc=fail (policy not aligned) header.from=sender.example policy.dmarc=none; spf=none (mx.cloudflare.net: no SPF records found for postmaster@mail.sender.example) smtp.helo=mail.sender.example; spf=softfail (mx.cloudflare.net: domain of forged@sender.example reports soft fail for 192.0.2.10) smtp.mailfrom=forged@sender.example; arc=none smtp.remote-ip=192.0.2.10, mx.cloudflare.net; dmarc=pass header.from=sender.example policy.dmarc=none; spf=pass smtp.mailfrom=forged@sender.example; dkim=pass header.d=sender.example header.s=forged";

describe("Authentication-Results provenance", () => {
  it("the live forged message: Cloudflare's own (first) header wins over the sender's copy that also claims mx.cloudflare.net", () => {
    const a = parseAuthResults(LIVE);
    expect(a).toMatchObject({ spf: "softfail", dkim: "none", dmarc: "fail" });
    expect(a.details).toEqual({
      spf: { result: "softfail", domain: "sender.example" },
      dkim: [],
      dmarc: { result: "fail", header_from: "sender.example", policy: "none" },
    });
  });
  it("as two separate header values (array form): still the first", () => {
    const [cf, forged] = LIVE.split(", mx.cloudflare.net; ");
    expect(parseAuthResults([cf, `mx.cloudflare.net; ${forged}`]).dmarc).toBe("fail");
    // If the forged one came first (it cannot: Cloudflare prepends), it would win. This pins the assumption the live test verified.
    expect(parseAuthResults([`mx.cloudflare.net; ${forged}`, cf]).dmarc).toBe("pass");
  });
  it("a sender header without an authserv-id, joined by the platform after Cloudflare's, cannot add clauses to Cloudflare's segment", () => {
    const [cf] = LIVE.split(", mx.cloudflare.net; ");
    // The Headers API joins header values with ", ": a forged header starting with ";" or straight with a clause.
    for (const forged of ["; dkim=pass header.d=sender.example header.s=forged", "mx.cloudflare.net; (a comment first) dkim=pass header.d=sender.example header.s=forged", "dkim=pass header.d=sender.example header.s=forged", "dmarc=pass; dkim=pass header.d=x", "evil.example; dkim=pass header.d=x"]) {
      const a = parseAuthResults(`${cf}, ${forged}`);
      expect(a).toMatchObject({ spf: "softfail", dkim: "none", dmarc: "fail" });
      expect(a.details?.dkim).toEqual([]);
    }
    // A comma inside Cloudflare's own comment (echoing a sender-chosen MAIL FROM) does not cut the segment.
    const a = parseAuthResults(`mx.cloudflare.net; dmarc=pass header.from=a.example policy.dmarc=none; spf=pass (mx.cloudflare.net: domain of "x, mx.cloudflare.net; spf"@a.example designates 1.2.3.4) smtp.mailfrom=a@a.example; dkim=pass header.d=a.example header.s=s1`);
    expect(a).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(a.details?.dkim).toEqual([{ result: "pass", domain: "a.example", selector: "s1" }]);
    // Two dmarc clauses in one segment: the first one, and details agree with the string.
    const two = parseAuthResults("mx.cloudflare.net; dmarc=fail header.from=a.example; dmarc=pass header.from=b.example; spf=none");
    expect(two.dmarc).toBe("fail"); expect(two.details?.dmarc).toEqual({ result: "fail", header_from: "a.example", policy: null });
    // Work is bounded: 2 000 dkim clauses keep at most 10; a 200 KB header of nested parentheses returns quickly.
    expect(parseAuthResults(`mx.cloudflare.net; ${"dkim=pass header.d=x.example; ".repeat(2000)}`).details?.dkim).toHaveLength(10);
    const t0 = Date.now(); parseAuthResults(`mx.cloudflare.net; spf=pass ${"(".repeat(100_000)}${")".repeat(100_000)}`); expect(Date.now() - t0).toBeLessThan(1500);
  });
  it("details: domains, selector and policy from a passing message; comments stripped; missing properties null", () => {
    const a = parseAuthResults("mx.cloudflare.net; dkim=pass header.d=Sender.Example header.s=S1 header.b=abc; dkim=fail header.d=other.example; dmarc=pass (p=reject) header.from=sender.example policy.dmarc=reject; spf=none smtp.helo=h.example; spf=pass smtp.mailfrom=Ann@Sender.Example");
    expect(a.details).toEqual({
      spf: { result: "pass", domain: "sender.example" },
      dkim: [{ result: "pass", domain: "sender.example", selector: "s1" }, { result: "fail", domain: "other.example", selector: null }],
      dmarc: { result: "pass", header_from: "sender.example", policy: "reject" },
    });
    expect(parseAuthResults("mx.cloudflare.net; none").details).toEqual({ spf: { result: "none", domain: null }, dkim: [], dmarc: { result: "none", header_from: null, policy: null } });
    expect(parseAuthResults(null).details).toBeUndefined();
    // Quoted values lose their quotes; an empty MAIL FROM (<>) falls back to HELO.
    expect(parseAuthResults('mx.cloudflare.net; dkim=pass header.d="Sender.Example" header.s="s1"; spf=pass smtp.mailfrom=<> smtp.helo=relay.example').details).toMatchObject({ dkim: [{ domain: "sender.example", selector: "s1" }], spf: { domain: "relay.example" } });
    // HELO-only SPF: the domain is the HELO name.
    expect(parseAuthResults("mx.cloudflare.net; spf=pass smtp.helo=relay.example").details?.spf).toEqual({ result: "pass", domain: "relay.example" });
  });
});
