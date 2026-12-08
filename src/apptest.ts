import type { Env } from "./env";
import { HttpError } from "./http";
import { nowIso } from "./ids";
import { sha256Hex } from "./crypto";
import { auditStatement } from "./access";
import { sendEmail } from "./send/send";
import { dashboardEmail } from "./log";
import { parseAddress, type Body, str } from "./validate";
import { keyIsLive, type AppRow, type KeyRow } from "./keys";
import { grantedDomains } from "./apps";
import { RESEND_LOCK_MS } from "./setup";

/**
 * A test message sent as an app, with one of its live keys: the add-app wizard's last step, and later a
 * button on the app itself. The same send the owner's service will make: it goes through sendEmail with the app's key,
 * so grants, budget, recipient restriction and the kill switch apply, and it is in the Log like any other attempt.
 * State per app in KV `apptest:v1:<app id>`: one record per recipient (replay semantics as the first-run test: the same
 * recipient within the key's day repeats the earlier message unless that one ended not delivered, stale, swept or was
 * refused), a claim saved before the send (a crash or a lost response resumes the same key, never a second mail), and a
 * 60 s resend lock.
 */
interface Rec { to: string; sent_at: string | null; idempotency_key: string | null; attempt_id: string | null; generation: number; next: number }
interface State { tests: Record<string, Rec>; current: string | null; claim: { key: string; hash: string; to: string; generation: number } | null; lock_until: string | null }
const EMPTY: State = { tests: {}, current: null, claim: null, lock_until: null };
const KEY = (appId: string) => `apptest:v1:${appId}`;
const FINAL_NOT_DELIVERED = new Set(["bounced_hard", "bounced_soft", "failed", "complained", "suppressed", "rejected", "unknown", "stale"]);

async function load(env: Env, appId: string): Promise<State> { const s = await env.KV.get<Partial<State>>(KEY(appId), "json"); return { ...EMPTY, ...s, tests: s?.tests ?? {} }; }
const save = (env: Env, appId: string, s: State) => env.KV.put(KEY(appId), JSON.stringify(s));
type Outcome = Awaited<ReturnType<typeof dashboardEmail>>["recipients"][number];
async function outcomeOf(env: Env, rec: Rec | undefined): Promise<Outcome | null> {
  if (!rec?.attempt_id) return null;
  try { return (await dashboardEmail(env, rec.attempt_id)).recipients[0] ?? null; }
  catch (e) { if (e instanceof HttpError && e.statusCode === 404) return null; throw e; }
}

/** The app, the key the test would use and the sender it would use. 404 for the system app, an archived app or none. */
async function resolve(env: Env, appId: string) {
  const app = await env.DB.prepare("SELECT * FROM apps WHERE id = ?1 AND is_system = 0 AND archived_at IS NULL").bind(appId).first<AppRow>();
  if (!app) throw new HttpError(404, "not_found", "No such app.");
  const keys = (await env.DB.prepare("SELECT * FROM keys WHERE app_id = ?1 AND state IN ('active', 'grace') ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, created_at DESC, id DESC").bind(appId).all<KeyRow>()).results;
  const key = keys.find((k) => keyIsLive(k)) ?? null;
  const grants = (await grantedDomains(env, appId)).filter((d) => d.sendable);
  let from: { address: string; name: string } | null = null;
  const df = app.default_from ? parseAddress(app.default_from) : null;
  if (df && grants.some((d) => d.name === df.domain)) from = { address: df.address, name: df.name ?? app.name };
  else if (grants[0]) {
    const local = app.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "test";
    from = { address: `${local}@${grants[0].name}`, name: app.name };
  }
  return { app, key, from };
}

export async function appTestView(env: Env, appId: string) {
  const [{ app, key, from }, s] = await Promise.all([resolve(env, appId), load(env, appId)]);
  const rec = s.current ? s.tests[s.current] : undefined;
  const outcome = await outcomeOf(env, rec);
  return {
    app: { id: app.id, name: app.name, state: app.state },
    from, key: key ? { id: key.id, prefix: key.prefix, state: key.state } : null,
    test: { to: rec?.to ?? s.claim?.to ?? null, sent_at: rec?.sent_at ?? null, idempotency_key: rec?.idempotency_key ?? null, pending: !!s.claim, lock_until: s.lock_until, outcome },
  };
}

export async function sendAppTest(env: Env, appId: string, body: Body, actor: { sub: string; ip: string }, host?: string) {
  const to = parseAddress(str(body, "to", { required: true, max: 254 })!);
  if (!to || to.name) throw new HttpError(422, "validation_error", "to must be one bare address you can read.");
  const { app, key, from } = await resolve(env, appId);
  if (app.state === "paused") throw new HttpError(409, "app_paused", `${app.name} is paused; resume it, then send the test.`);
  if (!key) throw new HttpError(409, "no_live_key", `${app.name} has no live key. Create one on its Keys tab, then send the test.`);
  if (!from) throw new HttpError(409, "no_sendable_domain", `${app.name} has no verified domain to send from. Grant it one under Sending.`);
  const s = await load(env, appId);
  if (s.lock_until && Date.now() < Date.parse(s.lock_until)) throw new HttpError(409, "too_soon", "Send again unlocks at 60 s.");
  // The sender is part of the identity: From comes from mutable app settings, and a replay with a different payload is a 409.
  const hash = (await sha256Hex(`${appId}|${from.address}|${to.address}`)).slice(0, 24);
  const rec = s.tests[hash];
  let generation: number;
  if (s.claim && s.claim.hash === hash) generation = s.claim.generation;
  else {
    const prev = await outcomeOf(env, rec);
    const fromAttempt = !rec?.attempt_id ? 0 : !prev || prev.stale || FINAL_NOT_DELIVERED.has(prev.status) ? rec.generation + 1 : rec.generation;
    generation = Math.max(rec?.next ?? 0, fromAttempt);
  }
  const idem = `app-test-${hash}-${generation}`;
  s.claim = { key: idem, hash, to: to.address, generation }; s.current = hash; s.lock_until = new Date(Date.now() + RESEND_LOCK_MS).toISOString();
  await save(env, appId, s);
  const req = new Request(`https://${host ?? "courier.internal"}/api/emails`, {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idem },
    body: JSON.stringify({
      from: `${from.name} <${from.address}>`, to: [to.address], subject: `Courier test message from ${app.name}`,
      text: `This is a test message from your Courier, sent by the app ${app.name} with its key.\n\nIf you can read this, the app's key, its sender grant and the event subscription work end to end.`,
      tags: [{ name: "courier", value: "app-test" }],
    }),
  });
  let out: Awaited<ReturnType<typeof sendEmail>>;
  try { out = await sendEmail(env, { app, key }, req, actor.ip, { ownHost: host }); }
  catch (e) {
    if (e instanceof HttpError && e.name === "concurrent_idempotent_requests") return appTestView(env, appId);
    await release(env, appId, idem, to.address);
    throw e;
  }
  const id = typeof out.body.id === "string" ? out.body.id : null;
  if (!id || out.status >= 300) { await release(env, appId, idem, to.address); throw new HttpError(out.status >= 400 && out.status < 500 ? out.status : 502, String(out.body.name ?? "provider_error"), String(out.body.message ?? `The test send was not accepted (${out.status}).`)); }
  const cur = await load(env, appId);
  if (cur.claim?.key !== idem) return appTestView(env, appId);
  cur.claim = null;
  const replayed = out.headers?.["Idempotent-Replayed"] === "true" && cur.tests[hash]?.attempt_id === id;
  if (!replayed) cur.tests[hash] = { to: to.address, sent_at: nowIso(), idempotency_key: idem, attempt_id: id, generation, next: cur.tests[hash]?.next ?? 0 };
  await save(env, appId, cur);
  if (!replayed) await env.DB.batch([auditStatement(env, actor.sub, "app.test", id, { app: app.name, to: to.address, from: from.address, key_prefix: key.prefix }, actor.ip)]);
  return appTestView(env, appId);
}

/** Not admitted or refused: nothing went out; the lock is released and the key burnt (the next try moves the generation on). */
async function release(env: Env, appId: string, idem: string, to: string) {
  const cur = await load(env, appId);
  if (cur.claim?.key !== idem) return;
  const { hash, generation } = cur.claim;
  cur.claim = null; cur.lock_until = null;
  cur.tests[hash] = { ...(cur.tests[hash] ?? { to, sent_at: null, idempotency_key: null, attempt_id: null, generation: 0 }), next: generation + 1 };
  await save(env, appId, cur);
}
