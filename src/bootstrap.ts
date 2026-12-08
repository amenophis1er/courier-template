import type { Env } from "./env";
import { HttpError } from "./http";
import { constantTimeEqual } from "./crypto";
import { readJson, str } from "./validate";
import { connectToken, claimSetup } from "./setup";
import { authState, issueEnrollment } from "./passkeys";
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

export async function bootstrap(env: Env, req: Request, ip: string): Promise<Response> {
  const secret = (env.INSTALL_SECRET ?? "").trim();
  const auth = req.headers.get("Authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!secret || secret.length < 32 || !given || !constantTimeEqual(given, secret)) throw new HttpError(401, "unauthorized", "Bootstrap needs the installer's secret.");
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
