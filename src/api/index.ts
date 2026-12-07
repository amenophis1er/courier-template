import { Hono } from "hono";
import type { Env } from "../env";
import { clientIp, notFound } from "../http";
import { authenticateKey, type Authed } from "../keys";
import { publicEmail } from "../log";
import { sendEmail } from "../send/send";
import { HttpError, attachmentDisposition } from "../http";
import { inboundObject } from "../inbound";
import { verifyAttachmentLink } from "../attlinks";

/**
 * Public API, bearer keys (spec §5). Authentication resolves the key to its app (CR-4); `POST /emails` is the send
 * endpoint (CR-5); CR-6 adds GET /emails/{id}. Everything else is 404 `not_found`.
 */
export type ApiEnv = { Bindings: Env; Variables: { requestId: string; authed: Authed } };
export const api = new Hono<ApiEnv>();

// Attachment links in inbound webhooks (§3.7): the signature is the capability, so this route comes before the key check.
api.get("/inbound/:id/attachments/:n", async (c) => {
  const n = Number(c.req.param("n"));
  if (!(await verifyAttachmentLink(c.env, c.req.param("id"), n, c.req.query("exp"), c.req.query("sig")))) throw new HttpError(404, "not_found", "This link is not valid or has expired.");
  const o = await inboundObject(c.env, c.req.param("id"), { attachment: n });
  return new Response(o.body, { headers: { "Content-Type": o.contentType, "Content-Disposition": attachmentDisposition(o.filename), "Content-Length": String(o.size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
});

api.use("*", async (c, next) => {
  c.set("authed", await authenticateKey(c.env, c.req.header("Authorization"), clientIp(c)));
  await next();
});

api.post("/emails", async (c) => {
  const out = await sendEmail(c.env, c.get("authed"), c.req.raw, clientIp(c), { ownHost: new URL(c.req.url).host });
  for (const [k, v] of Object.entries(out.headers ?? {})) c.header(k, v);
  return c.json(out.body, out.status as 200);
});

// §5.2: an app reads its own emails only; others are 404, never 403.
api.get("/emails/:id", async (c) => c.json(await publicEmail(c.env, c.req.param("id"), c.get("authed").app.id)));

api.all("*", () => { throw notFound(); });
