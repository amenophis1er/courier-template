import type { Env } from "./env";
import { keyBytes, toBase64Url, constantTimeEqual } from "./crypto";

/**
 * Signed attachment links for inbound webhooks (spec §3.7, rule 12): minted per delivery attempt, 15 minutes, HMAC-SHA256 with
 * key material derived from ENCRYPTION_KEY. The signature is the capability: the public route needs no bearer key.
 */
export const ATTACHMENT_LINK_TTL_S = 15 * 60;

const te = new TextEncoder();
async function key(env: Env) {
  const raw = await keyBytes(env);
  const material = new Uint8Array(raw.length + 4);
  material.set(te.encode("att:"), 0); material.set(raw, 4); // domain separation from the AES use of the same secret
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function sig(env: Env, inboundId: string, n: number, exp: number) {
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await key(env), te.encode(`${inboundId}.${n}.${exp}`))));
}

export async function mintAttachmentUrl(env: Env, host: string, inboundId: string, n: number, nowS = Math.floor(Date.now() / 1000)): Promise<string> {
  const exp = nowS + ATTACHMENT_LINK_TTL_S;
  return `https://${host}/api/inbound/${encodeURIComponent(inboundId)}/attachments/${n}?exp=${exp}&sig=${await sig(env, inboundId, n, exp)}`;
}

/** True when the signature matches and the link has not expired. */
export async function verifyAttachmentLink(env: Env, inboundId: string, n: number, exp: string | undefined, s: string | undefined, nowS = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!exp || !s || !/^\d{1,12}$/.test(exp) || !Number.isInteger(n) || n < 0) return false;
  if (Number(exp) < nowS) return false;
  return constantTimeEqual(await sig(env, inboundId, n, Number(exp)), s);
}

/** Rewrites `data.inbound.attachments[].url` in an inbound.received payload for one delivery attempt. Unknown shapes pass through. */
/**
 * The hostname background jobs name in links and webhooks: PUBLIC_HOST when set, else the host the dashboard was last
 * opened on (remembered by the /app gate), else nothing (links are then null). Deploy-button installs set no PUBLIC_HOST.
 */
export async function publicHost(env: Env): Promise<string | undefined> {
  if (env.PUBLIC_HOST) return env.PUBLIC_HOST;
  return (await env.KV.get("host:v1")) ?? undefined;
}

/**
 * The Worker's own script name. The deploy form lets the project be renamed (`courier-acme` when the repo name `courier`
 * is taken) while the variable WORKER_NAME keeps its default, so the name is learnt from the workers.dev address when
 * there is one: `<script>.<subdomain>.workers.dev`. The Access setup checks the script exists under it and the Email
 * Routing catch-all points at it. Precedence: the workers.dev host of this request, the one remembered from an earlier
 * request, then the variable.
 */
export function workerNameFromHost(host: string | undefined): string | undefined {
  const m = host?.toLowerCase().match(/^([a-z0-9][a-z0-9-]*)\.[a-z0-9-]+\.workers\.dev$/);
  return m?.[1];
}
export async function workerName(env: Env, host?: string): Promise<string> {
  return workerNameFromHost(host) ?? (await env.KV.get("worker:v1")) ?? env.WORKER_NAME ?? "courier";
}

/** Remembers the dashboard's host for publicHost() (a no-op when PUBLIC_HOST is set) and the script name a workers.dev host reveals. */
export async function rememberHost(env: Env, host: string): Promise<void> {
  if (!host || host.startsWith("localhost")) return;
  const name = workerNameFromHost(host);
  if (name && (await env.KV.get("worker:v1")) !== name) await env.KV.put("worker:v1", name);
  if (env.PUBLIC_HOST) return;
  if ((await env.KV.get("host:v1")) !== host) await env.KV.put("host:v1", host);
}

export async function mintInboundLinks(env: Env, body: string, host: string | undefined): Promise<string> {
  let p: { data?: { inbound?: { id?: unknown; attachments?: { n?: unknown; url?: unknown }[] } } };
  try { p = JSON.parse(body); } catch { return body; }
  const inb = p?.data?.inbound;
  if (!inb || typeof inb.id !== "string" || !Array.isArray(inb.attachments)) return body;
  for (const a of inb.attachments) {
    if (!a || typeof a !== "object" || typeof a.n !== "number") continue;
    a.url = host ? await mintAttachmentUrl(env, host, inb.id, a.n) : null;
  }
  return JSON.stringify(p);
}
