import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, connect, resetFake, onCf, onOther, calls, cfPlan, msg } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { mime, mail } from "./inbound-fake";
import { handleInbound } from "../src/inbound";
import { server } from "../src/server";
import { TOOLS, PROTOCOL_VERSIONS } from "../src/mcp";

/** the app-side MCP server at POST /mcp, stateless Streamable HTTP, scoped by the app key. */
let key: string; let appId: string; let otherKey: string;
const inboundRows = () => E.DB.prepare("SELECT * FROM inbound ORDER BY created_at, id").all<any>().then((r) => r.results);

async function rpc(body: unknown, k: string | null = key, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "CF-Connecting-IP": "198.51.100.9", ...headers };
  if (k) h.Authorization = `Bearer ${k}`;
  const res = await server.request("https://courier.example.com/mcp", { method: "POST", headers: h, body: typeof body === "string" ? body : JSON.stringify(body) }, E);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const call = (name: string, args: Record<string, unknown> = {}, k: string | null = key) => rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, k);

beforeEach(async () => {
  await resetDb();
  await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake();
  const cf = new FakeCloudflare(); onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE domains SET receiving_state = 'enabled' WHERE id = 'dom_a'").run();
  await E.DB.prepare("UPDATE settings SET owner_email = 'owner@example.com', inbound_size_cap_bytes = 26214400 WHERE id = 1").run();
  const r = await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  appId = r.body.app.id; key = r.body.key;
  await dash("PATCH", `/api/apps/${appId}`, { webhook_url: "https://hooks.example.net/in" });
  await dash("PUT", "/api/domains/dom_a/rules", { rules: [{ name: "to-shop", match: "exact", local_part: "sales", action: "webhook", target: "shop" }] });
  otherKey = (await dash("POST", "/api/apps", { name: "other", grants: ["dom_a"] })).body.key;
  onOther(async () => new Response("ok", { status: 200 }));
});

describe("MCP transport", () => {
  it("needs the app key before anything else; GET and DELETE are 405; every answer carries the request id", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, null);
    expect(r.status).toBe(401); expect(r.body.name).toBe("missing_api_key"); expect(r.headers.get("X-Courier-Request-Id")).toMatch(/^req_/);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "ck_notakey")).status).toBe(401);
    // Authentication comes before the body is even looked at: a malformed body without a key is still 401, not 400.
    expect((await rpc("{not json", null)).status).toBe(401);
    // Origin, when a browser sends one, must be this host; the protocol version header, when sent, must be one we speak.
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, key, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, key, { Origin: "https://courier.example.com" })).status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, key, { "MCP-Protocol-Version": "1999-01-01" })).status).toBe(400);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, key, { "MCP-Protocol-Version": "2025-06-18" })).status).toBe(200);
    const g = await server.request("https://courier.example.com/mcp", { headers: { Authorization: `Bearer ${key}` } }, E);
    expect(g.status).toBe(405); expect(g.headers.get("Allow")).toBe("POST, OPTIONS");
    expect((await server.request("https://courier.example.com/mcp", { method: "DELETE", headers: { Authorization: `Bearer ${key}` } }, E)).status).toBe(405);
    const ok = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(ok.status).toBe(200); expect(ok.body).toEqual({ jsonrpc: "2.0", id: 1, result: {} }); expect(ok.headers.get("X-Courier-Request-Id")).toMatch(/^req_/);
  });

  it("initialize negotiates a known protocol version, names the app, and lists only tools; notifications are 202; bad JSON-RPC is refused", async () => {
    let r = await rpc({ jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(r.body.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "ownsend", title: "Ownsend (shop)" } });
    expect(r.body.result.instructions).toContain('"shop"');
    r = await rpc({ jsonrpc: "2.0", id: "b", method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(r.body.result.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    // The envelope decides: no id is a notification whatever the method; an id is a request whatever the method.
    expect((await rpc({ jsonrpc: "2.0", method: "tools/list" })).status).toBe(202);
    expect((await rpc({ jsonrpc: "2.0", id: 9, method: "notifications/cancelled" })).body).toMatchObject({ id: 9, error: { code: -32601 } });
    expect((await rpc({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" })).body).toMatchObject({ error: { code: -32600 } });
    expect((await rpc({ jsonrpc: "2.0", id: 0, method: "ping" })).body).toEqual({ jsonrpc: "2.0", id: 0, result: {} });
    expect((await rpc({ jsonrpc: "2.0", id: 4, method: "ping", params: [1] })).body).toMatchObject({ id: 4, error: { code: -32602 } });
    expect((await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_emails", arguments: "bad" } })).body).toMatchObject({ id: 5, error: { code: -32602 } });
    expect((await rpc("{not json")).body).toMatchObject({ error: { code: -32700 } });
    expect((await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }])).body).toMatchObject({ error: { code: -32600 } });
    expect((await rpc({ id: 1, method: "ping" })).body).toMatchObject({ error: { code: -32600 } });
    expect((await rpc({ jsonrpc: "2.0", id: 2, method: "resources/list" })).body).toMatchObject({ id: 2, error: { code: -32601 } });
    expect((await call("nope")).body).toMatchObject({ id: 7, error: { code: -32602 } });
    const list = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list.body.result.tools.map((t: any) => t.name)).toEqual(["send_email", "list_templates", "get_email", "list_emails", "reschedule_email", "cancel_email", "get_inbound", "list_inbound"]);
    expect(list.body.result.tools).toEqual(TOOLS);
    for (const t of list.body.result.tools) { expect(t.inputSchema.type).toBe("object"); expect(t.description.length).toBeGreaterThan(40); }
  });
});

describe("MCP tools", () => {
  it("send_email goes through the same send path as POST /api/emails: Cloudflare call, log row, {id, message_id}; idempotency_key replays", async () => {
    const r = await call("send_email", { ...msg(), idempotency_key: "k-1" });
    expect(r.status).toBe(200);
    expect(r.body.result.isError).toBe(false);
    expect(r.body.result.structuredContent).toEqual({ id: expect.stringMatching(/^em_/), message_id: expect.any(String) });
    expect(JSON.parse(r.body.result.content[0].text)).toEqual(r.body.result.structuredContent);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.headers).toMatchObject({ "X-Courier-App": "shop", "X-Courier-Id": r.body.result.structuredContent.id });
    const again = await call("send_email", { ...msg(), idempotency_key: "k-1" });
    expect(again.body.result.structuredContent).toEqual({ ...r.body.result.structuredContent, replayed: true });
    expect(calls).toHaveLength(1);
    // The key is what the header carries: same key with another body is the API's 409, a new key with the same body sends again.
    const conflict = await call("send_email", { ...msg({ subject: "changed" }), idempotency_key: "k-1" });
    expect(conflict.body.result).toMatchObject({ isError: true, structuredContent: { error: { statusCode: 409 } } });
    await call("send_email", { ...msg(), idempotency_key: "k-2" });
    expect(calls).toHaveLength(2);
    // A key the HTTP header could never carry is a tool error, not a crash.
    for (const bad of ["a\nb", "", "x".repeat(257), 42, null]) expect((await call("send_email", { ...msg(), idempotency_key: bad })).body.result).toMatchObject({ isError: true, structuredContent: { error: { statusCode: 400, name: "invalid_idempotency_key" } } });
    expect(calls).toHaveLength(2);
    const row = await E.DB.prepare("SELECT app_id, state FROM attempts WHERE id = ?1").bind(r.body.result.structuredContent.id).first<any>();
    expect(row).toMatchObject({ app_id: appId, state: "sent" });
  });

  it("a refused send is a tool result with isError and the API's error object, not a protocol error; Cloudflare's refusal too", async () => {
    let r = await call("send_email", msg({ from: "x@not-granted.example" }));
    expect(r.status).toBe(200);
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.structuredContent.error).toMatchObject({ statusCode: 403, name: expect.any(String) });
    expect(JSON.parse(r.body.result.content[0].text).error.name).toBe(r.body.result.structuredContent.error.name);
    r = await call("send_email", { to: ["a@example.org"] });
    expect(r.body.result.isError).toBe(true); expect(r.body.result.structuredContent.error.statusCode).toBe(422);
    cfPlan({ status: 400, errors: [{ code: 1001, message: "nope" }] });
    r = await call("send_email", msg());
    expect(r.body.result.isError).toBe(true); expect(r.body.result.structuredContent.error.statusCode).toBeGreaterThanOrEqual(400);
    // A fault inside a tool (storage down) is a JSON-RPC internal error naming the request id, not a REST 500.
    const brokenEnv = { ...E, DB: { prepare: (sql: string) => { if (/FROM attempts/.test(sql)) throw new Error("d1 down"); return E.DB.prepare(sql); } } };
    cfPlan({});
    const sent = (await call("send_email", msg({ subject: "fresh body, not the refused fingerprint" }))).body.result.structuredContent.id;
    expect(sent).toMatch(/^em_/);
    const res = await server.request("https://courier.example.com/mcp", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "get_email", arguments: { id: sent } } }) }, brokenEnv as any);
    expect(res.status).toBe(200);
    const fault = await res.json() as any;
    expect(fault).toMatchObject({ jsonrpc: "2.0", id: 42, error: { code: -32603 } });
    expect(fault.error.message).toContain(res.headers.get("X-Courier-Request-Id"));
    expect(fault.error.message).not.toContain("d1 down");
  });

  it("send_email with scheduled_at schedules; reschedule_email and cancel_email change it; nothing is sent", async () => {
    const r = await call("send_email", { from: "Shop <orders@a.example.com>", to: "ann@example.org", subject: "later", text: "later", scheduled_at: "in 1 hour" });
    const id = r.body.result.structuredContent.id;
    expect(id).toMatch(/^em_/);
    expect((await call("get_email", { id })).body.result.structuredContent).toMatchObject({ last_event: "scheduled" });
    expect((await call("reschedule_email", { id, scheduled_at: "in 2 hours" })).body.result.structuredContent).toEqual({ object: "email", id });
    expect((await call("cancel_email", { id })).body.result.structuredContent).toEqual({ object: "email", id });
    expect((await call("get_email", { id })).body.result.structuredContent).toMatchObject({ last_event: "canceled" });
    const again = await call("reschedule_email", { id, scheduled_at: "now" });
    expect(again.body.result).toMatchObject({ isError: true });
    expect(calls).toHaveLength(0);
  });

  it("get_email and list_emails see this app's emails only; list pages newest first", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) { ids.push((await call("send_email", msg({ subject: `S${i}` }))).body.result.structuredContent.id); await new Promise((r) => setTimeout(r, 3)); }
    const g = await call("get_email", { id: ids[0] });
    expect(g.body.result.isError).toBe(false);
    expect(g.body.result.structuredContent).toMatchObject({ object: "email", id: ids[0], subject: "S0", courier: { status: "sent" } });
    expect((await call("get_email", { id: ids[0] }, otherKey)).body.result).toMatchObject({ isError: true, structuredContent: { error: { statusCode: 404 } } });
    expect((await call("get_email", {})).body.result).toMatchObject({ isError: true, structuredContent: { error: { statusCode: 400 } } });
    let l = await call("list_emails", { limit: 2 });
    expect(l.body.result.structuredContent.data.map((e: any) => e.subject)).toEqual(["S2", "S1"]);
    expect(l.body.result.structuredContent).toMatchObject({ has_more: true, next_before: expect.any(String) });
    expect(l.body.result.structuredContent.data[0]).toEqual({ id: ids[2], state: "sent", from: "Shop <orders@a.example.com>", subject: "S2", recipients: 1, message_id: expect.any(String), created_at: expect.any(String) });
    l = await call("list_emails", { limit: 2, before: l.body.result.structuredContent.next_before });
    expect(l.body.result.structuredContent.data.map((e: any) => e.subject)).toEqual(["S0"]);
    expect(l.body.result.structuredContent.has_more).toBe(false);
    expect((await call("list_emails", {}, otherKey)).body.result.structuredContent.data).toEqual([]);
    for (const bad of [500, 0, 1.5, "10", -1]) expect((await call("list_emails", { limit: bad })).body.result).toMatchObject({ isError: true, structuredContent: { error: { statusCode: 400 } } });
    expect((await call("list_emails", { before: "yesterday" })).body.result.isError).toBe(true);
    // An ISO time with an offset is normalised to UTC before the comparison.
    const all = (await call("list_emails", {})).body.result.structuredContent.data;
    const t = new Date(all[0].created_at); const local = new Date(t.getTime() + 1).toISOString().replace("Z", "+00:00");
    expect((await call("list_emails", { before: local })).body.result.structuredContent.data).toHaveLength(3);
    // Rows sharing a millisecond are not skipped across pages: the cursor carries the id too.
    const same = all[1].created_at;
    await E.DB.prepare("UPDATE attempts SET created_at = ?1 WHERE app_id = ?2").bind(same, appId).run();
    const p1 = (await call("list_emails", { limit: 2 })).body.result.structuredContent;
    expect(p1.has_more).toBe(true); expect(p1.next_before).toContain("|");
    const p2 = (await call("list_emails", { limit: 2, before: p1.next_before })).body.result.structuredContent;
    expect([...p1.data, ...p2.data].map((e: any) => e.id).sort()).toEqual(ids.slice().sort());
    expect(p2.has_more).toBe(false);
    // has_more is false when the page ends exactly on the last row.
    expect((await call("list_emails", { limit: 3 })).body.result.structuredContent).toMatchObject({ has_more: false, next_before: null });
  });

  it("get_inbound returns a message delivered to this app, in full, with absolute attachment links; another app gets 404", async () => {
    const m = mail(mime({ from: "Ann <ann@sender.example>", to: "sales@a.example.com", subject: "Order", text: "hello", html: "<p>hello</p>", attachments: [{ name: "a.txt", type: "text/plain", content: "attached!" }] }));
    expect((await handleInbound(E, m)).outcome).toBe("webhook_queued");
    const [row] = await inboundRows();
    const r = await call("get_inbound", { id: row.id });
    expect(r.body.result.isError).toBe(false);
    expect(r.body.result.structuredContent).toMatchObject({ id: row.id, subject: "Order", from: "Ann <ann@sender.example>", from_addr: { address: "ann@sender.example" } });
    expect(r.body.result.structuredContent.text).toContain("hello"); expect(r.body.result.structuredContent.html).toContain("<p>hello</p>");
    expect(r.body.result.structuredContent.attachments[0].url).toMatch(/^https:\/\/courier\.example\.com\/api\/inbound\//);
    expect((await call("get_inbound", { id: row.id }, otherKey)).body.result).toMatchObject({ isError: true, structuredContent: { error: { statusCode: 404 } } });
    expect((await call("get_inbound", { id: "in_nope" })).body.result.structuredContent.error.statusCode).toBe(404);
  });
  it("list_inbound lists this app's inbound mail and polls with after; another app sees none", async () => {
    expect((await handleInbound(E, mail(mime({ subject: "One", messageId: "<one@sender.example>" })))).outcome).toBe("webhook_queued");
    expect((await handleInbound(E, mail(mime({ subject: "Two", messageId: "<two@sender.example>" })))).outcome).toBe("webhook_queued");
    const all = (await call("list_inbound", {})).body.result.structuredContent;
    expect(all.data.map((m: any) => m.subject)).toEqual(["Two", "One"]);
    const polled = (await call("list_inbound", { after: "ic_0", limit: 1 })).body.result.structuredContent;
    expect(polled).toMatchObject({ has_more: true, next_after: "ic_1" }); expect(polled.data[0].subject).toBe("One");
    expect((await call("list_inbound", {}, otherKey)).body.result.structuredContent.data).toEqual([]);
    expect((await call("list_inbound", { limit: 0 })).body.result.structuredContent.error.statusCode).toBe(400);
  });
});
