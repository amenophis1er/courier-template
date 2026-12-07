import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { errorResponse } from "../src/http";
import { api, type ApiEnv } from "../src/api/index";
import type { Env } from "../src/env";
import { storeToken } from "../src/token";
import { outbound, type FetchLike } from "../src/outbound";
import { dash } from "./dash";

export const E = env as Env;
export const IP = "198.51.100.77";
export const ACCOUNT = "acct0123456789abcdef";
export const MESSAGE_ID = "<m1@example.com>";

/** Fake api.cloudflare.com: records requests, answers per `plan`. */
export interface Plan { status?: number; result?: Partial<CfResult>; errors?: { code: number; message: string }[]; delay?: number; throw?: boolean; raw?: string }
export interface CfResult { message_id: string; delivered: string[]; queued: string[]; permanent_bounces: string[]; suppressed_recipients: string[] }
export const calls: { url: string; init: RequestInit; body: any }[] = [];
let plan: Plan | ((body: any) => Plan) = {};
export function cfPlan(p: Plan | ((body: any) => Plan)) { plan = p; }

/** Non-Cloudflare URLs (webhook endpoints, GraphQL) are answered by this hook; tests set it. */
export let otherFetch: FetchLike | null = null;
export function onOther(f: FetchLike | null) { otherFetch = f; }
/** A fake for the rest of the Cloudflare API (CR-7): consulted first for any api.cloudflare.com URL; `undefined` falls through to the send fake. */
export let cfFetch: FetchLike | null = null;
export function onCf(f: FetchLike | null) { cfFetch = f; }

export const fakeFetch: FetchLike = async (input, init) => {
  const url = String(input);
  if (url.startsWith("https://api.cloudflare.com/client/v4/") && cfFetch) {
    const r = await cfFetch(input, init);
    if (r) return r;
  }
  if (!url.startsWith("https://api.cloudflare.com/client/v4/accounts/") || !/\/email\/sending\/send$/.test(new URL(url).pathname)) {
    if (!otherFetch) throw new Error(`unexpected outbound call ${url}`);
    return otherFetch(input, init);
  }
  const body = init?.body ? JSON.parse(init.body as string) : null;
  calls.push({ url, init: init ?? {}, body });
  const p = typeof plan === "function" ? plan(body) : plan;
  if (p.delay) await new Promise<void>((res, rej) => { const t = setTimeout(res, p.delay); init?.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }); });
  if (p.throw) throw new TypeError("fetch failed");
  if (p.raw !== undefined) return new Response(p.raw, { status: p.status ?? 200 });
  if (p.errors) return Response.json({ success: false, errors: p.errors, messages: [], result: null }, { status: p.status ?? 400 });
  const to: string[] = Array.isArray(body?.to) ? body.to.map((a: any) => (typeof a === "string" ? a : a.address)) : [];
  const cc: string[] = (body?.cc ?? []).map((a: any) => a.address);
  const bcc: string[] = (body?.bcc ?? []).map((a: any) => a.address);
  const result: CfResult = { message_id: MESSAGE_ID, delivered: [], queued: [...to, ...cc, ...bcc], permanent_bounces: [], suppressed_recipients: [], ...p.result };
  return Response.json({ success: true, errors: [], messages: [], result }, { status: p.status ?? 200 });
};

outbound.fetch = (i, init) => fakeFetch(i, init);

/** The API behind a small harness (request id, error shape). */
const t = new Hono<ApiEnv>();
t.use("*", async (c, next) => { c.set("requestId", "req_TEST"); await next(); });
t.onError((e, c) => errorResponse(c, e));
t.route("/api", api);

export const BASE = "https://courier.example.com";

export async function call(key: string | null, body: unknown, headers: Record<string, string> = {}, method = "POST", path = "/api/emails") {
  const h: Record<string, string> = { "CF-Connecting-IP": IP, ...headers };
  if (key) h.Authorization = `Bearer ${key}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await t.request(`${BASE}${path}`, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

export async function connect() {
  await storeToken(E, "cf-test-token-value", ACCOUNT, { sub: "sub-owner", ip: IP });
}

export async function appWithKey(opts: { name?: string; grants?: string[]; patch?: Record<string, unknown> } = {}) {
  const r = await dash("POST", "/api/apps", { name: opts.name ?? "shop", grants: opts.grants ?? ["dom_a"] });
  if (r.status !== 201) throw new Error(`app create ${r.status} ${JSON.stringify(r.body)}`);
  const { app, key } = r.body as { app: { id: string }; key: string };
  if (opts.patch) { const p = await dash("PATCH", `/api/apps/${app.id}`, opts.patch); if (p.status !== 200) throw new Error(`patch ${p.status} ${JSON.stringify(p.body)}`); }
  return { app, key };
}

export const msg = (over: Record<string, unknown> = {}) => ({ from: "Shop <orders@a.example.com>", to: ["Ann <ann@example.org>"], subject: "Order 1", text: "hi", ...over });

export function resetFake() { calls.length = 0; plan = {}; otherFetch = null; cfFetch = null; }

/** A live key for the system app (the dashboard never mints one; CR-7's sync does). */
export async function systemKey() {
  const { mintKey } = await import("../src/keys");
  const k = await mintKey();
  const now = new Date().toISOString();
  await E.DB.prepare("INSERT INTO keys (id, app_id, prefix, hash, state, created_at, updated_at) VALUES (?1, 'app_system', ?2, ?3, 'active', ?4, ?4)").bind("key_sys_" + k.prefix.slice(-8), k.prefix, k.hash, now).run();
  return k.full;
}

/** A send as the system app, the way notices and the wizard do it (CR-9): no key, straight into sendEmail. */
export async function systemCall(body: unknown, headers: Record<string, string> = {}) {
  const { sendEmail } = await import("../src/send/send");
  const { systemAuthed } = await import("../src/notices");
  const { HttpError } = await import("../src/http");
  const authed = (await systemAuthed(E))!;
  const req = new Request(`${BASE}/api/emails`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  try { const out = await sendEmail(E, authed, req, IP, { ownHost: new URL(BASE).host }); return { status: out.status, body: out.body as any }; }
  catch (e) { if (e instanceof HttpError) return { status: e.statusCode, body: { statusCode: e.statusCode, name: e.name, message: e.message } as any }; throw e; }
}
