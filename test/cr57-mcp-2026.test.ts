import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, onOther, calls, msg } from "./send";
import { isCimdId } from "../src/oauth";
import { FakeCloudflare } from "./cf-fake";
import { server } from "../src/server";

/** MCP 2026-07-28 beside the handshake era, on the same endpoint. */
let key: string;
const V = "2026-07-28";
const meta = (over: Record<string, unknown> = {}) => ({ "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, ...over });

async function rpc(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, id: unknown = 1) {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: `Bearer ${key}`, "MCP-Protocol-Version": V, "Mcp-Method": method, ...headers };
  for (const [k, v] of Object.entries(h)) if (v === "") delete h[k];
  const res = await server.request("https://courier.example.com/mcp", { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta(), ...params } }) }, E);
  return { status: res.status, body: await res.json<any>() };
}

beforeEach(async () => {
  await resetDb(); await E.KV.delete("token:v1"); resetFake();
  const cf = new FakeCloudflare(); onCf(cf.handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2 WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
  key = (await dash("POST", "/api/apps", { name: "shop", grants: ["dom_a"] })).body.key;
});

describe("MCP 2026-07-28", () => {
  it("server/discover names every version, the tools capability and the server, cacheable per caller", async () => {
    const r = await rpc("server/discover");
    expect(r.status).toBe(200);
    expect(r.body.result).toMatchObject({ resultType: "complete", supportedVersions: [V, "2025-11-25", "2025-06-18", "2025-03-26"], capabilities: { tools: { listChanged: false } }, ttlMs: 300000, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": { name: "ownsend", title: "Ownsend (shop)" } } });
    expect(r.body.result.instructions).toContain('"shop"');
  });

  it("tools/list and tools/call carry resultType without a handshake; a refused send is still a tool result", async () => {
    const l = await rpc("tools/list");
    expect(l.body.result).toMatchObject({ resultType: "complete", ttlMs: 300000, cacheScope: "private" });
    expect(l.body.result.tools.map((t: any) => t.name)).toContain("send_email");
    const s = await rpc("tools/call", { name: "send_email", arguments: msg() }, { "Mcp-Name": "send_email" });
    expect(s.body.result).toMatchObject({ resultType: "complete", isError: false, structuredContent: { id: expect.stringMatching(/^em_/) } });
    expect(calls.length).toBe(1);
    const bad = await rpc("tools/call", { name: "send_email", arguments: { ...msg(), from: "x@nope.example" } }, { "Mcp-Name": "send_email" });
    expect(bad.body.result).toMatchObject({ resultType: "complete", isError: true });
  });

  it("headers must mirror the body: version, method and tool name (-32020, 400); a Base64 sentinel is decoded first", async () => {
    for (const h of [{ "MCP-Protocol-Version": "2025-11-25" }, { "Mcp-Method": "" }, { "Mcp-Method": "tools/call" }] as Record<string, string>[]) {
      const r = await rpc("tools/list", {}, h);
      expect(r.status).toBe(400); expect(r.body.error.code).toBe(-32020);
    }
    expect((await rpc("tools/call", { name: "list_emails", arguments: {} }, {})).body.error.code).toBe(-32020); // no Mcp-Name
    expect((await rpc("tools/call", { name: "list_emails", arguments: {} }, { "Mcp-Name": "get_email" })).body.error.code).toBe(-32020);
    expect((await rpc("tools/call", { name: "list_emails", arguments: {} }, { "Mcp-Name": `=?base64?${btoa("list_emails")}?=` })).body.result.resultType).toBe("complete");
  });

  it("an unknown version is -32022 with what is supported; missing capabilities is -32602; removed methods are 404", async () => {
    const res = await server.request("https://courier.example.com/mcp", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${key}`, "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/list" }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: meta({ "io.modelcontextprotocol/protocolVersion": "2099-01-01" }) } }) }, E);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32022, message: "Unsupported protocol version", data: { supported: [V, "2025-11-25", "2025-06-18", "2025-03-26"], requested: "2099-01-01" } } });
    const noCaps = await server.request("https://courier.example.com/mcp", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${key}`, "MCP-Protocol-Version": V, "Mcp-Method": "tools/list" }, body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": V } } }) }, E);
    expect(noCaps.status).toBe(400); expect((await noCaps.json<any>()).error.code).toBe(-32602);
    // The 2026 header without _meta: that era needs _meta on every request.
    const noMeta = await server.request("https://courier.example.com/mcp", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${key}`, "MCP-Protocol-Version": V }, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }) }, E);
    expect(noMeta.status).toBe(400); expect((await noMeta.json<any>()).error.code).toBe(-32602);
    for (const m of ["initialize", "ping", "logging/setLevel"]) { const r = await rpc(m); expect(r.status).toBe(404); expect(r.body.error.code).toBe(-32601); }
  });

  it("the owner server speaks it too", async () => {
    const t = await dash("POST", "/api/settings/owner-tokens", { name: "agent", scope: "read" });
    const res = await server.request("https://courier.example.com/mcp/owner", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${t.body.secret}`, "MCP-Protocol-Version": V, "Mcp-Method": "server/discover" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta() } }) }, E);
    expect(await res.json()).toMatchObject({ result: { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "ownsend-owner" } } } });
  });

  it("a client identified by a metadata document URL: fetched, checked, consented to, exchanged; a bad document is shown, never redirected to", async () => {
    const CID = "https://agent.example.org/oauth/client.json";
    let doc: Record<string, unknown> = { client_id: CID, client_name: "Example Agent", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" };
    const fetched: string[] = [];
    const redirects: unknown[] = [];
    onOther(async (input: any, init: any) => { const url = String(input instanceof Request ? input.url : input); fetched.push(url); redirects.push(init?.redirect); return url === CID ? Response.json(doc) : new Response("no", { status: 404 }); });
    const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const verifier = "v".repeat(43) + "0123";
    const params = { response_type: "code", client_id: CID, redirect_uri: "http://127.0.0.1:5555/callback", code_challenge: b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))), code_challenge_method: "S256", state: "s", scope: "courier.read" };
    const meta = await server.request("https://courier.example.com/.well-known/oauth-authorization-server", {}, E);
    expect(await meta.json()).toMatchObject({ client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true });
    const req = await dash("GET", `/api/oauth/request?${new URLSearchParams(params)}`);
    expect(req.body.client).toMatchObject({ id: CID, name: "Example Agent", id_host: "agent.example.org", redirect_host: "127.0.0.1:5555" });
    expect(fetched).toEqual([CID]); expect(redirects).toEqual(["manual"]); // no redirects followed
    const consent = await dash("POST", "/api/oauth/consent", { params, approve: true, scope: "read" });
    const to = new URL(consent.body.redirect);
    expect(to.searchParams.get("iss")).toBe("https://courier.example.com");
    const tok = await server.request("https://courier.example.com/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "198.51.100.9" }, body: new URLSearchParams({ grant_type: "authorization_code", code: to.searchParams.get("code")!, code_verifier: verifier, client_id: CID, redirect_uri: params.redirect_uri }).toString() }, E);
    expect(tok.status).toBe(200); expect((await tok.json<any>()).access_token).toBeTruthy();
    // The document decides, read afresh: wrong client_id, a redirect it does not list, a reserved name, a confidential client, an error answer.
    const refused = async (d: Record<string, unknown> | null, over: Record<string, string> = {}) => { doc = d as any; return (await dash("GET", `/api/oauth/request?${new URLSearchParams({ ...params, ...over })}`)).body.name; };
    expect(await refused({ ...doc, client_id: "https://agent.example.org/other.json" })).toBe("oauth_bad_client_metadata");
    expect(await refused({ client_id: CID, client_name: "Example Agent", redirect_uris: ["https://elsewhere.example/cb"] })).toBe("oauth_bad_redirect");
    expect(await refused({ client_id: CID, client_name: "Ownsend helper", redirect_uris: ["http://127.0.0.1/callback"] })).toBe("oauth_bad_client_metadata");
    expect(await refused({ client_id: CID, client_name: "X", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "private_key_jwt" })).toBe("oauth_bad_client_metadata");
    expect(await refused({ client_id: CID, client_name: "X", redirect_uris: ["http://127.0.0.1/callback"] }, { client_id: "https://agent.example.org/missing.json" })).toBe("oauth_bad_client_metadata");
    expect(await refused({ client_id: CID, client_name: "X", redirect_uris: ["http://evil.example/cb"] })).toBe("oauth_bad_client_metadata"); // plain http off the loopback
    expect(await refused({ client_id: CID, client_name: "X".repeat(10), redirect_uris: ["http://127.0.0.1/callback"], pad: "p".repeat(17 * 1024) })).toBe("oauth_bad_client_metadata"); // over 16 KB
    // A body that breaks off after the headers is the document's fault, shown as such (not a 500).
    onOther(async () => new Response(new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode("{")); ctl.error(new Error("reset")); } }), { status: 200 }));
    expect((await dash("GET", `/api/oauth/request?${new URLSearchParams(params)}`)).body.name).toBe("oauth_bad_client_metadata");
  });

  it("only https URLs with a path on a public host name count as metadata documents", () => {
    expect(isCimdId("https://agent.example.org/oauth/client.json")).toBe(true);
    for (const id of ["Xy12abc", "http://agent.example.org/c.json", "https://agent.example.org/", "https://agent.example.org", "https://127.0.0.1/c.json", "https://[::1]/c.json", "https://localhost/c.json", "https://box.internal/c.json", "https://u:p@agent.example.org/c.json", "https://agent.example.org/c.json#x", "https://agent.example.org:8443/c.json", "https://intranet/c.json", "https://AGENT.example.org/c.json", "https://agent.example.org/a/../c.json"]) expect(isCimdId(id), id).toBe(false);
  });
});
