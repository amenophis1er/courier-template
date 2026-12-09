import type { Env } from "./env";
import { HttpError } from "./http";
import { constantTimeEqual, sha256Hex } from "./crypto";
import { readJson, str } from "./validate";
import { connectToken, claimSetup } from "./setup";
import { authState, issueEnrollment, issueRecovery } from "./passkeys";
import { audit } from "./access";

/**
 * The OAuth installer's one call into a Courier it has just uploaded. The installer set the secret
 * INSTALL_SECRET on this Worker; whoever holds it controls the Worker, which is the same proof the claim code gives.
 * One call: the Cloudflare token Courier keeps (minted by the installer), the alert address, and an enrollment ticket
 * back for the owner's first passkey. Refused once an owner exists; the installer deletes the secret right after. A
 * second call before the owner registers (the installer retrying) issues a fresh ticket. If the ticket expires unused,
 * the regular install page (claim code or Access) is the way back.
 */
export const BOOTSTRAP_KEY = "bootstrap:v1";

/** Whether the installer bootstrapped this Courier; it picks the page / serves. KV unreadable counts as not bootstrapped. */
export async function bootstrapped(env: Env): Promise<boolean> {
  try { return (await env.KV.get(BOOTSTRAP_KEY)) !== null; } catch { return false; }
}

/**
 * A secret that has answered a recovery or a fresh enrollment link is spent: one INSTALL_SECRET, one ticket, even if the
 * installer could not delete it afterwards (a failed DELETE, a closed tab). Checked last, after every other refusal, so a
 * refused call does not spend it. Not for bootstrap, which the installer retries with the same secret.
 */
async function spendSecret(env: Env, req: Request): Promise<void> {
  const given = (req.headers.get("Authorization") ?? "").slice(7).trim();
  const r = await env.DB.prepare("INSERT OR IGNORE INTO auth_tokens (hash, kind, payload_json, created_at, expires_at) VALUES (?1, 'spent', NULL, ?2, NULL)")
    .bind(await sha256Hex(`install-secret:${given}`), new Date().toISOString()).run();
  if (!r.meta.changes) throw new HttpError(401, "secret_used", "This installer secret was already used. Start again from the installer.");
}

function installerSecret(env: Env, req: Request): void {
  const secret = (env.INSTALL_SECRET ?? "").trim();
  const auth = req.headers.get("Authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!secret || secret.length < 32 || !given || !constantTimeEqual(given, secret)) throw new HttpError(401, "unauthorized", "Bootstrap needs the installer's secret.");
}

/**
 * "Finish with Cloudflare": the installer, signed in again, puts a fresh INSTALL_SECRET on this Worker and asks for a
 * new enrollment ticket for the owner's first passkey. Only for a Courier the installer bootstrapped that has no owner
 * yet (the first ticket expired, or the browser could not reach the address in time). The alert address set at
 * bootstrap is the passkey's email; nothing else changes.
 */
export async function reenroll(env: Env, req: Request, ip: string): Promise<Response> {
  installerSecret(env, req);
  if ((await authState(env)).owner_sub) throw new HttpError(409, "owner_exists", "This Courier already has an owner.");
  let email = "";
  try { email = ((await env.KV.get<{ email?: string }>(BOOTSTRAP_KEY, "json"))?.email ?? "").trim().toLowerCase(); } catch { email = ""; }
  if (!email) throw new HttpError(409, "not_bootstrapped", "The installer did not set this Courier up; finish it on its install page.");
  await spendSecret(env, req);
  const enroll = await issueEnrollment(env, email);
  await audit(env, "installer", "install.reenroll", null, { email }, ip).catch(() => {});
  return Response.json({ ok: true, enroll: enroll.raw, expires_in_s: enroll.expires_in_s }, { headers: { "Cache-Control": "no-store" } });
}

export async function bootstrap(env: Env, req: Request, ip: string): Promise<Response> {
  installerSecret(env, req);
  const st = await authState(env);
  if (st.owner_sub) throw new HttpError(409, "owner_exists", "This Courier already has an owner.");
  const body = await readJson(req);
  const email = (str(body, "email", { required: true, max: 254 }) ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(422, "validation_error", "email must be an address.");
  const token = str(body, "token", { required: true, max: 512 })!;
  const accountId = str(body, "account_id", { required: true, max: 64 })!;
  const actor = { sub: "installer", ip };
  // Courier's own checks on the token it will keep: a token missing a group fails here, before anything is recorded.
  const connected = await connectToken(env, { token, account_id: accountId }, actor);
  await claimSetup(env, { alert_to: email }, { ...actor, email });
  await env.KV.put(BOOTSTRAP_KEY, JSON.stringify({ at: new Date().toISOString(), email }));
  const enroll = await issueEnrollment(env, email);
  await audit(env, "installer", "install.bootstrap", null, { email, account_id: accountId, fingerprint: connected.token.fingerprint }, ip).catch(() => {});
  return Response.json({ ok: true, enroll: enroll.raw, expires_in_s: enroll.expires_in_s, token: { fingerprint: connected.token.fingerprint, permissions: connected.token.permissions } }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * "Recover with Cloudflare": the installer, signed in to the account, put a fresh INSTALL_SECRET on this Worker and asks
 * for a ticket that adds a passkey to the existing owner (a lost device, or a new address). Same proof as the claim code.
 */
export async function recover(env: Env, req: Request, ip: string): Promise<Response> {
  installerSecret(env, req);
  const st = await authState(env);
  if (!st.owner_sub) throw new HttpError(409, "no_owner", "This Courier has no owner yet; finish installing it instead.");
  if (st.mode === "access") throw new HttpError(409, "mode_is_access", "This Courier is protected by Cloudflare Access: sign in through Access; passkeys are not used.");
  await spendSecret(env, req);
  const t = await issueRecovery(env, st.owner_sub);
  await audit(env, "installer", "install.recover", null, {}, ip).catch(() => {});
  return Response.json({ ok: true, enroll: t.raw, expires_in_s: t.expires_in_s }, { headers: { "Cache-Control": "no-store" } });
}
