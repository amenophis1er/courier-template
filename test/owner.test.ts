import { env } from "cloudflare:workers";
import { describe, it, expect, beforeEach } from "vitest";
import { checkOwner } from "../src/access";
import type { Env } from "../src/env";

const alice = { sub: "sub-alice", email: "alice@example.com" };
const bob = { sub: "sub-bob", email: "bob@example.com" };

beforeEach(async () => {
  await env.KV.delete("owner:v1");
  await env.DB.prepare("UPDATE settings SET owner_sub = NULL, owner_email = NULL, owner_set_at = NULL WHERE id = 1").run();
  await env.DB.prepare("DELETE FROM audit").run();
});

describe("owner protocol (spec §2)", () => {
  it("first identity bootstraps and is written to both stores", async () => {
    const r = await checkOwner(env as Env, alice, "203.0.113.1");
    expect(r).toMatchObject({ kind: "owner", bootstrapped: true });
    expect(await env.KV.get("owner:v1", "json")).toMatchObject({ sub: alice.sub, email: alice.email });
    const row = await env.DB.prepare("SELECT owner_sub FROM settings").first<{ owner_sub: string }>();
    expect(row?.owner_sub).toBe(alice.sub);
    const audit = await env.DB.prepare("SELECT action FROM audit").all<{ action: string }>();
    expect(audit.results.map((a) => a.action)).toEqual(["bootstrap_owner"]);
  });

  it("the owner is recognised on later requests; another identity is not_owner and audited", async () => {
    await checkOwner(env as Env, alice, "");
    expect((await checkOwner(env as Env, alice, "")).kind).toBe("owner");
    expect((await checkOwner(env as Env, bob, "198.51.100.7")).kind).toBe("not_owner");
    const audit = await env.DB.prepare("SELECT action, actor, ip FROM audit ORDER BY created_at").all<{ action: string; actor: string; ip: string }>();
    expect(audit.results.at(-1)).toMatchObject({ action: "not_owner", actor: bob.sub, ip: "198.51.100.7" });
  });

  it("only KV set → inconsistent, and nothing re-bootstraps", async () => {
    await env.KV.put("owner:v1", JSON.stringify({ sub: alice.sub, email: alice.email, set_at: "x" }));
    expect((await checkOwner(env as Env, alice, "")).kind).toBe("inconsistent");
    expect((await checkOwner(env as Env, bob, "")).kind).toBe("inconsistent");
    const row = await env.DB.prepare("SELECT owner_sub FROM settings").first<{ owner_sub: string | null }>();
    expect(row?.owner_sub).toBeNull();
  });

  it("only D1 set → inconsistent", async () => {
    await env.DB.prepare("UPDATE settings SET owner_sub = ?1 WHERE id = 1").bind(alice.sub).run();
    expect((await checkOwner(env as Env, alice, "")).kind).toBe("inconsistent");
  });

  it("both set but disagreeing → inconsistent even for either identity", async () => {
    await env.KV.put("owner:v1", JSON.stringify({ sub: alice.sub, email: alice.email, set_at: "x" }));
    await env.DB.prepare("UPDATE settings SET owner_sub = ?1 WHERE id = 1").bind(bob.sub).run();
    expect((await checkOwner(env as Env, alice, "")).kind).toBe("inconsistent");
    expect((await checkOwner(env as Env, bob, "")).kind).toBe("inconsistent");
  });

  it("recovery procedure (clear both) lets a new bootstrap happen", async () => {
    await checkOwner(env as Env, alice, "");
    await env.KV.delete("owner:v1");
    await env.DB.prepare("UPDATE settings SET owner_sub = NULL WHERE id = 1").run();
    expect(await checkOwner(env as Env, bob, "")).toMatchObject({ kind: "owner", bootstrapped: true });
  });
});
