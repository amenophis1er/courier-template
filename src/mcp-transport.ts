import { Hono } from "hono";
import type { Env } from "./env";
import { HttpError, clientIp } from "./http";

/**
 * MCP over the Streamable HTTP transport in its stateless form: one JSON-RPC 2.0 request per POST, JSON answers,
 * no sessions, no server-to-client stream (GET/DELETE 405). Shared by the app-side server (src/mcp.ts) and the
 * owner-side server (src/mcp-owner.ts), which differ only in who may call, which tools exist and how they run.
 * Tool failures that are HttpErrors come back as tool results with isError and the API's error object; protocol
 * failures are JSON-RPC errors; anything else is -32603 naming the request id.
 */
export type McpEnv = { Bindings: Env; Variables: { requestId: string } };
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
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
export const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version, accept", "Access-Control-Expose-Headers": "X-Courier-Request-Id, WWW-Authenticate" };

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
  const rpcError = (id: unknown, code: number, message: string, status = 200) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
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
    if (pv && !PROTOCOL_VERSIONS.includes(pv)) return json({ error: `Unsupported MCP-Protocol-Version ${pv}; supported: ${PROTOCOL_VERSIONS.join(", ")}.` }, 400);
    if (Number(c.req.header("Content-Length") ?? 0) > MAX_BODY) return rpcError(null, -32600, "Request too large.", 413);
    const text = await c.req.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BODY) return rpcError(null, -32600, "Request too large.", 413);
    let rpc: Rpc;
    try { rpc = JSON.parse(text) as Rpc; } catch { return rpcError(null, -32700, "Parse error: the body is not JSON.", 400); }
    if (Array.isArray(rpc)) return rpcError(null, -32600, "Batches are not supported; send one JSON-RPC request per POST.", 400);
    if (!rpc || typeof rpc !== "object" || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") return rpcError(null, -32600, "Invalid JSON-RPC 2.0 request.", 400);
    // No id: a notification, acknowledged and otherwise ignored. With an id: a request.
    if (rpc.id === undefined) return new Response(null, { status: 202, headers: extra });
    if (!(typeof rpc.id === "string" || (typeof rpc.id === "number" && Number.isInteger(rpc.id)) || rpc.id === null)) return rpcError(null, -32600, "id must be a string, an integer or null.", 400);
    const id = rpc.id;
    if (rpc.params !== undefined && (!rpc.params || typeof rpc.params !== "object" || Array.isArray(rpc.params))) return rpcError(id, -32602, "params must be an object.");
    const params = (rpc.params ?? {}) as Record<string, unknown>;

    switch (rpc.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: spec.serverInfo(a, c.env), instructions: spec.instructions(a, ctx) });
      }
      case "ping": return rpcResult(id, {});
      case "tools/list": return rpcResult(id, { tools: spec.tools(a) });
      case "tools/call": {
        const name = params.name;
        const tool = (spec.knownTools ?? spec.tools)(a).find((t) => t.name === name);
        if (typeof name !== "string" || !tool) return rpcError(id, -32602, `Unknown tool ${String(name)}.`);
        if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))) return rpcError(id, -32602, "arguments must be an object.");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        try {
          const result = await spec.run(c.env, a, name, args, ctx);
          return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false });
        } catch (e) {
          if (e instanceof HttpError) {
            const error: Record<string, unknown> = { ...e.body() };
            if (e.headers["Retry-After"]) error.retry_after = Number(e.headers["Retry-After"]);
            return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ error }) }], structuredContent: { error }, isError: true });
          }
          console.error("mcp tool failure", ctx.requestId, e instanceof Error ? e.message : String(e));
          return rpcError(id, -32603, `Courier hit an unexpected error running ${name}. Request id ${ctx.requestId}.`);
        }
      }
      default: return rpcError(id, -32601, `Method not found: ${rpc.method}.`);
    }
  });
  return app;
}
