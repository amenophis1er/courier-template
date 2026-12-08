import type { Env } from "./env";
import { getCredentials, type Credentials } from "./token";

/**
 * Cloudflare API client. Calls are account-scoped with the owner's stored token (spec §1, §3.1). `fetchImpl` is
 * injectable so tests can stand in for api.cloudflare.com without touching globals.
 */
export const CF_API = "https://api.cloudflare.com/client/v4";
import { outbound, type FetchLike } from "./outbound";
export type { FetchLike };

export interface CfErrorItem { code: number; message: string }
export interface CfEnvelope<T> { success: boolean; errors: CfErrorItem[]; messages: unknown[]; result: T }

export class CfError extends Error {
  constructor(public status: number, public errors: CfErrorItem[], public bodyText: string) {
    super(errors[0]?.message ?? `Cloudflare API ${status}`);
  }
  get code(): number | null { return this.errors[0]?.code ?? null; }
}

/** Thrown when the call produced no usable response: timeout, network error, or an unparseable body. */
export class CfTransportError extends Error {}

export interface CfCallOptions { timeoutMs?: number; fetchImpl?: FetchLike; creds?: Credentials }

export async function cfCall<T>(env: Env, method: string, path: string, body?: unknown, opts: CfCallOptions = {}): Promise<{ status: number; result: T; raw: CfEnvelope<T> }> {
  const creds = opts.creds ?? (await getCredentials(env));
  const fetchImpl = opts.fetchImpl ?? outbound.fetch;
  const url = `${CF_API}${path.replace("{account_id}", creds.accountId)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    // The deadline covers the body too: a stalled body is as unknown as a stalled connection.
    text = await readCapped(res, 1024 * 1024);
  } catch (e) {
    throw new CfTransportError(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
  let parsed: CfEnvelope<T> | null = null;
  try { parsed = JSON.parse(text) as CfEnvelope<T>; } catch { parsed = null; }
  // A 2xx we cannot read is not a refusal: the request may have been accepted.
  if (res.ok && !parsed) throw new CfTransportError(`Cloudflare API ${res.status} with an unreadable body`);
  if (res.status >= 500 && !parsed) throw new CfTransportError(`Cloudflare API ${res.status} with no JSON body`);
  if (!parsed) throw new CfError(res.status, [{ code: 0, message: "non-JSON response" }], text.slice(0, 1024));
  if (!res.ok || !parsed.success) throw new CfError(res.status, parsed.errors ?? [], text.slice(0, 4096));
  return { status: res.status, result: parsed.result, raw: parsed };
}

/** Email Sending send response (REST), as the spike recorded it (02 §2). */
export interface SendResult { message_id: string; delivered: string[]; queued: string[]; permanent_bounces: string[]; suppressed_recipients: string[] }

export async function readCapped(res: Response, cap: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) { await reader.cancel().catch(() => {}); throw new Error("response body over cap"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return new TextDecoder().decode(out);
}

/** Cloudflare 10208: the account is on Workers Free, where Email Sending delivers only to verified destination addresses. */
export const PLAN_RESTRICTED = 10208;
export const PLAN_RESTRICTED_TEXT = "This Cloudflare account is on the Workers Free plan, where Email Sending only delivers to verified destination addresses. Courier needs the Workers Paid plan (5 USD a month, 3,000 emails included) to send to anyone: upgrade under Workers & Pages → Plans, then retry.";
