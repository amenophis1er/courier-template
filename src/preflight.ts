import type { Env } from "./env";
import { isBase64Key } from "./crypto";

/** Migrations this build expects to be applied. test/schema.test.ts keeps it in step with the migrations directory. */
export const EXPECTED_MIGRATIONS = ["0001_init", "0002_owner_tokens", "0003_passkeys", "0004_delivery_event_index", "0005_send_jobs", "0006_key_names", "0007_scheduled_sends", "0008_inbound_app", "0009_sandbox_keys", "0010_alert_channels", "0011_templates", "0012_system_app_name", "0013_key_rotation_mark"];

export interface PreflightCheck { item: string; kind: "binding" | "migration" | "secret" | "var"; ok: boolean; detail?: string; repair?: string }
export interface Preflight { ok: boolean; checks: PreflightCheck[]; checked_at: string }

/** Lists what is present and what is missing, each missing item with the command that repairs it (screen inventory §0, preflight). */
export async function preflight(env: Env): Promise<Preflight> {
  const checks: PreflightCheck[] = [];
  const binding = (item: string, present: boolean, repair: string) => checks.push({ item, kind: "binding", ok: present, repair: present ? undefined : repair });
  binding("D1 database DB", !!env.DB, "Bind a D1 database named ownsend as DB in wrangler.jsonc, then redeploy.");
  binding("KV namespace KV", !!env.KV, "wrangler kv namespace create ownsend, set its id as KV in wrangler.jsonc, then redeploy.");
  binding("R2 bucket R2", !!env.R2, "wrangler r2 bucket create ownsend, then redeploy.");
  binding("Queue JOBS (ownsend-jobs)", !!env.JOBS, "wrangler queues create ownsend-jobs\nwrangler deploy");
  binding("Static assets ASSETS", !!env.ASSETS, "Keep the assets block in wrangler.jsonc pointing at ./public, then redeploy.");
  // Passkey sign-in (auth_mode passkey) needs neither Access secret; they are then reported as not needed.
  let passkeyMode = false;
  if (env.DB) { try { passkeyMode = (await env.DB.prepare("SELECT auth_mode FROM settings WHERE id = 1").first<{ auth_mode: string | null }>())?.auth_mode === "passkey"; } catch { passkeyMode = false; } }
  if (passkeyMode) {
    checks.push({ item: "Secret TEAM_DOMAIN", kind: "secret", ok: true, detail: env.TEAM_DOMAIN ? "set" : "not needed: the owner signs in with a passkey" });
    checks.push({ item: "Secret POLICY_AUD", kind: "secret", ok: true, detail: env.POLICY_AUD ? "set" : "not needed: the owner signs in with a passkey" });
  } else {
  checks.push({ item: "Secret TEAM_DOMAIN", kind: "secret", ok: !!env.TEAM_DOMAIN, repair: env.TEAM_DOMAIN ? undefined : "Set the secret TEAM_DOMAIN (https://<team>.cloudflareaccess.com) under the Worker's Variables and Secrets, or: wrangler secret put TEAM_DOMAIN" });
  checks.push({ item: "Secret POLICY_AUD", kind: "secret", ok: !!env.POLICY_AUD, repair: env.POLICY_AUD ? undefined : "Set the secret POLICY_AUD to the Access application's audience tag, or: wrangler secret put POLICY_AUD" });
  }
  checks.push({ item: "Secret ENCRYPTION_KEY", kind: "secret", ok: validKey(env.ENCRYPTION_KEY), repair: validKey(env.ENCRYPTION_KEY) ? undefined : "openssl rand -base64 32 | wrangler secret put ENCRYPTION_KEY" });
  if (env.DB) {
    let applied: string[] = [];
    try {
      const r = await env.DB.prepare("SELECT name FROM d1_migrations").all<{ name: string }>();
      applied = r.results.map((x) => x.name.replace(/\.sql$/, ""));
    } catch { /* table missing: nothing applied */ }
    const pending = EXPECTED_MIGRATIONS.filter((m) => !applied.includes(m));
    checks.push({ item: "D1 migrations", kind: "migration", ok: pending.length === 0, detail: pending.length ? `${pending.length} pending: ${pending.join(", ")}` : undefined, repair: pending.length ? "wrangler d1 migrations apply DB --remote" : undefined });
  }
  return { ok: checks.every((c) => c.ok), checks, checked_at: new Date().toISOString() };
}

/** 32 bytes of base64, or any string of 32+ characters (hashed to the key; see crypto.keyBytes). */
function validKey(v: string | undefined): boolean {
  return isBase64Key(v) || (v ?? "").length >= 32;
}
