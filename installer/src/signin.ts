import { api, pages, CfError, UA, type Api } from "./cf";
import { seal, unseal, random } from "./session";
import { StepError, validHost, validWorkerName, type Deps, type Grant } from "./install";

/**
 * "Sign in with Cloudflare" from Ownsend's sign-in page (/signin/). A narrow sign-in: who you are, which accounts, and
 * Workers Editor, enough to put a one-time INSTALL_SECRET on the Ownsend Worker. That is the proof, the same as the
 * installer's recovery: whoever can change the Worker's secrets controls Ownsend. Ownsend answers with a recovery ticket,
 * which its sign-in page turns into a new passkey or a session "just this once".
 *
 * No update, no checks of the account, no reading of Ownsend's database or KV (the sign-in has no scope for them):
 * Ownsend itself refuses when it has no owner or is behind Access. The ticket goes only to the address the owner came
 * from, and only if that address is this Worker's (its workers.dev, or a custom domain Cloudflare says is attached).
 */
export const SIGNIN_SCOPES = ["user-details.read", "account-settings.read", "workers-scripts.edit"];
/** The first Ownsend with POST /app/auth/once (0.1.15): older ones are updated through the installer first. */
export const SIGNIN_MIN = [0, 1, 15];
/** Installs made before names could be chosen are all this one. */
const LEGACY_WORKER = "courier";

interface Binding { type: string; name: string; text?: string }
/** What the page holds between calls, sealed: the Ownsend found, and the secret put on it. */
interface Pending { account_id: string; worker: string; host: string; dev: string; secret: string; tries: number }
export type SigninResult = { retry_in_s: number; state: string; note: string } | { enroll: { url: string; ticket: string } };

const olderThan = (v: string | null, min: number[]) => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? "");
  if (!m) return true;
  const have = m.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (have[i] !== min[i]) return have[i] < min[i];
  return false;
};

/** The Ownsend Worker answering at `host`, among the accounts the sign-in gave. Its name comes from the address: the workers.dev label, or the Worker Cloudflare says the custom domain is attached to. */
async function locate(a: Api, host: string): Promise<{ account_id: string; worker: string; dev: string; version: string | null }> {
  const accounts = await pages<{ id: string }>(a, "/accounts");
  if (!accounts.length) throw new StepError("no_account", "The sign-in gave access to no account. Sign in again and pick the account that runs your Ownsend.");
  for (const { id } of accounts) {
    const A = `/accounts/${id}`;
    const sub = (await a.call<{ subdomain?: string }>("GET", `${A}/workers/subdomain`).catch(() => null))?.subdomain;
    if (!sub) continue;
    const suffix = `.${sub}.workers.dev`;
    let worker: string | null = null;
    if (host.endsWith(suffix) && validWorkerName(host.slice(0, -suffix.length))) worker = host.slice(0, -suffix.length);
    else worker = (await pages<{ hostname?: string; service?: string; enabled?: boolean }>(a, `${A}/workers/domains`).catch(() => []))
      .find((x) => x.enabled !== false && x.hostname?.toLowerCase() === host && x.service && validWorkerName(x.service))?.service ?? null;
    if (!worker) continue;
    let bindings: Binding[];
    try { bindings = (await a.call<{ bindings?: Binding[] }>("GET", `${A}/workers/scripts/${worker}/settings`))?.bindings ?? []; }
    catch (e) { if (e instanceof CfError && (e.status === 404 || e.status === 403)) continue; throw e; }
    const version = bindings.find((b) => b.type === "plain_text" && b.name === "COURIER_VERSION")?.text ?? null;
    // Only a Worker that is a Ownsend gets the secret; `courier` as before (an older one is sent to update).
    if (version === null && worker !== LEGACY_WORKER) continue;
    return { account_id: id, worker, dev: `${worker}${suffix}`, version };
  }
  throw new StepError("not_found", `No Ownsend at ${host} runs on the account${accounts.length === 1 ? "" : "s"} you picked. Sign in again and pick the account that runs it.`);
}

/** Best effort, twice: Ownsend also spends the secret when it answers, so one left behind opens nothing more. */
async function deleteSecret(a: Api, p: { account_id: string; worker: string }) {
  for (let i = 0; i < 2; i++) {
    try { await a.call("DELETE", `/accounts/${p.account_id}/workers/scripts/${p.worker}/secrets/INSTALL_SECRET`); return; }
    catch (e) { if (e instanceof CfError && e.status === 404) return; }
  }
}

/**
 * One call of the page's loop. Without `state`: find the Ownsend, put a fresh secret, ask for the ticket. With it: ask
 * again (a secret takes a few seconds to reach the Worker). The secret is deleted as soon as Ownsend answers or the
 * wait gives up.
 */
export async function signIn(d: Deps, g: Grant, host: unknown, state?: unknown): Promise<SigninResult> {
  if (!validHost(host)) throw new StepError("bad_host", "Open this page from your Ownsend's sign-in page.");
  const a = api(d.fetch, g.access_token);
  // Every call, the first and each retry, finds the Ownsend again with this grant: the state carries the secret, never the
  // authority, and the host is checked against the Worker right before its link is handed out.
  const found = await locate(a, host);
  if (olderThan(found.version, SIGNIN_MIN)) throw new StepError("needs_update", `Your Ownsend (${found.version ?? "an older version"}) is too old to sign in this way. Update it with the installer, then try again.`, "/install/");
  let p = typeof state === "string" ? await unseal<Pending>(d.key, `signin:${host}`, state) : null;
  if (p && (p.account_id !== found.account_id || p.worker !== found.worker || p.dev !== found.dev)) p = null;
  if (!p) {
    const secret = random(36);
    try { await a.call("PUT", `/accounts/${found.account_id}/workers/scripts/${found.worker}/secrets`, { name: "INSTALL_SECRET", text: secret, type: "secret_text" }); }
    catch (e) {
      if (e instanceof CfError && (e.status === 403 || e.code === 10000)) throw new StepError("not_allowed", "Your Cloudflare sign-in cannot change this Worker, so it cannot prove you control Ownsend. Sign in with a member who can edit Workers on the account.");
      throw e;
    }
    p = { account_id: found.account_id, worker: found.worker, host, dev: found.dev, secret, tries: 0 };
  }
  let r: Response | null = null;
  try { r = await d.fetch(`https://${p.dev}/app/install/recover`, { method: "POST", headers: { Authorization: `Bearer ${p.secret}`, "User-Agent": UA }, redirect: "manual" }); } catch { r = null; }
  if (!r || r.status === 401 || r.status === 404 || r.status >= 520) {
    if (p.tries >= 24) { await deleteSecret(a, p); throw new StepError("signin_failed", `Ownsend did not take the one-time secret in time${r ? ` (HTTP ${r.status})` : ""}. Try again.`); }
    return { retry_in_s: 5, note: "Waiting for Ownsend to take the one-time secret", state: await seal(d.key, `signin:${host}`, { ...p, tries: p.tries + 1 }, 600) };
  }
  const j = await r.json<{ enroll?: string; name?: string; message?: string }>().catch(() => null);
  await deleteSecret(a, p);
  if (r.status === 409 && j?.name === "mode_is_access") throw new StepError("mode_is_access", "This Ownsend is protected by Cloudflare Access: open it and sign in through Access.");
  if (r.status === 409 && j?.name === "no_owner") throw new StepError("no_owner", "This Ownsend has no owner yet: finish installing it with the installer.", "/install/");
  if (!r.ok || typeof j?.enroll !== "string") throw new StepError(typeof j?.name === "string" ? j.name.slice(0, 40) : "signin_failed", typeof j?.message === "string" ? j.message.slice(0, 300) : `Ownsend refused the sign-in (HTTP ${r.status}).`);
  return { enroll: { url: `https://${p.host}/app/install/enroll`, ticket: j.enroll } };
}
