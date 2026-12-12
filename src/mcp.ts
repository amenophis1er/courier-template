import { publishedTemplates } from "./templates";
import type { Env } from "./env";
import { HttpError } from "./http";
import { authenticateKey, type Authed } from "./keys";
import { cancelScheduled, rescheduleEmail } from "./send/queued";
import { sendEmail } from "./send/send";
import { publicEmail } from "./log";
import { publicInbound, listAppInbound } from "./inbound";
import { mcpServer, requireStr, PROTOCOL_VERSIONS } from "./mcp-transport";

/**
 * App-side MCP server: the public API as tools. One endpoint, POST /mcp, the app key in `Authorization: Bearer`
 * exactly as for /api; the key scopes everything (an app sees its own emails and the inbound messages delivered to its
 * webhook, nothing else). The transport lives in mcp-transport.ts.
 *   claude mcp add --transport http ownsend https://<host>/mcp --header "Authorization: Bearer <key>"
 */
export { PROTOCOL_VERSIONS };

const ADDR = { type: "string", description: "An address, with or without a display name: `ann@example.org` or `Ann <ann@example.org>`." };
const ADDR_LIST = { oneOf: [ADDR, { type: "array", items: ADDR, maxItems: 50 }], description: "One address or a list of them." };

export const TOOLS = [
  {
    name: "send_email",
    description: "Send a transactional email through Ownsend from one of this app's granted domains. Same contract as POST /api/emails: the sender domain must be verified and granted to the app; suppressed recipients are dropped and reported. Returns the Ownsend id and the RFC Message-ID.",
    inputSchema: {
      type: "object",
      properties: {
        from: { ...ADDR, description: "Sender, on a domain this app may send from." },
        to: ADDR_LIST, cc: ADDR_LIST, bcc: ADDR_LIST,
        reply_to: ADDR,
        subject: { type: "string", maxLength: 998, description: "Required unless the template has a default subject." },
        text: { type: "string", description: "Plain-text body. Give text, html or both, or a template." },
        html: { type: "string", description: "HTML body." },
        template: { type: "object", description: "Send a published template instead of html/text (list_templates shows them): its id or alias, and values for its variables. Its subject, from and reply_to apply when you leave them out.", properties: { id: { type: "string" }, variables: { type: "object", additionalProperties: { type: ["string", "number"] } } }, required: ["id"] },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra headers, e.g. In-Reply-To and References for threading." },
        tags: { type: "array", items: { type: "object", properties: { name: { type: "string" }, value: { type: "string" } }, required: ["name", "value"] } },
        scheduled_at: { type: "string", description: "Send later instead of now: ISO 8601 (2026-08-05T11:52:01Z) or words such as \"in 10 min\", \"tomorrow at 9am\" or \"Friday at 3pm ET\" (no zone: UTC), at most 30 days ahead. The email is charged now and can be rescheduled or canceled until it leaves." },
        idempotency_key: { type: "string", minLength: 1, maxLength: 256, pattern: "^[\\x21-\\x7e]+$", description: "Printable ASCII. Same key within 24 hours replays the first answer instead of sending again (the result then carries replayed: true)." },
      },
      required: ["to"],
    },
  },
  {
    name: "list_templates",
    description: "The published email templates send_email can use (template: {id, variables}): id, alias, name, default subject and the variables each takes, with their type and fallback.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_email",
    description: "Read one email this app sent: addresses, subject, bodies while retained, and per-recipient delivery status.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The Ownsend id, em_…" } }, required: ["id"] },
  },
  {
    name: "list_emails",
    description: "The most recent emails this app sent, newest first: id, state, from, subject, recipient count, Message-ID, created_at. Use get_email for one in full.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, before: { type: "string", description: "Paging cursor: the next_before value of the previous page, or an ISO time to start before." } } },
  },
  {
    name: "reschedule_email",
    description: "Give a scheduled email of this app a new time, while it has not left. Same forms as send_email's scheduled_at; \"now\" sends it at once.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The Ownsend id, em_…" }, scheduled_at: { type: "string" } }, required: ["id", "scheduled_at"] },
  },
  {
    name: "cancel_email",
    description: "Cancel a scheduled email of this app before it leaves: nothing is sent and its recipients are refunded to the daily budget. A canceled email cannot be rescheduled.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The Ownsend id, em_…" } }, required: ["id"] },
  },
  {
    name: "get_inbound",
    description: "Read one inbound message routed to this app, in full: parsed headers, text and html, authentication results, structured addresses and attachment links. Available until the message expires.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The inbound id, in_…" } }, required: ["id"] },
  },
  {
    name: "list_inbound",
    description: "List the inbound messages routed to this app (summaries; read one with get_inbound), while their stored content lasts. Without a cursor or with before: newest first. With after: oldest first from just after that cursor, for polling: keep next_after and pass it next time to see each message once (after=ic_0 starts from the oldest).",
    inputSchema: { type: "object", properties: {
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      before: { type: "string", description: "A next_before cursor, an item's cursor, or an inbound id: older messages than it." },
      after: { type: "string", description: "A next_after cursor, an item's cursor, or an inbound id: newer messages than it, oldest first." },
    } },
  },
] as const;

type ToolName = (typeof TOOLS)[number]["name"];
const isTool = (n: unknown): n is ToolName => TOOLS.some((t) => t.name === n);

async function runTool(env: Env, authed: Authed, name: ToolName, args: Record<string, unknown>, ip: string, ownHost: string): Promise<unknown> {
  switch (name) {
    case "send_email": {
      const { idempotency_key, ...body } = args;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (idempotency_key !== undefined) {
        // The REST route gets this as an HTTP header, which cannot carry control characters; the tool argument can, so check here.
        if (typeof idempotency_key !== "string" || !/^[\x21-\x7e]{1,256}$/.test(idempotency_key)) throw new HttpError(400, "invalid_idempotency_key", "idempotency_key must be 1 to 256 printable ASCII characters.");
        headers["Idempotency-Key"] = idempotency_key;
      }
      const req = new Request(`https://${ownHost}/api/emails`, { method: "POST", headers, body: JSON.stringify(body) });
      const out = await sendEmail(env, authed, req, ip, { ownHost }); // refusals throw HttpError
      return out.headers?.["Idempotent-Replayed"] ? { ...out.body, replayed: true } : out.body;
    }
    case "list_templates": return { templates: await publishedTemplates(env) };
    case "get_email": return publicEmail(env, requireStr(args, "id"), authed.app.id);
    case "reschedule_email": return rescheduleEmail(env, requireStr(args, "id"), authed.app.id, { scheduled_at: requireStr(args, "scheduled_at") });
    case "cancel_email": return cancelScheduled(env, requireStr(args, "id"), authed.app.id);
    case "get_inbound": return publicInbound(env, requireStr(args, "id"), authed.app.id, ownHost);
    case "list_inbound": return listAppInbound(env, authed.app.id, { limit: args.limit, before: args.before, after: args.after });
    case "list_emails": {
      const rawLimit = args.limit ?? 20;
      if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) throw new HttpError(400, "invalid_parameter", "limit must be an integer from 1 to 50.");
      const limit = rawLimit;
      // Cursor: "<created_at>|<id>" as returned in next_before, or a bare ISO time (normalised to UTC) to start before.
      let beforeAt: string | null = null; let beforeId: string | null = null;
      if (args.before !== undefined && args.before !== null) {
        if (typeof args.before !== "string" || !args.before.trim()) throw new HttpError(400, "invalid_parameter", "before must be a next_before cursor or an ISO time.");
        const [at, id] = args.before.split("|");
        const t = Date.parse(at);
        if (Number.isNaN(t)) throw new HttpError(400, "invalid_parameter", "before must be a next_before cursor or an ISO time.");
        beforeAt = id ? at : new Date(t).toISOString(); beforeId = id ?? null;
      }
      const rows = await env.DB.prepare(
        `SELECT id, state, from_addr, from_name, subject, recipient_count, rfc_message_id, created_at FROM attempts
         WHERE app_id = ?1 AND (?2 IS NULL OR created_at < ?2 OR (?3 IS NOT NULL AND created_at = ?2 AND id < ?3))
         ORDER BY created_at DESC, id DESC LIMIT ?4`,
      ).bind(authed.app.id, beforeAt, beforeId, limit + 1).all<{ id: string; state: string; from_addr: string; from_name: string | null; subject: string; recipient_count: number; rfc_message_id: string | null; created_at: string }>();
      const page = rows.results.slice(0, limit);
      const data = page.map((a) => ({ id: a.id, state: a.state, from: a.from_name ? `${a.from_name} <${a.from_addr}>` : a.from_addr, subject: a.subject, recipients: a.recipient_count, message_id: a.rfc_message_id, created_at: a.created_at }));
      const last = page[page.length - 1];
      const hasMore = rows.results.length > limit;
      return { object: "list", data, has_more: hasMore, next_before: hasMore && last ? `${last.created_at}|${last.id}` : null };
    }
  }
}


export const mcp = mcpServer<Authed>({
  authenticate: (env, req) => authenticateKey(env, req.headers.get("Authorization") ?? undefined, req.headers.get("CF-Connecting-IP") ?? ""),
  serverInfo: (a, env) => ({ name: "ownsend", title: `Ownsend (${a.app.name})`, version: env.COURIER_VERSION }),
  instructions: (a, ctx) => `Transactional email for the app "${a.app.name}" on ${ctx.ownHost}. send_email sends from this app's granted domains, with its own body or a published template (list_templates), now or at a scheduled_at (reschedule_email and cancel_email change it until it leaves); get_email, list_emails, list_inbound and get_inbound read what this app sent or received (list_inbound with after= polls for new mail). Nothing outside this app is visible.`,
  tools: () => TOOLS,
  run: (env, a, name, args, ctx) => runTool(env, a, name as ToolName, args, ctx.ip, ctx.ownHost),
});
