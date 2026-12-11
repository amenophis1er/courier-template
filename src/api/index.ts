import { sendBatch } from "../send/batch";
import { Hono } from "hono";
import type { Env } from "../env";
import { clientIp, notFound } from "../http";
import { authenticateKey, type Authed } from "../keys";
import { publicEmail } from "../log";
import { sendEmail } from "../send/send";
import { cancelScheduled, rescheduleEmail } from "../send/queued";
import { HttpError, attachmentDisposition } from "../http";
import { inboundObject, publicInbound, assertAppInbound, listAppInbound } from "../inbound";
import { verifyAttachmentLink } from "../attlinks";

/**
 * Public API, bearer keys (spec §5). Authentication resolves the key to its app; `POST /emails` is the send
 * endpoint; adds GET /emails/{id}. Everything else is 404 `not_found`.
 */
export type ApiEnv = { Bindings: Env; Variables: { requestId: string; authed: Authed } };
export const api = new Hono<ApiEnv>();

const objectHeaders = (o: { contentType: string; filename: string; size: number }) => ({ "Content-Type": o.contentType, "Content-Disposition": attachmentDisposition(o.filename), "Content-Length": String(o.size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });

// Attachment links in inbound webhooks (§3.7): the signature is the capability, so this route comes before the key check.
// Without a signature, the app's key works too, for messages delivered to that app.
api.get("/inbound/:id/attachments/:n", async (c) => {
  const n = Number(c.req.param("n"));
  if (!Number.isInteger(n) || n < 0) throw new HttpError(404, "not_found", "No such attachment.");
  if (c.req.query("sig") !== undefined || c.req.query("exp") !== undefined) {
    if (!(await verifyAttachmentLink(c.env, c.req.param("id"), n, c.req.query("exp"), c.req.query("sig")))) throw new HttpError(404, "not_found", "This link is not valid or has expired.");
  } else {
    const authed = await authenticateKey(c.env, c.req.header("Authorization"), clientIp(c));
    await assertAppInbound(c.env, c.req.param("id"), authed.app.id);
  }
  const o = await inboundObject(c.env, c.req.param("id"), { attachment: n });
  return new Response(o.body, { headers: { "Content-Type": o.contentType, "Content-Disposition": attachmentDisposition(o.filename), "Content-Length": String(o.size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
});

api.use("*", async (c, next) => {
  c.set("authed", await authenticateKey(c.env, c.req.header("Authorization"), clientIp(c)));
  await next();
});

// Resend's batch: up to 100 emails, strict or permissive validation, ids in request order.
api.post("/emails/batch", async (c) => {
  const out = await sendBatch(c.env, c.get("authed"), c.req.raw, clientIp(c), { ownHost: new URL(c.req.url).host });
  return c.json(out.body, out.status as 200);
});

api.post("/emails", async (c) => {
  const out = await sendEmail(c.env, c.get("authed"), c.req.raw, clientIp(c), { ownHost: new URL(c.req.url).host });
  for (const [k, v] of Object.entries(out.headers ?? {})) c.header(k, v);
  return c.json(out.body, out.status as 200);
});

// §5.2: an app reads its own emails only; others are 404, never 403.
api.get("/emails/:id", async (c) => c.json(await publicEmail(c.env, c.req.param("id"), c.get("authed").app.id)));

// Scheduled sends, as on Resend: a new time, or cancel, while the email has not left.
api.patch("/emails/:id", async (c) => {
  let body: unknown;
  try { body = await c.req.json(); } catch { throw new HttpError(400, "invalid_parameter", "The request body must be a JSON object."); }
  return c.json(await rescheduleEmail(c.env, c.req.param("id"), c.get("authed").app.id, body));
});
api.post("/emails/:id/cancel", async (c) => c.json(await cancelScheduled(c.env, c.req.param("id"), c.get("authed").app.id)));

// the app's inbound messages, newest first or (after=) oldest first for pollers.
api.get("/inbound", async (c) => c.json(await listAppInbound(c.env, c.get("authed").app.id, { limit: c.req.query("limit"), before: c.req.query("before"), after: c.req.query("after") })));
// an app reads the inbound messages routed to it, in full, until they expire.
api.get("/inbound/:id", async (c) => c.json(await publicInbound(c.env, c.req.param("id"), c.get("authed").app.id, c.env.PUBLIC_HOST || new URL(c.req.url).host)));
api.get("/inbound/:id/raw", async (c) => {
  await assertAppInbound(c.env, c.req.param("id"), c.get("authed").app.id);
  const o = await inboundObject(c.env, c.req.param("id"), { raw: true });
  return new Response(o.body, { headers: objectHeaders(o) });
});

api.all("*", () => { throw notFound(); });
