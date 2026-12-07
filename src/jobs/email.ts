import type { Env } from "../env";
import { handleInbound } from "../inbound";

/**
 * Email Routing entry point (spec §3.6). Business outcomes never throw: a refused message is `setReject`ed (permanent), a
 * transient forward failure rethrows so Cloudflare retries, and the retry resumes the same row through the dedup claim.
 */
export async function email(message: ForwardableEmailMessage, env: Env) {
  await handleInbound(env, message);
}
