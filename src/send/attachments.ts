import { HttpError } from "../http";
import { checkOutboundUrl } from "../urlpolicy";
import { toBase64 } from "../crypto";
import type { Attachment } from "./request";
import { outbound, type FetchLike } from "../outbound";

export const ATTACHMENT_FETCH_TIMEOUT_MS = 10_000;

/**
 * Resolves `path` attachments under the SSRF policy (spec §8): https, name-based host checks, no redirects, 10 s,
 * streamed under a byte cap shared by all attachments. Returns attachments with `content` filled and `size` set.
 */
export async function resolveAttachments(atts: Attachment[], ownHost: string | undefined, capBytes: number, fetchImpl: FetchLike = outbound.fetch): Promise<Attachment[]> {
  // `capBytes` is the raw-byte allowance for everything (inline sizes already known); fetched bytes are checked raw here and again base64-inflated by the caller.
  let remaining = capBytes - atts.reduce((n, a) => n + a.size, 0);
  const out: Attachment[] = [];
  for (const [i, a] of atts.entries()) {
    if (!a.path) { out.push(a); continue; }
    const field = `attachments[${i}].path`;
    const url = checkOutboundUrl(a.path, field, ownHost);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ATTACHMENT_FETCH_TIMEOUT_MS);
    let bytes: Uint8Array;
    let type: string | null = null;
    try {
      const res = await fetchImpl(url, { redirect: "manual", signal: ctrl.signal, headers: { Accept: "*/*" } });
      if (res.status >= 300 && res.status < 400) throw new HttpError(422, "validation_error", `${field} redirected; Ownsend does not follow redirects.`);
      if (!res.ok) throw new HttpError(422, "validation_error", `${field} could not be fetched (HTTP ${res.status}).`);
      type = res.headers.get("content-type")?.split(";")[0].trim() || null;
      bytes = await readCapped(res, remaining, field);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(422, "validation_error", `${field} could not be fetched (${ctrl.signal.aborted ? "timed out" : "network error"}).`);
    } finally {
      clearTimeout(timer);
    }
    remaining -= bytes.length;
    out.push({ ...a, content: toBase64(bytes), size: bytes.length, content_type: a.content_type ?? (type && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : null) });
  }
  return out;
}

async function readCapped(res: Response, cap: number, field: string): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) { await reader.cancel().catch(() => {}); throw new HttpError(422, "validation_error", `${field} pushes the message over the 25 MiB limit.`); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
