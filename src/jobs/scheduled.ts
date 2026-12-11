import { publicHost } from "../attlinks";
import type { Env } from "../env";
import { nowIso, plusMs, ulid } from "../ids";
import { reconcile } from "./reconcile";
import { outboxRun } from "../webhooks";
import { sync } from "./sync";
import { retention } from "./retention";
import { pruneOAuth } from "../oauth";
import { sendAlertNotices } from "../notices";
import { checkForUpdate } from "../updates";

// Cron leases (spec §9): 4 min for the 5-minute cron, 12 min for the 15-minute cron, 50 min for the daily sweep; a run stops at 80 %.
const LEASES: Record<string, { jobs: string[]; leaseMs: number }> = {
  "*/5 * * * *": { jobs: ["reconcile", "outbox"], leaseMs: 4 * 60_000 },
  "*/15 * * * *": { jobs: ["sync"], leaseMs: 12 * 60_000 },
  "17 3 * * *": { jobs: ["retention"], leaseMs: 50 * 60_000 },
};

export interface Lease { name: string; token: string; until: string; stopAt: number }

/** Acquire a job lease (spec §3.9). Returns null when another run holds it. */
export async function acquire(env: Env, name: string, leaseMs: number): Promise<Lease | null> {
  const now = nowIso();
  const until = plusMs(now, leaseMs);
  const token = ulid();
  const row = await env.DB.prepare(
    "UPDATE jobs SET lease_until = ?1, run_token = ?2, last_run_at = ?3, runs = runs + 1 WHERE name = ?4 AND (lease_until IS NULL OR lease_until < ?3) RETURNING name",
  ).bind(until, token, now, name).first();
  if (!row) return null;
  return { name, token, until, stopAt: Date.now() + leaseMs * 0.8 };
}

export async function release(env: Env, lease: Lease, error: string | null) {
  const now = nowIso();
  await env.DB.prepare(
    error === null
      ? "UPDATE jobs SET lease_until = NULL, last_ok_at = ?1, last_error = NULL WHERE name = ?2 AND run_token = ?3"
      : "UPDATE jobs SET lease_until = NULL, last_error = ?1 WHERE name = ?2 AND run_token = ?3",
  ).bind(error === null ? now : error.slice(0, 1024), lease.name, lease.token).run();
}

/** Job bodies: reconcile and outbox; sync; retention. */
export const RUNNERS: Record<string, (env: Env, lease: Lease) => Promise<void>> = {
  reconcile: async (env, lease) => {
    const r = await reconcile(env, lease);
    await env.DB.prepare("UPDATE jobs SET cursor_json = ?2 WHERE name = ?1").bind("reconcile", JSON.stringify({ lag_ms: r.lag_ms, checked: r.checked, applied: r.applied, at: nowIso() })).run().catch(() => {});
    if (r.graphql_error) throw new Error(r.graphql_error);
  },
  outbox: async (env) => { await outboxRun(env); },
  sync: async (env, lease) => {
    const r = await sync(env, lease);
    // Notices after the alert rows moved (spec §6.4: open → notice, resolved → recovery notice).
    const n = await sendAlertNotices(env, await publicHost(env), undefined, lease.stopAt).catch((e) => ({ sent: 0, held: 0, skipped: 0, errors: [`notices: ${e instanceof Error ? e.message : String(e)}`] }));
    await env.DB.prepare("UPDATE jobs SET cursor_json = ?2 WHERE name = ?1").bind("sync", JSON.stringify({ ...r, errors: r.errors.slice(0, 20), notices: n, at: nowIso() })).run().catch(() => {});
    if (!r.token_ok) throw new Error("token_failed");
    if (n.errors.length) throw new Error(`notices: ${n.errors.join("; ")}`.slice(0, 1024));
  },
  retention: async (env, lease) => {
    const r = await retention(env, lease);
    await pruneOAuth(env).catch((e) => console.warn("oauth prune", e instanceof Error ? e.message : String(e)));
    await checkForUpdate(env).catch(() => {}); // the daily update check: never fails the sweep
    await env.DB.prepare("UPDATE jobs SET cursor_json = ?2 WHERE name = ?1").bind("retention", JSON.stringify(r)).run().catch(() => {});
    const failed = Object.entries(r.tables).filter(([, t]) => t.error).map(([k, t]) => `${k}: ${t.error}`);
    if (failed.length) throw new Error(failed.join("; ").slice(0, 1024));
  },
};

export async function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
  const plan = LEASES[controller.cron];
  if (!plan) { console.warn("unknown cron", controller.cron); return; }
  for (const name of plan.jobs) {
    const lease = await acquire(env, name, plan.leaseMs);
    if (!lease) continue;
    ctx.waitUntil((async () => {
      try { await RUNNERS[name](env, lease); await release(env, lease, null); }
      catch (e) { await release(env, lease, e instanceof Error ? e.message : String(e)); }
    })());
  }
}
