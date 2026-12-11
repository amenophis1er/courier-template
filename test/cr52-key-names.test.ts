import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E } from "./send";
import { server } from "../src/server";
import { keyName } from "../src/apps";

/** an optional name on API keys, through the dashboard API and the owner MCP, audited. */
let appId: string; let op: string;
const audit = async (action: string) => (await E.DB.prepare("SELECT detail_json FROM audit WHERE action = ?1 ORDER BY created_at, id").bind(action).all<{ detail_json: string }>()).results.map((r) => JSON.parse(r.detail_json));
async function mcp(name: string, args: Record<string, unknown>) {
  const res = await server.request("https://courier.example.com/mcp/owner", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${op}`, "CF-Connecting-IP": "198.51.100.9" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }, E);
  return (JSON.parse(await res.text())).result as { isError: boolean; structuredContent: any };
}

beforeEach(async () => {
  await resetDb();
  await seedDomain("dom_a", "mail.example.com");
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2 WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
  appId = (await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] })).body.app.id;
  op = (await dash("POST", "/api/settings/owner-tokens", { name: "op", scope: "operate" })).body.secret;
});

describe("keyName", () => {
  it("trims, clears on empty or null, caps at 64 characters and refuses control characters", () => {
    expect(keyName(undefined)).toBeUndefined();
    expect(keyName(null)).toBeNull();
    expect(keyName("   ")).toBeNull();
    expect(keyName("  Production ")).toBe("Production");
    expect(keyName("é".repeat(64))).toBe("é".repeat(64));
    expect(keyName("🔑".repeat(64))).toBe("🔑".repeat(64)); // 64 characters, 128 UTF-16 units
    expect(() => keyName("🔑".repeat(65))).toThrow(/64/);
    expect(() => keyName("x".repeat(65))).toThrow(/64/);
    expect(() => keyName("a\nb")).toThrow(/control/);
    expect(() => keyName(5)).toThrow(/string/);
  });
});

describe("dashboard API", () => {
  it("creates a key with or without a name (an empty body still works), and the audit carries it", async () => {
    const named = await dash("POST", `/api/apps/${appId}/keys`, { name: " Production " });
    expect(named.status).toBe(201);
    expect(named.body.row.name).toBe("Production");
    const bare = await dash("POST", `/api/apps/${appId}/keys`);
    expect(bare.status).toBe(201);
    expect(bare.body.row.name).toBeNull();
    expect((await dash("POST", `/api/apps/${appId}/keys`, { name: "x".repeat(65) })).status).toBe(422);
    expect((await dash("POST", `/api/apps/${appId}/keys`, "not json")).status).toBe(422);
    const created = await audit("key.create");
    expect(created.at(-2)).toMatchObject({ name: "Production", key_prefix: named.body.row.prefix });
    expect(created.at(-1)).not.toHaveProperty("name");
    const detail = await dash("GET", `/api/apps/${appId}`);
    expect(detail.body.keys.map((k: any) => k.name)).toContain("Production");
    expect(detail.body.keys[0]).not.toHaveProperty("hash");
  });

  it("renames (set, change, clear), audits only real changes, works on revoked keys, and needs the field", async () => {
    const k = (await dash("POST", `/api/apps/${appId}/keys`)).body.row;
    const ren = (name: unknown) => dash("POST", `/api/apps/${appId}/keys/${k.id}/rename`, { name });
    expect((await ren("Agent")).body.row.name).toBe("Agent");
    expect((await ren("Agent")).body.row.name).toBe("Agent"); // unchanged: no audit
    expect((await ren("<b>CI</b>")).body.row.name).toBe("<b>CI</b>"); // stored as text; the dashboard renders it as text
    expect((await ren("")).body.row.name).toBeNull();
    expect((await dash("POST", `/api/apps/${appId}/keys/${k.id}/rename`, {})).status).toBe(422);
    expect((await dash("POST", `/api/apps/${appId}/keys/key_nope/rename`, { name: "x" })).status).toBe(404);
    await dash("POST", `/api/apps/${appId}/keys/${k.id}/revoke`);
    expect((await ren("Old")).body.row).toMatchObject({ name: "Old", state: "revoked" });
    expect(await audit("key.rename")).toEqual([
      { key_prefix: k.prefix, from: null, to: "Agent" },
      { key_prefix: k.prefix, from: "Agent", to: "<b>CI</b>" },
      { key_prefix: k.prefix, from: "<b>CI</b>", to: null },
      { key_prefix: k.prefix, from: null, to: "Old" },
    ]);
  });

  it("an archived app's keys cannot be renamed, and the refusal leaves no audit row", async () => {
    const k = (await dash("POST", `/api/apps/${appId}/keys`, { name: "Production" })).body.row;
    await E.DB.prepare("UPDATE apps SET archived_at = ?2 WHERE id = ?1").bind(appId, new Date().toISOString()).run();
    const r = await dash("POST", `/api/apps/${appId}/keys/${k.id}/rename`, { name: "Other" });
    expect(r.status).toBe(409);
    expect((await E.DB.prepare("SELECT name FROM keys WHERE id = ?1").bind(k.id).first<any>()).name).toBe("Production");
    expect(await audit("key.rename")).toEqual([]);
  });

  it("rotation keeps the name on the new key; revoke and rotate audits name the key", async () => {
    const k = (await dash("POST", `/api/apps/${appId}/keys`, { name: "Production" })).body.row;
    const rot = await dash("POST", `/api/apps/${appId}/keys/${k.id}/rotate`, { grace_hours: 1 });
    expect(rot.body.row.name).toBe("Production");
    expect(rot.body.old.name).toBe("Production");
    expect((await audit("key.rotate")).at(-1)).toMatchObject({ name: "Production", old_prefix: k.prefix });
    await dash("POST", `/api/apps/${appId}/keys/${rot.body.row.id}/revoke`);
    expect((await audit("key.revoke")).at(-1)).toMatchObject({ name: "Production", key_prefix: rot.body.row.prefix });
  });

  it("a named key still authenticates sends the same way", async () => {
    const created = (await dash("POST", `/api/apps/${appId}/keys`, { name: "Production" })).body;
    const res = await server.request("https://courier.example.com/api/emails/nope", { headers: { Authorization: `Bearer ${created.key}` } }, E);
    expect(res.status).toBe(404); // authenticated, then not found; a bad key would be 401
  });
});

describe("owner MCP", () => {
  it("create_key takes a name and rename_key sets and clears it", async () => {
    const c = await mcp("create_key", { id: appId, name: "Claude agent" });
    expect(c.isError).toBe(false);
    expect(c.structuredContent.row.name).toBe("Claude agent");
    const r = await mcp("rename_key", { id: appId, key_id: c.structuredContent.row.id, name: null });
    expect(r.structuredContent.row.name).toBeNull();
    const bad = await mcp("rename_key", { id: appId, key_id: c.structuredContent.row.id, name: "x".repeat(65) });
    expect(bad.isError).toBe(true);
    await mcp("rename_key", { id: appId, key_id: c.structuredContent.row.id, name: "Kept" });
    const missing = await mcp("rename_key", { id: appId, key_id: c.structuredContent.row.id });
    expect(missing.isError).toBe(true);
    expect((await E.DB.prepare("SELECT name FROM keys WHERE id = ?1").bind(c.structuredContent.row.id).first<any>()).name).toBe("Kept");
  });
});
