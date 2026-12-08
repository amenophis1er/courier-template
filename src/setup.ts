import type { Env } from "./env";
import { HttpError } from "./http";
import { cfCall, CfError, CfTransportError, type CfEnvelope, CF_API, readCapped } from "./cf";
import { outbound } from "./outbound";
import { storeToken, tokenStatus, type Credentials } from "./token";
import { nowIso, newId } from "./ids";
import { sha256Hex } from "./crypto";
import { auditStatement } from "./access";
import { describe, listDomainViews, systemGrantsSync, type DomainView } from "./domains";
import { systemAuthed } from "./notices";
import { resolveAlert } from "./alerts";
import { sendEmail } from "./send/send";
import { dashboardEmail } from "./log";
import { parseAddress, type Body, str, bool } from "./validate";

/**
 * First-run wizard backend (04 §1, spec §2 "Protect", A7, A22). Four steps, each saved on its own and resumable:
 * 1 token (verified at Cloudflare, every permission group tested with a read or a dry run, stored encrypted),
 * 2 sending domain (one of the sendable domains), 3 test send (the system app; the Idempotency-Key is derived from
 * domain + recipient + a generation, so two clicks or two tabs collapse into one mail and "Send again" within the key's
 * day replays unless the earlier outcome is final and not delivered), 4 first app (created through the live apps route;
 * `complete` records it). The step is derived from what is saved and from the live domain, never trusted from the
 * client; `settings.wizard_step` mirrors it (null once complete) for the shell.
 * State that has no column lives in KV `setup:v1` (owner-only, one writer at a time is assumed; the send itself is
 * made safe by the idempotency claim, not by KV).
 */
const KEY = "setup:v1";
export const RESEND_LOCK_MS = 60_000;
export const PROBE_TIMEOUT_MS = 8_000;
export const ACCOUNT_PAGES = 10;

export interface TestRec {
  to: string; sent_at: string | null; idempotency_key: string | null; attempt_id: string | null; received_confirmed: boolean;
  /** Generation of `attempt_id`'s key (0-based). */
  generation: number;
  /** The lowest generation the next send may use: moved past a refused (burnt) key. */
  next: number;
}
/** A send that was claimed (key saved) and not yet recorded as completed: a crash or a lost response resumes it. */
export interface Claim { key: string; hash: string; to: string; generation: number }
export interface SetupState {
  domain: { id: string; name: string } | null;
  /** One record per (domain, recipient), keyed by `sha256(domain id | address)[:24]`; `current` names the one the screen shows. */
  tests: Record<string, TestRec>;
  current: string | null;
  claim: Claim | null;
  /** The resend lock, kept apart from the tests so a domain change does not lift it. */
  lock_until: string | null;
  app: { id: string; name: string } | null;
  completed_at: string | null;
}
const EMPTY: SetupState = { domain: null, tests: {}, current: null, claim: null, lock_until: null, app: null, completed_at: null };
const hashFor = async (domainId: string, address: string) => (await sha256Hex(`${domainId}|${address}`)).slice(0, 24);

export interface PermissionCheck { name: string; ok: boolean; required: boolean; detail: string | null; effect?: string }

async function load(env: Env): Promise<SetupState> {
  const s = await env.KV.get<Partial<SetupState>>(KEY, "json");
  return { ...EMPTY, ...s, tests: s?.tests ?? {} };
}
const save = (env: Env, s: SetupState) => env.KV.put(KEY, JSON.stringify(s));

type Outcome = Awaited<ReturnType<typeof dashboardEmail>>["recipients"][number];
const FINAL_NOT_DELIVERED = new Set(["bounced_hard", "bounced_soft", "failed", "complained", "suppressed", "rejected", "unknown", "stale"]);

/** The chosen domain as it is now: null when removed or no longer sendable (the step then goes back to 2). */
async function liveDomain(env: Env, s: SetupState): Promise<DomainView | null> {
  if (!s.domain) return null;
  const d = (await listDomainViews(env)).find((x) => x.id === s.domain!.id && !x.removed_at);
  return d && d.sendable ? d : null;
}

async function testOutcome(env: Env, rec: TestRec | undefined): Promise<Outcome | null> {
  if (!rec?.attempt_id) return null;
  try { return (await dashboardEmail(env, rec.attempt_id)).recipients[0] ?? null; }
  catch (e) { if (e instanceof HttpError && e.statusCode === 404) return null; throw e; } // swept by retention: the test has to be sent again
}
const currentTest = (s: SetupState): TestRec | undefined => (s.current ? s.tests[s.current] : undefined);

export interface D1Info { uuid: string; name: string; file_size: number }
/** Courier's own D1 database by name: the binding carries no name or id, so `D1_DATABASE_NAME` (default "courier") is looked up on the account. */
export async function findDatabase(env: Env, creds?: Credentials): Promise<D1Info> {
  const name = env.D1_DATABASE_NAME || "courier";
  const opts = creds ? { creds, timeoutMs: PROBE_TIMEOUT_MS } : {};
  // `name` is a search, not an exact filter: walk the pages until the exact name shows up (5 pages of 100 is plenty).
  let hit: { uuid: string; name: string } | undefined;
  for (let page = 1; page <= 5 && !hit; page++) {
    const list = (await cfCall<{ uuid: string; name: string }[]>(env, "GET", `/accounts/{account_id}/d1/database?name=${encodeURIComponent(name)}&per_page=100&page=${page}`, undefined, opts)).result ?? [];
    hit = list.find((d) => d.name === name);
    if (list.length < 100) break;
  }
  if (!hit) throw new HttpError(422, "d1_not_found", `no D1 database named ${name} on this account`);
  const d = (await cfCall<{ uuid: string; name: string; file_size?: number; database_size?: number }>(env, "GET", `/accounts/{account_id}/d1/database/${encodeURIComponent(hit.uuid)}`, undefined, opts)).result;
  const size = d?.file_size ?? d?.database_size;
  if (typeof size !== "number") throw new HttpError(422, "d1_size", "Cloudflare did not report the database size");
  return { uuid: hit.uuid, name, file_size: size };
}

/** The permission results stored with the token, only when they were measured on the token that is connected now. */
export function storedPermissions(json: string | null | undefined, fingerprint: string | undefined): PermissionCheck[] | null {
  try {
    const p = json ? (JSON.parse(json) as { fingerprint?: string; checks?: PermissionCheck[] }) : null;
    return p && p.fingerprint === fingerprint && Array.isArray(p.checks) ? p.checks : null;
  } catch { return null; }
}

/** The wizard's whole state as the screen reads it. */
export async function setupView(env: Env) {
  const [s, tok, settings] = await Promise.all([
    load(env), tokenStatus(env),
    env.DB.prepare("SELECT owner_email, token_permissions_json, wizard_step FROM settings WHERE id = 1").first<{ owner_email: string | null; token_permissions_json: string | null; wizard_step: string | null }>(),
  ]);
  const rec = currentTest(s);
  const [domain, outcome] = await Promise.all([liveDomain(env, s), testOutcome(env, rec)]);
  const delivered = outcome?.status === "delivered";
  const step = s.completed_at ? null : !tok.connected ? "1" : !domain ? "2" : !(delivered && rec?.received_confirmed) ? "3" : "4";
  if ((settings?.wizard_step ?? null) !== step) await env.DB.prepare("UPDATE settings SET wizard_step = ?1 WHERE id = 1").bind(step).run();
  let team: string | null = null;
  try { team = new URL(env.TEAM_DOMAIN).host; } catch { team = env.TEAM_DOMAIN || null; }
  // The permission results are shown only for the token they were measured on (the two stores are written one after the other).
  const permissions = tok.connected ? storedPermissions(settings?.token_permissions_json, tok.fingerprint) : null;
  return {
    setup: {
      step: step === null ? null : Number(step),
      owner: { email: settings?.owner_email ?? null, team },
      token: { fingerprint: tok.connected ? tok.fingerprint : null, account_id: tok.connected ? tok.account_id : null, checked_at: tok.checked_at ?? null, permissions },
      domain: domain ? { id: domain.id, name: domain.name } : null,
      test: { sent_at: rec?.sent_at ?? null, idempotency_key: rec?.idempotency_key ?? null, to: rec?.to ?? s.claim?.to ?? null, received_confirmed: rec?.received_confirmed ?? false, pending: !!s.claim, lock_until: s.lock_until, outcome },
      app: s.app,
      completed_at: s.completed_at,
    },
  };
}

/** The step the shell should open, or null when the wizard is complete. Cheap once complete; never fails the caller. */
export async function currentStep(env: Env): Promise<number | null> {
  try {
    const s = await load(env);
    if (s.completed_at) return null;
    return (await setupView(env)).setup.step;
  } catch {
    // KV or the log unreachable: the mirrored step; a null mirror on an install that never connected a token means step 1.
    const row = await env.DB.prepare("SELECT wizard_step, token_fingerprint FROM settings WHERE id = 1").first<{ wizard_step: string | null; token_fingerprint: string | null }>().catch(() => null);
    if (row?.wizard_step) return Number(row.wizard_step);
    return row && !row.token_fingerprint ? 1 : null;
  }
}

// ---- step 1: the token ------------------------------------------------------------------------------------------------

interface Account { id: string; name: string }
interface Zone { id: string; name: string }

/** Cloudflare could not answer for the token: a 5xx, a 429 or no usable response. The token is not judged on that. */
const providerDown = (e: unknown) => e instanceof CfTransportError || (e instanceof CfError && (e.status >= 500 || e.status === 429));
const unavailable = (e: unknown) => new HttpError(502, "provider_error", `Cloudflare did not answer properly, nothing was judged: ${describe(e)}`.slice(0, 1024));

/**
 * Verifies a pasted token: it must be active, reach exactly one account (or the one named), and pass every required
 * permission group. Nothing is stored before all of that holds. Cloudflare unreachable → 502, the token is not judged.
 * Allowed after completion too: until Settings has its own rotate flow, this is how the owner replaces the token.
 */
/**
 * Verifies a pasted token without storing it: 40ish characters, reaches exactly one account (or the one named) and is
 * active. Shared by the wizard (connectToken) and the pre-Access install flow (install.ts). Cloudflare unreachable → 502.
 */
export async function resolveToken(env: Env, token: string, wanted: string | null): Promise<{ probe: Credentials; account: Account; call: <T>(method: string, path: string, b?: unknown) => Promise<{ status: number; result: T; raw: CfEnvelope<T> }> }> {
  if (token.length < 20 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new HttpError(422, "token_invalid", "Paste the whole token: Cloudflare API tokens are 40 characters of letters, digits, - and _.");
  const probe: Credentials = { token, accountId: wanted ?? "" };
  const call = <T>(method: string, path: string, b?: unknown) => cfCall<T>(env, method, path, b, { creds: probe, timeoutMs: PROBE_TIMEOUT_MS });
  // Which accounts the token reaches (`/accounts` needs no permission group beyond the token being valid for them); paged.
  const accounts: Account[] = []; let truncated = false;
  try {
    for (let page = 1; ; page++) {
      const r = await call<Account[]>("GET", `/accounts?per_page=50&page=${page}`);
      const got = r.result ?? [];
      accounts.push(...got);
      const info = (r.raw as unknown as { result_info?: { total_count?: number; total_pages?: number } }).result_info;
      const more = info?.total_pages !== undefined ? info.total_pages > page : info?.total_count !== undefined ? info.total_count > accounts.length : got.length === 50;
      if (!got.length || !more) break;
      if (page >= ACCOUNT_PAGES) { truncated = true; break; }
    }
  } catch (e) {
    if (providerDown(e)) throw unavailable(e);
    throw new HttpError(422, "token_invalid", `Cloudflare refused the token: ${describe(e)}`);
  }
  // A token whose policies name only zones lists no account at `/accounts`, but its zones carry the account id.
  if (!accounts.length) {
    try {
      const r = await call<{ account?: { id: string; name: string } }[]>("GET", "/zones?per_page=50");
      for (const z of r.result ?? []) if (z.account?.id && !accounts.some((a) => a.id === z.account!.id)) accounts.push({ id: z.account.id, name: z.account.name ?? z.account.id });
    } catch (e) {
      if (providerDown(e)) throw unavailable(e);
    }
  }
  let account: Account | undefined;
  if (wanted) account = accounts.find((a) => a.id === wanted);
  else if (accounts.length === 1) account = accounts[0];
  if (!account) {
    if (!accounts.length) throw new HttpError(422, "token_invalid", "This token reaches no account and no zone. On Cloudflare's form, check that the account is included under Account Resources and at least one zone under Zone Resources.");
    if (wanted) throw new HttpError(422, "account_required", `This token does not reach account ${wanted}${truncated ? ` among the first ${accounts.length} accounts listed` : ""}. It reaches: ${accounts.map((a) => `${a.id} (${a.name})`).join(", ")}`.slice(0, 1024));
    throw new HttpError(422, "account_required", `This token reaches ${accounts.length} accounts; enter the account id to use. Choices: ${accounts.map((a) => `${a.id} (${a.name})`).join(", ")}`.slice(0, 1024));
  }
  probe.accountId = account.id;

  // Active? User tokens answer at /user/tokens/verify; account-owned tokens get a 4xx there and answer at the account.
  let active = false; let verifyDetail = "";
  for (const path of ["/user/tokens/verify", "/accounts/{account_id}/tokens/verify"]) {
    try { const v = await call<{ status: string }>("GET", path); active = v.result?.status === "active"; verifyDetail = v.result?.status ?? ""; break; }
    catch (e) { if (providerDown(e)) throw unavailable(e); verifyDetail = describe(e); }
  }
  if (!active) throw new HttpError(422, "token_invalid", `The token is not active${verifyDetail ? ` (${verifyDetail})` : ""}.`);
  return { probe, account, call };
}

export async function connectToken(env: Env, body: Body, actor: { sub: string; ip: string }) {
  const token = str(body, "token", { required: true, max: 512 })!.trim();
  const wanted = str(body, "account_id", { max: 64 }) || null;
  const { probe, account } = await resolveToken(env, token, wanted);
  const checks = await testPermissions(env, probe);
  const failed = checks.filter((c) => c.required && !c.ok);
  if (failed.length) throw new HttpError(422, "token_permissions", `${failed.length === 1 ? "One permission group failed" : `${failed.length} permission groups failed`}: ${failed.map((c) => `${c.name}: ${c.detail}`).join("; ")}`.slice(0, 2048));

  const fingerprint = (await sha256Hex(token)).slice(0, 16);
  const stored = await storeToken(env, token, account.id, actor, JSON.stringify({ fingerprint, checks }));
  await resolveAlert(env, "token_failed", "token"); // every required group passed on this token
  return { token: { fingerprint: stored.fingerprint, account_id: account.id, account_name: account.name, permissions: checks } };
}

/**
 * One read (or dry run) per permission group the wizard lists (spec §1). A read passing proves the group is there; the
 * write groups (Email Sending Write, Email Routing Rules Write, DNS Write) are exercised by the first domain and said so.
 * The zone read runs first (the others need a zone), the rest in parallel. Cloudflare 5xx/429/unreachable on a required
 * group → 502 (nothing judged); on the optional Analytics probe → that row fails with the reason.
 */
export async function testPermissions(env: Env, creds: Credentials): Promise<PermissionCheck[]> {
  const call = <T>(method: string, path: string, b?: unknown) => cfCall<T>(env, method, path, b, { creds, timeoutMs: PROBE_TIMEOUT_MS });
  const run = async (name: string, required: boolean, fn: () => Promise<string | null>, effect?: string): Promise<PermissionCheck> => {
    try { return { name, ok: true, required, detail: await fn(), effect }; }
    catch (e) {
      if (required && (providerDown(e) || (e instanceof HttpError && e.statusCode >= 500))) throw e instanceof HttpError ? e : unavailable(e);
      return { name, ok: false, required, detail: e instanceof HttpError ? e.message : describe(e), effect };
    }
  };
  let zones: Zone[] = [];
  const zoneCheck = await run("Zone: Read", true, async () => {
    zones = (await call<Zone[]>("GET", `/zones?account.id=${encodeURIComponent(creds.accountId)}&status=active&per_page=50`)).result ?? [];
    if (!zones.length) throw new HttpError(422, "no_zones", "this token reaches no zones; edit its zone resources");
    return `${zones.length} zone${zones.length === 1 ? "" : "s"}`;
  });
  const zone = zones[0];
  const noZone = () => { throw new HttpError(422, "no_zones", "no zone to test against"); };
  const not404 = (e: unknown) => { if (!(e instanceof CfError && e.status === 404)) throw e; };
  const rest = await Promise.all([
    run("Email Sending: Read", true, async () => { await call("GET", "/accounts/{account_id}/email/sending/suppressions?per_page=1"); return "suppression list readable"; }),
    run("Email Sending: dry run", true, async () => {
      if (!zone) noZone();
      await call("POST", `/zones/${zone.id}/email/sending/subdomains/preview`, { name: `courier-token-check.${zone.name}` });
      return `preview on ${zone.name} accepted; Email Sending Write is proven by the first domain`;
    }),
    run("Zone Settings: Read", true, async () => {
      if (!zone) noZone();
      await call("GET", `/zones/${zone.id}/email/routing`).catch(not404);
      return "zone routing settings readable";
    }),
    run("Email Routing Rules: Read", true, async () => {
      if (!zone) noZone();
      await call("GET", `/zones/${zone.id}/email/routing/rules?per_page=5`).catch(not404);
      return "routing rules readable; Rules Write is proven when a domain receives";
    }),
    run("Email Routing Addresses: Read", true, async () => { await call("GET", "/accounts/{account_id}/email/routing/addresses?per_page=5"); return "destination addresses readable"; }),
    run("DNS: Read", true, async () => {
      if (!zone) noZone();
      await call("GET", `/zones/${zone.id}/dns_records?per_page=1`);
      return `records of ${zone.name} readable; DNS Write is proven when a domain is added`;
    }),
    run("Queues: Read", true, async () => {
      const q = (await call<{ queue_name: string }[]>("GET", "/accounts/{account_id}/queues?per_page=100")).result ?? [];
      return q.some((x) => x.queue_name === "courier-events") ? "courier-events found" : "readable; courier-events not found yet (wrangler deploy creates it)";
    }),
    run("D1: Read", false, async () => {
      const db = await findDatabase(env, creds);
      return `${db.name}: ${(db.file_size / 1024 ** 2).toFixed(1)} MB`;
    }, "database size not measured; the storage guard stays off"),
    run("Account Analytics: Read", false, async () => {
      const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
      try {
        const end = new Date(); const start = new Date(end.getTime() - 3_600_000);
        const query = `query ($accountTag: string!, $start: Time!, $end: Time!) { viewer { accounts(filter: { accountTag: $accountTag }) { emailSendingAdaptive(filter: { datetime_geq: $start, datetime_leq: $end }, limit: 1) { datetime } } } }`;
        const res = await outbound.fetch(`${CF_API}/graphql`, { method: "POST", signal: ctrl.signal, headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { accountTag: creds.accountId, start: start.toISOString(), end: end.toISOString() } }) });
        const text = await readCapped(res, 256 * 1024);
        let j: { data?: unknown; errors?: { message: string }[] } = {};
        try { j = JSON.parse(text) as typeof j; } catch { /* judged below */ }
        if (!res.ok || j.errors?.length || !j.data) throw new HttpError(422, "analytics", `GraphQL ${res.status}: ${j.errors?.[0]?.message ?? "refused"}`.slice(0, 300));
        return "emailSendingAdaptive readable";
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(422, "analytics", `GraphQL ${e instanceof Error && /over cap/.test(e.message) ? "answer too large" : "unreachable"}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
      } finally { clearTimeout(timer); }
    }, "reconciliation falls back to events only"),
  ]);
  return [zoneCheck, ...rest];
}

// ---- steps 2 to 4 ---------------------------------------------------------------------------------------------------

export async function chooseDomain(env: Env, body: Body, actor: { sub: string; ip: string }) {
  const id = str(body, "domain_id", { required: true, max: 64 })!;
  const d = (await listDomainViews(env)).find((x) => x.id === id && !x.removed_at);
  if (!d) throw new HttpError(404, "not_found", "No such domain.");
  if (!d.sendable) throw new HttpError(409, "domain_not_sendable", `${d.name} is not verified for sending yet. Finish adding it, then come back.`);
  const s = await load(env);
  if (s.domain?.id !== d.id) {
    s.current = null; // a new domain means a new test (earlier ones stay on record per domain); the resend lock stays
    s.domain = { id: d.id, name: d.name };
    await save(env, s);
    await env.DB.batch([auditStatement(env, actor.sub, "setup.domain", d.id, { name: d.name }, actor.ip)]);
  }
  return setupView(env);
}

export async function sendTest(env: Env, body: Body, actor: { sub: string; ip: string }, host?: string) {
  const to = parseAddress(str(body, "to", { required: true, max: 254 })!);
  if (!to || to.name) throw new HttpError(422, "validation_error", "to must be one bare address you can read.");
  const s = await load(env);
  if (!s.domain) throw new HttpError(409, "domain_required", "Pick a sending domain first (step 2).");
  if (s.lock_until && Date.now() < Date.parse(s.lock_until)) throw new HttpError(409, "too_soon", "Send again unlocks at 60 s.");
  // The domain must still be sendable and granted to the system app (sync grants it; a fresh domain may not have had a sync yet).
  await systemGrantsSync(env);
  const d = await liveDomain(env, s);
  if (!d) throw new HttpError(409, "domain_not_sendable", "The chosen domain is not sendable right now. Check it under Domains, or pick another (step 2).");
  const authed = await systemAuthed(env);
  if (!authed) throw new HttpError(500, "internal_error", "The system app is missing.");
  // The key is derived, not random: two clicks or two tabs make the same key and the idempotency claim lets one mail out.
  // Per (domain, recipient): the same key replays (no second mail) unless the recorded outcome is final and not delivered,
  // stale or swept, or the key was burnt by a refusal: then the generation moves on and a real message goes out.
  const hash = await hashFor(d.id, to.address);
  const rec = s.tests[hash];
  let generation: number;
  if (s.claim && s.claim.hash === hash) generation = s.claim.generation; // a send claimed earlier and never recorded: resume its exact key
  else {
    const prev = await testOutcome(env, rec);
    const fromAttempt = !rec?.attempt_id ? 0 : !prev || prev.stale || FINAL_NOT_DELIVERED.has(prev.status) ? rec.generation + 1 : rec.generation;
    generation = Math.max(rec?.next ?? 0, fromAttempt);
  }
  const key = `setup-test-${hash}-${generation}`;
  // The claim and the lock are saved before the send: a crash or a lost response after this point replays instead of mailing twice.
  s.claim = { key, hash, to: to.address, generation };
  s.current = hash;
  s.lock_until = new Date(Date.now() + RESEND_LOCK_MS).toISOString();
  await save(env, s);
  const req = new Request(`https://${host ?? "courier.internal"}/api/emails`, {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({
      from: `Courier <courier@${d.name}>`, to: [to.address], subject: "Courier test message",
      text: `This is the test message from your Courier.\n\nIf you can read this, the domain ${d.name}, the API token and the event subscription work end to end. Tick "I received it" in the wizard to continue.`,
      tags: [{ name: "courier", value: "setup-test" }],
    }),
  });
  let out: Awaited<ReturnType<typeof sendEmail>>;
  try { out = await sendEmail(env, authed, req, actor.ip, { ownHost: host }); }
  catch (e) {
    // Another request holds the same key right now (two tabs): its mail is the test; this one just reports the state.
    if (e instanceof HttpError && e.name === "concurrent_idempotent_requests") return setupView(env);
    await release(env, key, to.address);
    throw e;
  }
  const id = typeof out.body.id === "string" ? out.body.id : null;
  if (!id || out.status >= 300) { await release(env, key, to.address); throw new HttpError(502, "provider_error", `The test send was not accepted (${out.status} ${String(out.body.name ?? "")}).`); }
  const cur = await load(env);
  if (cur.claim?.key !== key) return setupView(env); // a parallel request recorded this send already
  cur.claim = null;
  const replayed = out.headers?.["Idempotent-Replayed"] === "true" && cur.tests[hash]?.attempt_id === id;
  if (!replayed) cur.tests[hash] = { to: to.address, sent_at: nowIso(), idempotency_key: key, attempt_id: id, received_confirmed: false, generation, next: cur.tests[hash]?.next ?? 0 };
  await save(env, cur);
  if (!replayed) await env.DB.batch([auditStatement(env, actor.sub, "setup.test", id, { to: to.address, domain: d.name }, actor.ip)]);
  return setupView(env);
}

/**
 * Not admitted or refused: nothing went out, so the lock is released, unless a parallel request already recorded the
 * same key. The key itself is burnt (a refusal is stored under it for a day), so the next try moves the generation on.
 */
async function release(env: Env, key: string, to: string) {
  const cur = await load(env);
  if (cur.claim?.key !== key) return;
  const { hash, generation } = cur.claim;
  cur.claim = null; cur.lock_until = null;
  cur.tests[hash] = { ...(cur.tests[hash] ?? { to, sent_at: null, idempotency_key: null, attempt_id: null, received_confirmed: false, generation: 0 }), next: generation + 1 };
  await save(env, cur);
}

export async function confirmReceived(env: Env, body: Body) {
  const v = bool(body, "confirmed");
  if (v === undefined) throw new HttpError(422, "validation_error", "confirmed must be true or false.");
  const s = await load(env);
  const rec = currentTest(s);
  if (!rec?.attempt_id) throw new HttpError(409, "test_required", "Send the test message first.");
  rec.received_confirmed = v;
  await save(env, s);
  return setupView(env);
}

export async function completeSetup(env: Env, body: Body, actor: { sub: string; ip: string }) {
  let appId: string | null = null;
  if (body.app !== undefined && body.app !== null) {
    const app = body.app;
    if (typeof app !== "object" || typeof (app as Record<string, unknown>).id !== "string" || !(app as { id: string }).id.trim()) throw new HttpError(422, "validation_error", "app must be {id}.");
    appId = (app as { id: string }).id;
  }
  const s = await load(env);
  if (!(await tokenStatus(env)).connected) throw new HttpError(409, "token_required", "Connect a Cloudflare token first (step 1).");
  const d = await liveDomain(env, s);
  if (!d) throw new HttpError(409, "domain_required", "Pick a sendable domain first (step 2).");
  if (appId) {
    const row = await env.DB.prepare("SELECT id, name FROM apps WHERE id = ?1 AND is_system = 0 AND archived_at IS NULL").bind(appId).first<{ id: string; name: string }>();
    if (!row) throw new HttpError(404, "not_found", "No such app.");
    s.app = row;
  }
  if (!s.completed_at) {
    // D1 first, in one batch: the audit row only while the step is still mirrored as open, so a retry after a failed KV write audits once.
    const at = nowIso();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO audit (id, actor, action, target, detail_json, ip, created_at) SELECT ?1, ?2, 'setup.complete', ?3, ?4, ?5, ?6 WHERE (SELECT wizard_step FROM settings WHERE id = 1) IS NOT NULL")
        .bind(newId("au"), actor.sub, s.app?.id ?? null, JSON.stringify({ domain: d.name, app: s.app?.name ?? null }), actor.ip || null, at),
      env.DB.prepare("UPDATE settings SET wizard_step = NULL, updated_at = ?1 WHERE id = 1").bind(at),
    ]);
    s.completed_at = at;
  }
  await save(env, s);
  return setupView(env);
}
