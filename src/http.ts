import type { Context } from "hono";

/** Error shape shared by /api/* and /app/api/* (spec §5). */
export interface ApiError { statusCode: number; name: string; message: string; details?: Record<string, unknown> }

export class HttpError extends Error {
  constructor(public statusCode: number, public name: string, message: string, public headers: Record<string, string> = {}, public details?: Record<string, unknown>) {
    super(message);
  }
  body(): ApiError { return { statusCode: this.statusCode, name: this.name, message: this.message, ...(this.details ? { details: this.details } : {}) }; }
}

export const notFound = (message = "No such route. See the compatibility contract page.") => new HttpError(404, "not_found", message);
export const internal = () => new HttpError(500, "internal_error", "Ownsend hit an unexpected error. The request id is in X-Courier-Request-Id.");

export function errorResponse(c: Context, e: unknown): Response {
  const err = e instanceof HttpError ? e : internal();
  if (!(e instanceof HttpError)) console.error("internal_error", c.get("requestId"), e instanceof Error ? e.stack ?? e.message : String(e));
  for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
  return c.json(err.body(), err.statusCode as 400);
}

/** Client IP as Cloudflare reports it. */
export const clientIp = (c: Context) => c.req.header("CF-Connecting-IP") ?? "";

/** `Content-Disposition: attachment` with an ASCII-only `filename` (controls, quotes and non-ASCII replaced) and the full name as `filename*` (RFC 5987). */
export function attachmentDisposition(name: string): string {
  const clean = [...name.replace(/[\x00-\x1f\x7f]/g, "_")].slice(0, 200).join("").replace(/\p{Surrogate}/gu, "_"); // by code point; a lone surrogate would make encodeURIComponent throw
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "attachment";
  const utf8 = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
