import { Hono } from "hono";
import type { Env } from "./env";
import { HttpError, clientIp } from "./http";

/**
 * MCP over the Streamable HTTP transport in its stateless form: one JSON-RPC 2.0 request per POST, JSON answers,
 * no sessions, no server-to-client stream (GET/DELETE 405). Two eras on one endpoint: a request whose params carry
 * `_meta["io.modelcontextprotocol/protocolVersion"]` follows 2026-07-28 (no handshake, server/discover, resultType,
 * Mcp-Method/Mcp-Name headers checked); anything else is served as before (initialize, ping, 2025-xx versions). Shared by the app-side server (src/mcp.ts) and the
 * owner-side server (src/mcp-owner.ts), which differ only in who may call, which tools exist and how they run.
 * Tool failures that are HttpErrors come back as tool results with isError and the API's error object; protocol
 * failures are JSON-RPC errors; anything else is -32603 naming the request id.
 */
export type McpEnv = { Bindings: Env; Variables: { requestId: string } };
/** Versions a client negotiates with initialize (the handshake era). */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
/** Versions served without a handshake: each request names its version in _meta. */
export const MODERN_VERSIONS = ["2026-07-28"];
export const ALL_VERSIONS = [...MODERN_VERSIONS, ...PROTOCOL_VERSIONS];
const META = "io.modelcontextprotocol/";
/** How long a client may cache tools/list and server/discover: the tools change only with a release or the caller's scope. */
const LIST_TTL_MS = 300_000;
const MAX_BODY = 2 * 1024 * 1024;

export interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }
export interface ToolCtx { ip: string; ownHost: string; origin: string; requestId: string }
export interface McpServerSpec<A> {
  /** Who is calling; throws HttpError 401/403 otherwise. May add headers to the 401 (WWW-Authenticate). */
  authenticate: (env: Env, req: Request) => Promise<A>;
  serverInfo: (a: A, env: Env) => { name: string; title: string; version: string };
  instructions: (a: A, ctx: ToolCtx) => string;
  tools: (a: A) => readonly ToolDef[];
  /** Every tool that exists, for the tools/call lookup: one the caller cannot use is refused by `run` with a reason, not "unknown". Default: `tools`. */
  knownTools?: (a: A) => readonly ToolDef[];
  run: (env: Env, a: A, name: string, args: Record<string, unknown>, ctx: ToolCtx) => Promise<unknown>;
  /** Extra headers on every answer (CORS for browser-based clients, say). */
  headers?: Record<string, string>;
}

interface Rpc { jsonrpc: "2.0"; id?: unknown; method: string; params?: unknown }
export const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version, mcp-method, mcp-name, accept", "Access-Control-Expose-Headers": "X-Courier-Request-Id, WWW-Authenticate" };

export function requireStr(args: Record<string, unknown>, k: string): string {
  const v = args[k];
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, "invalid_parameter", `${k} must be a non-empty string.`);
  return v.trim();
}
export function optStr(args: Record<string, unknown>, k: string): string | undefined {
  const v = args[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new HttpError(400, "invalid_parameter", `${k} must be a string.`);
  return v;
}
export function optInt(args: Record<string, unknown>, k: string, min: number, max: number, dflt: number): number {
  const v = args[k] ?? dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new HttpError(400, "invalid_parameter", `${k} must be an integer from ${min} to ${max}.`);
  return v;
}
export function optStrList(args: Record<string, unknown>, k: string, max = 20): string[] | undefined {
  const v = args[k];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === "string")) throw new HttpError(400, "invalid_parameter", `${k} must be a list of at most ${max} strings.`);
  return v as string[];
}

export function mcpServer<A>(spec: McpServerSpec<A>): Hono<McpEnv> {
  const extra = spec.headers ?? {};
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...extra, ...headers } });
  const rpcError = (id: unknown, code: number, message: string, status = 200, data?: unknown) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } }, status);
  const rpcResult = (id: unknown, result: unknown) => json({ jsonrpc: "2.0", id, result });
  const app = new Hono<McpEnv>();

  // Streamable HTTP asks servers to validate Origin on every request (DNS rebinding): our own origin, or a loopback client.
  app.use("*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (origin) {
      const url = new URL(c.req.url);
      const own = `https://${c.env.PUBLIC_HOST || url.host}`;
      let hn = ""; try { hn = new URL(origin).hostname; } catch { hn = ""; }
      if (origin !== own && origin !== url.origin && !["localhost", "127.0.0.1", "[::1]"].includes(hn)) return json({ error: "Origin not allowed." }, 403);
    }
    await next();
  });
  app.options("/", () => new Response(null, { status: 204, headers: { ...extra, "Access-Control-Max-Age": "86400" } }));
  app.get("/", () => json({ error: "This MCP server is stateless: POST JSON-RPC here; there is no event stream." }, 405, { Allow: "POST, OPTIONS" }));
  app.delete("/", () => new Response(null, { status: 405, headers: { ...extra, Allow: "POST, OPTIONS" } }));

  app.post("/", async (c) => {
    const url = new URL(c.req.url);
    const ownHost = c.env.PUBLIC_HOST || url.host;
    const ctx: ToolCtx = { ip: clientIp(c), ownHost, origin: `https://${ownHost}`, requestId: c.get("requestId") };
    // The caller first: an unauthenticated client learns nothing about the tools.
    let a: A;
    try { a = await spec.authenticate(c.env, c.req.raw); }
    catch (e) { if (e instanceof HttpError) return json(e.body(), e.statusCode, e.headers); throw e; }
    const pv = c.req.header("MCP-Protocol-Version");
    if (Number(c.req.header("Content-Length") ?? 0) > MAX_BODY) return rpcError(null, -32600, "Request too large.", 413);
    const text = await c.req.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BODY) return rpcError(null, -32600, "Request too large.", 413);
    let rpc: Rpc;
    try { rpc = JSON.parse(text) as Rpc; } catch { return rpcError(null, -32700, "Parse error: the body is not JSON.", 400); }
    if (Array.isArray(rpc)) return rpcError(null, -32600, "Batches are not supported; send one JSON-RPC request per POST.", 400);
    if (!rpc || typeof rpc !== "object" || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") return rpcError(null, -32600, "Invalid JSON-RPC 2.0 request.", 400);
    // A 2026-07-28 request is judged by its _meta (an unknown version there is -32022, which lets the client pick another);
    // the header alone is checked only for the handshake era.
    const peek = (rpc.params as { _meta?: unknown } | undefined)?._meta;
    const isModern = !!peek && typeof peek === "object" && `${META}protocolVersion` in (peek as object);
    if (!isModern && pv && !ALL_VERSIONS.includes(pv)) return json({ error: `Unsupported MCP-Protocol-Version ${pv}; supported: ${ALL_VERSIONS.join(", ")}.` }, 400);
    // No id: a notification, acknowledged and otherwise ignored. With an id: a request.
    if (rpc.id === undefined) return new Response(null, { status: 202, headers: extra });
    if (!(typeof rpc.id === "string" || (typeof rpc.id === "number" && Number.isInteger(rpc.id)) || rpc.id === null)) return rpcError(null, -32600, "id must be a string, an integer or null.", 400);
    const id = rpc.id;
    if (rpc.params !== undefined && (!rpc.params || typeof rpc.params !== "object" || Array.isArray(rpc.params))) return rpcError(id, -32602, "params must be an object.");
    const params = (rpc.params ?? {}) as Record<string, unknown>;
    const meta = params._meta && typeof params._meta === "object" && !Array.isArray(params._meta) ? (params._meta as Record<string, unknown>) : null;
    if (meta && `${META}protocolVersion` in meta) return modern(c.req.raw, id, rpc.method, params, meta, a, c.env, ctx);
    // A 2026-07-28 header without the _meta that era requires on every request.
    if (pv && MODERN_VERSIONS.includes(pv)) return rpcError(id, -32602, `A ${pv} request must carry _meta["${META}protocolVersion"] and _meta["${META}clientCapabilities"].`, 400);

    switch (rpc.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: spec.serverInfo(a, c.env), instructions: spec.instructions(a, ctx) });
      }
      case "ping": return rpcResult(id, {});
      case "tools/list": return rpcResult(id, { tools: spec.tools(a) });
      case "tools/call": return callTool(c.env, a, id, params, ctx, {});
      default: return rpcError(id, -32601, `Method not found: ${rpc.method}.`);
    }
  });

  /** One tools/call, the same in both eras but for resultType. */
  async function callTool(env: Env, a: A, id: unknown, params: Record<string, unknown>, ctx: ToolCtx, extraResult: Record<string, unknown>): Promise<Response> {
    const name = params.name;
    const tool = (spec.knownTools ?? spec.tools)(a).find((t) => t.name === name);
    if (typeof name !== "string" || !tool) return rpcError(id, -32602, `Unknown tool ${String(name)}.`);
    if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))) return rpcError(id, -32602, "arguments must be an object.");
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      const result = await spec.run(env, a, name, args, ctx);
      return rpcResult(id, { ...extraResult, content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false });
    } catch (e) {
      if (e instanceof HttpError) {
        const error: Record<string, unknown> = { ...e.body() };
        if (e.headers["Retry-After"]) error.retry_after = Number(e.headers["Retry-After"]);
        return rpcResult(id, { ...extraResult, content: [{ type: "text", text: JSON.stringify({ error }) }], structuredContent: { error }, isError: true });
      }
      console.error("mcp tool failure", ctx.requestId, e instanceof Error ? e.message : String(e));
      return rpcError(id, -32603, `Ownsend hit an unexpected error running ${name}. Request id ${ctx.requestId}.`);
    }
  }

  /** 2026-07-28: no handshake; every request names its version and capabilities in _meta and mirrors itself in headers. */
  async function modern(req: Request, id: unknown, method: string, params: Record<string, unknown>, meta: Record<string, unknown>, a: A, env: Env, ctx: ToolCtx): Promise<Response> {
    const version = meta[`${META}protocolVersion`];
    const caps = meta[`${META}clientCapabilities`];
    if (typeof version !== "string" || !caps || typeof caps !== "object" || Array.isArray(caps)) return rpcError(id, -32602, `_meta["${META}protocolVersion"] (a string) and _meta["${META}clientCapabilities"] (an object) are required.`, 400);
    if (!MODERN_VERSIONS.includes(version)) return rpcError(id, -32022, "Unsupported protocol version", 400, { supported: ALL_VERSIONS, requested: version });
    // The headers mirror the body so intermediaries can route without parsing it; a mismatch is refused.
    const header = (k: string) => { const v = req.headers.get(k); return v === null ? null : decodeSentinel(v); };
    const mismatch = (what: string) => rpcError(id, -32020, `Header mismatch: ${what}.`, 400);
    if (header("MCP-Protocol-Version") !== version) return mismatch("MCP-Protocol-Version must equal the request's protocol version");
    if (header("Mcp-Method") !== method) return mismatch("Mcp-Method must equal the request's method");
    if (method === "tools/call" && header("Mcp-Name") !== params.name) return mismatch("Mcp-Name must equal the tool's name");
    const info = { _meta: { [`${META}serverInfo`]: spec.serverInfo(a, env) } };
    switch (method) {
      case "server/discover":
        // The tools depend on who calls (the owner's scope), so caches keep this per authorization.
        return rpcResult(id, { resultType: "complete", supportedVersions: ALL_VERSIONS, capabilities: { tools: { listChanged: false } }, instructions: spec.instructions(a, ctx), ttlMs: LIST_TTL_MS, cacheScope: "private", ...info });
      case "tools/list": return rpcResult(id, { resultType: "complete", tools: spec.tools(a), ttlMs: LIST_TTL_MS, cacheScope: "private", ...info });
      case "tools/call": return callTool(env, a, id, params, ctx, { resultType: "complete", ...info });
      default: return rpcError(id, -32601, `Method not found: ${method}.`, 404);
    }
  }
  return app;
}

/** A header value as sent: plain, or Base64 in the `=?base64?…?=` sentinel for values that are not plain ASCII. */
function decodeSentinel(v: string): string {
  const m = /^=\?base64\?(.*)\?=$/i.exec(v.trim());
  if (!m) return v.trim();
  try { return new TextDecoder().decode(Uint8Array.from(atob(m[1]!), (ch) => ch.charCodeAt(0))); } catch { return v; }
}
