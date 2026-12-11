import { authState } from "./passkeys";
import { workerName } from "./attlinks";
import type { Env } from "./env";
import { HttpError } from "./http";
import { nowIso } from "./ids";
import { auditStatement } from "./access";
import { invalid, str, parseAddress, type Body } from "./validate";
import { tokenStatus, getCredentials } from "./token";
import { connectToken, testPermissions, storedPermissions, type PermissionCheck } from "./setup";
import { openAlert, resolveAlert, listAlerts } from "./alerts";
import { preflight } from "./preflight";
import { bootstrapped } from "./bootstrap";
import { updateView, setCheckEnabled, checkEnabled, checkForUpdate } from "./updates";

/**
 * Settings (04 §11, 07 §3): the single settings row as the screen reads it, PATCH by section, the token re-test, and the
 * diagnostics views (jobs, queue counts, dead letters, the JSON download). Every write audits once with what changed.
 */

export const RELEASES_URL = "https://github.com/amenophis1er/courier-template/releases";
export const CONTRACT_URL = "https://courier.amenophis.dev/api";
/** The OAuth installer's uninstall page: an installer-made Courier is removed there, with a fresh sign-in. */
export const UNINSTALL_URL = "https://courier.amenophis.dev/uninstall/";
/** The installer's sign-in: for a Courier it made, it offers the update. */
export const UPDATE_URL = "https://courier.amenophis.dev/install/login";
/** The queues the template declares (wrangler.jsonc); the uninstall checklist names them. */
export const QUEUES = ["courier-events", "courier-jobs", "courier-events-dlq", "courier-jobs-dlq"] as const;
const MB = 1024 * 1024;
export const LIMITS = {
  metadata_days: [7, 365], bodies_days: [0, 7], inbound_days: [1, 90], inbound_size_cap_mb: [1, 25],
  bounce_rate_pct: [1, 50], min_recipients_per_hour: [1, 1_000_000], cooldown_hours: [1, 72], quota_pct: [50, 100],
} as const;

interface SettingsRow {
  owner_sub: string | null; owner_email: string | null; owner_set_at: string | null;
  kill_switch: number; kill_switch_reason: string | null; kill_switch_at: string | null;
  retention_metadata_days: number; retention_bodies_days: number; retention_inbound_days: number; inbound_size_cap_bytes: number;
  alert_bounce_rate_pct: number; alert_bounce_min_recipients: number; alert_cooldown_hours: number; alert_quota_pct: number; alert_to: string | null;
  token_fingerprint: string | null; token_checked_at: string | null; token_permissions_json: string | null;
  installed_version: string | null; db_size_bytes_last: number | null; updated_at: string;
}

export interface TokenView { connected: boolean; fingerprint: string | null; account_id: string | null; set_at: string | null; last_tested_at: string | null; permissions: PermissionCheck[] | null }

async function row(env: Env): Promise<SettingsRow> {
  const r = await env.DB.prepare("SELECT * FROM settings WHERE id = 1").first<SettingsRow>();
  if (!r) throw new HttpError(500, "settings_missing", "The settings row is missing. Apply the migrations (wrangler d1 migrations apply DB --remote).");
  return r;
}

export function teamHost(env: Env): string | null {
  const t: string | undefined = env.TEAM_DOMAIN;
  if (!t) return null;
  try { return new URL(t).host; } catch { return t; }
}

export async function tokenView(env: Env, r?: SettingsRow): Promise<TokenView> {
  const [tok, s] = await Promise.all([tokenStatus(env), r ?? row(env)]);
  return {
    connected: tok.connected, fingerprint: tok.fingerprint ?? null, account_id: tok.account_id ?? null, set_at: tok.set_at ?? null,
    last_tested_at: s.token_checked_at, permissions: tok.connected ? storedPermissions(s.token_permissions_json, tok.fingerprint) : null,
  };
}

export async function settingsView(env: Env) {
  const [r, auth] = await Promise.all([row(env), authState(env)]);
  const [token, left, update] = await Promise.all([
    tokenView(env, r),
    env.DB.prepare("SELECT count(*) AS n FROM domains WHERE removed_at IS NULL").first<{ n: number }>(),
    updateView(env),
  ]);
  return {
    settings: {
      // The Access team only when sign-in goes through Access; with passkeys only it plays no part.
      owner: { email: r.owner_email, sub: r.owner_sub, team: auth.mode === "access" || auth.mode === "both" ? teamHost(env) : null, set_at: r.owner_set_at },
      token,
      kill_switch: { on: !!r.kill_switch, reason: r.kill_switch_reason, set_at: r.kill_switch_at },
      retention: {
        metadata_days: r.retention_metadata_days, bodies_days: r.retention_bodies_days, inbound_days: r.retention_inbound_days,
        inbound_size_cap_mb: Math.round(r.inbound_size_cap_bytes / MB), db_size_bytes: r.db_size_bytes_last,
      },
      alerts: {
        bounce_rate_pct: r.alert_bounce_rate_pct, min_recipients_per_hour: r.alert_bounce_min_recipients, cooldown_hours: r.alert_cooldown_hours,
        quota_pct: r.alert_quota_pct, send_to: r.alert_to ?? "",
      },
      about: { version: env.COURIER_VERSION, releases_url: RELEASES_URL, contract_url: CONTRACT_URL, update_url: UPDATE_URL, update },
      // The uninstall checklist (README "Uninstall") with this install's names. Bindings carry no names, so the D1, KV and R2
      // names are the template's; an install that renamed them in the deploy form knows its own.
      uninstall: {
        worker_name: await workerName(env), host: env.PUBLIC_HOST || null, d1: "courier", kv: "courier", r2: "courier", queues: [...QUEUES],
        domains_left: left?.n ?? 0, token_fingerprint: token.fingerprint,
        // Made by the OAuth installer: one sign-in on the installer removes it. Otherwise (deploy button) the checklist.
        installer: await bootstrapped(env), uninstall_url: UNINSTALL_URL, account_id: token.account_id,
        // The script name for the uninstall link only when Courier learnt it (a workers.dev host); the variable's default
        // may name another Worker, and the page then asks instead.
        worker_known: !!(await env.KV.get("worker:v1")),
      },
    },
  };
}

function section(b: Body, name: string): Body {
  const v = b[name];
  if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid(name, "must be an object");
  return v as Body;
}
/** Present → an integer within [min, max]; absent → undefined. Null is not a value here. */
function int(b: Body, field: string, name: keyof typeof LIMITS): number | undefined {
  if (!(field in b)) return undefined;
  const v = b[field]; const [min, max] = LIMITS[name];
  if (typeof v !== "number" || !Number.isInteger(v)) throw invalid(field, "must be an integer");
  if (v < min) throw invalid(field, `is at least ${min}`);
  if (v > max) throw invalid(field, `is at most ${max}`);
  return v;
}

/**
 * PATCH /api/settings: any subset of kill_switch, retention, alerts, token. Validation names the field (422). The token
 * goes through the wizard's verify-and-store (same checks, same audit); the rest is one UPDATE plus one audit row.
 */
export async function patchSettings(env: Env, b: Body, actor: { sub: string; ip: string }) {
  const sets: string[] = []; const binds: unknown[] = []; const changes: Record<string, unknown> = {};
  const set = (col: string, v: unknown) => { binds.push(v); sets.push(`${col} = ?${binds.length}`); };
  const now = nowIso();

  if ("kill_switch" in b) {
    const k = section(b, "kill_switch");
    if (!("on" in k)) throw invalid("kill_switch.on", "is required");
    const on = k.on;
    if (typeof on !== "boolean") throw invalid("kill_switch.on", "must be true or false");
    const reason = str(k, "reason", { max: 256 }) || null;
    if (on && !reason) throw invalid("kill_switch.reason", "is required when the switch goes on");
    set("kill_switch", on ? 1 : 0); set("kill_switch_reason", on ? reason : null); set("kill_switch_at", on ? now : null);
    changes.kill_switch = { on, reason: on ? reason : null };
  }
  if ("retention" in b) {
    const r = section(b, "retention"); const c: Record<string, number> = {};
    const md = int(r, "metadata_days", "metadata_days"); if (md !== undefined) { set("retention_metadata_days", md); c.metadata_days = md; }
    const bd = int(r, "bodies_days", "bodies_days"); if (bd !== undefined) { set("retention_bodies_days", bd); c.bodies_days = bd; }
    const id = int(r, "inbound_days", "inbound_days"); if (id !== undefined) { set("retention_inbound_days", id); c.inbound_days = id; }
    const cap = int(r, "inbound_size_cap_mb", "inbound_size_cap_mb"); if (cap !== undefined) { set("inbound_size_cap_bytes", cap * MB); c.inbound_size_cap_mb = cap; }
    if (Object.keys(c).length) changes.retention = c;
  }
  if ("alerts" in b) {
    const a = section(b, "alerts"); const c: Record<string, unknown> = {};
    const br = int(a, "bounce_rate_pct", "bounce_rate_pct"); if (br !== undefined) { set("alert_bounce_rate_pct", br); c.bounce_rate_pct = br; }
    const mr = int(a, "min_recipients_per_hour", "min_recipients_per_hour"); if (mr !== undefined) { set("alert_bounce_min_recipients", mr); c.min_recipients_per_hour = mr; }
    const ch = int(a, "cooldown_hours", "cooldown_hours"); if (ch !== undefined) { set("alert_cooldown_hours", ch); c.cooldown_hours = ch; }
    const qp = int(a, "quota_pct", "quota_pct"); if (qp !== undefined) { set("alert_quota_pct", qp); c.quota_pct = qp; }
    if ("send_to" in a) {
      const to = a.send_to === null ? "" : str(a, "send_to", { max: 320 }) ?? "";
      if (to) { const p = parseAddress(to); if (!p || p.name) throw invalid("send_to", "must be one email address, such as ops@example.com"); set("alert_to", p.address); c.send_to = p.address; }
      else { set("alert_to", null); c.send_to = null; }
    }
    if (Object.keys(c).length) changes.alerts = c;
  }
  // The update check lives in KV: validated here, written after the rest.
  let updatesOn: boolean | undefined;
  if ("updates" in b) {
    const u = section(b, "updates");
    if (typeof u.check !== "boolean") throw invalid("updates.check", "must be true or false");
    updatesOn = u.check;
    if (updatesOn !== (await checkEnabled(env))) changes.updates = { check: updatesOn };
  }
  // Every section is validated above before anything is written. The token goes first: it is verified against Cloudflare
  // and refused as a whole, so a refused token leaves the other sections unwritten too.
  if ("token" in b) {
    const t = section(b, "token");
    const value = str(t, "value", { required: true, max: 512 });
    const tok = await tokenStatus(env);
    // The same account as the token being replaced: a rotation never moves the install to another account.
    await connectToken(env, { token: value, account_id: tok.connected ? tok.account_id : undefined }, actor);
  }
  // The switch is written first and put back if the database write fails, so a failed PATCH changes nothing.
  if (updatesOn !== undefined && changes.updates) await setCheckEnabled(env, updatesOn);
  try {
    if (sets.length) {
      set("updated_at", now);
      await env.DB.batch([
        env.DB.prepare(`UPDATE settings SET ${sets.join(", ")} WHERE id = 1`).bind(...binds),
        auditStatement(env, actor.sub, "settings.update", null, changes, actor.ip),
      ]);
    } else if (changes.updates) await auditStatement(env, actor.sub, "settings.update", null, changes, actor.ip).run();
  } catch (e) {
    if (updatesOn !== undefined && changes.updates) await setCheckEnabled(env, !updatesOn).catch(() => {});
    throw e;
  }
  return settingsView(env);
}

/** POST /api/settings/updates/check: the daily check, now. Off → 409; no answer → the last one, with ok false. */
export async function checkUpdatesNow(env: Env) {
  if (!(await checkEnabled(env))) throw new HttpError(409, "update_check_off", "The update check is off. Turn it on first.");
  const r = await checkForUpdate(env);
  return { ok: r.ok, update: await updateView(env) };
}

/**
 * POST /api/settings/token/test: the wizard's permission probes against the stored token. Results replace the stored
 * ones (same shape, fingerprint-bound); a required group failing opens `token_failed`, all passing resolves it.
 * Cloudflare unreachable → 502 and nothing stored.
 */
export async function testToken(env: Env, actor: { sub: string; ip: string }) {
  const creds = await getCredentials(env);
  const tok = await tokenStatus(env);
  const checks = await testPermissions(env, creds);
  const failed = checks.filter((c) => c.required && !c.ok);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE settings SET token_checked_at = ?1, token_permissions_json = ?2, updated_at = ?1 WHERE id = 1").bind(now, JSON.stringify({ fingerprint: tok.fingerprint, checks })),
    auditStatement(env, actor.sub, "token.test", null, { failed: checks.filter((c) => !c.ok).map((c) => c.name) }, actor.ip),
  ]);
  if (failed.length) await openAlert(env, "token_failed", "token", { error: failed.map((c) => `${c.name}: ${c.detail ?? "refused"}`).join("; ").slice(0, 512) });
  else await resolveAlert(env, "token_failed", "token");
  return { token: await tokenView(env) };
}

/* ---------- diagnostics ---------- */

export interface JobView { name: string; last_run_at: string | null; last_ok_at: string | null; last_error: string | null; lease: string | null; runs: number; detail: unknown }
export interface QueueCounts { dead_letters: number; orphan_events: number; outbox_backlog: number }

export async function queueCounts(env: Env): Promise<QueueCounts> {
  const r = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM dead_letters WHERE replayed_at IS NULL) AS dead_letters,
            (SELECT count(*) FROM events WHERE attempt_id IS NULL) AS orphan_events,
            (SELECT count(*) FROM deliveries WHERE state IN ('pending', 'queued', 'retrying')) AS outbox_backlog`,
  ).first<QueueCounts>();
  return r ?? { dead_letters: 0, orphan_events: 0, outbox_backlog: 0 };
}

export async function jobsView(env: Env): Promise<{ jobs: JobView[]; queue: QueueCounts; generated_at: string }> {
  const now = nowIso();
  const [jobs, queue] = await Promise.all([
    env.DB.prepare("SELECT name, last_run_at, last_ok_at, last_error, lease_until, runs, cursor_json FROM jobs ORDER BY name").all<{ name: string; last_run_at: string | null; last_ok_at: string | null; last_error: string | null; lease_until: string | null; runs: number; cursor_json: string | null }>(),
    queueCounts(env),
  ]);
  return {
    jobs: jobs.results.map((j) => {
      let detail: unknown = null;
      try { detail = j.cursor_json ? JSON.parse(j.cursor_json) : null; } catch { detail = null; }
      return { name: j.name, last_run_at: j.last_run_at, last_ok_at: j.last_ok_at, last_error: j.last_error, lease: j.lease_until && j.lease_until > now ? j.lease_until : null, runs: j.runs, detail };
    }),
    queue, generated_at: now,
  };
}

export async function deadLetters(env: Env) {
  const r = await env.DB.prepare("SELECT id, queue, app_id, error, received_at, replayed_at, substr(coalesce(body_json, ''), 1, 400) AS body_excerpt FROM dead_letters ORDER BY received_at DESC, id DESC LIMIT 100")
    .all<{ id: string; queue: string; app_id: string | null; error: string | null; received_at: string; replayed_at: string | null; body_excerpt: string }>();
  return { dead_letters: r.results.map((d) => ({ id: d.id, queue: d.queue, app_id: d.app_id, at: d.received_at, error: d.error, body_excerpt: d.body_excerpt, replayed_at: d.replayed_at })) };
}

const ADDRESS_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * GET /api/diagnostics: one JSON file for a support request. No secret, no message content, no address: the owner
 * identity and the alert mailbox are left out, alert and domain free text (provider errors, forwarding targets) is
 * dropped, and any address that still reaches a job error or an app's paused reason is masked before the file is built.
 */
export async function diagnostics(env: Env, host: string) {
  const [s, pf, jobs, alerts, domains, apps] = await Promise.all([
    settingsView(env), preflight(env), jobsView(env), listAlerts(env, "all"),
    env.DB.prepare("SELECT id, name, zone_name, onboarding_stage, onboarding_failed_stage, sending_state, receiving_state, receiving_default, subscription_ok_at, events_last_seen_at, last_checked_at, removed_at, created_at FROM domains ORDER BY created_at").all(),
    env.DB.prepare("SELECT id, name, state, paused_reason, webhook_state, is_system, archived_at, daily_budget_recipients, burst_per_minute, created_at FROM apps ORDER BY created_at").all(),
  ]);
  const { owner, alerts: alertSettings, ...rest } = s.settings;
  const { send_to: _to, ...thresholds } = alertSettings;
  const doc = {
    generated_at: nowIso(), host, version: env.COURIER_VERSION,
    settings: { ...rest, alerts: thresholds, owner: { team: owner.team, set_at: owner.set_at } },
    preflight: pf, jobs: jobs.jobs, queue: jobs.queue,
    alerts: alerts.slice(0, 100).map((a) => ({ id: a.id, kind: a.kind, scope: a.scope, state: a.state, opened_at: a.opened_at, resolved_at: a.resolved_at, acknowledged_at: a.acknowledged_at })),
    domains: domains.results, apps: apps.results,
  };
  return JSON.parse(JSON.stringify(doc).replace(ADDRESS_RE, "<address>")) as typeof doc;
}
