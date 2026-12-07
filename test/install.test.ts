import { env } from "cloudflare:workers";
import { describe, it, expect } from "vitest";
import worker from "../src/index";
import { preflight } from "../src/preflight";
import { seal, open, keyBytes, isBase64Key } from "../src/crypto";
import type { Env } from "../src/env";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const bare = (over: Partial<Env>) => ({ ...env, ...over }) as Env;

describe("install before Access exists (deploy-button first run)", () => {
  it("serves the public finish-install page and its state, and 503 for anything else under /app", async () => {
    const e = bare({ TEAM_DOMAIN: "", POLICY_AUD: "" });
    const page = await worker.fetch(new Request("https://courier.x.workers.dev/app/"), e, ctx);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Finish installing Courier");
    const st = await worker.fetch(new Request("https://courier.x.workers.dev/app/install.json"), e, ctx);
    const d = await st.json() as { host: string; worker_name: string; checks: { item: string }[] };
    expect(d.host).toBe("courier.x.workers.dev");
    expect(d.checks.map((c) => c.item)).not.toContain("Secret TEAM_DOMAIN");
    expect(d.checks.some((c) => c.item === "D1 migrations")).toBe(true);
    const other = await worker.fetch(new Request("https://courier.x.workers.dev/app/api/whoami"), e, ctx);
    expect(other.status).toBe(503);
    expect(JSON.stringify(await other.json())).toContain("access_not_configured");
  });

  it("once Access is configured the install page is behind the gate again", async () => {
    const r = await worker.fetch(new Request("https://courier.x.workers.dev/app/install.json"), env, ctx);
    expect(r.status).toBe(401);
  });

  it("preflight: ENCRYPTION_KEY accepts base64-32 or any 32+ character string; EMAIL binding is not required", async () => {
    const items = (await preflight(env)).checks.map((c) => c.item);
    expect(items).not.toContain("Email Sending binding EMAIL");
    expect(items).toContain("Secret TEAM_DOMAIN");
    const short = await preflight(bare({ ENCRYPTION_KEY: "tooshort" }));
    expect(short.checks.find((c) => c.item === "Secret ENCRYPTION_KEY")?.ok).toBe(false);
    const long = await preflight(bare({ ENCRYPTION_KEY: "a".repeat(40) }));
    expect(long.checks.find((c) => c.item === "Secret ENCRYPTION_KEY")?.ok).toBe(true);
  });

  it("key bytes: base64-32 used as is, other strings hashed; sealing round-trips under both", async () => {
    expect(isBase64Key(env.ENCRYPTION_KEY)).toBe(true);
    expect((await keyBytes(env)).length).toBe(32);
    const e2 = bare({ ENCRYPTION_KEY: "any-random-string-the-installer-pasted-1234567890" });
    expect(isBase64Key(e2.ENCRYPTION_KEY)).toBe(false);
    expect((await keyBytes(e2)).length).toBe(32);
    const s = await seal(e2, "secret value");
    expect(await open(e2, s)).toBe("secret value");
    await expect(open(env, s)).rejects.toThrow();
  });
});
