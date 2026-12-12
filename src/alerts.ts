import type { Env } from "./env";
import { newId, nowIso } from "./ids";
import { explainDnsInline, stageName } from "./reasons";

/**
 * Alerts (spec §3.9, §6.4): one open row per (kind, scope). Opening and resolving are guarded inserts/updates, so two
 * runs cannot open twice. Notices (mail to the owner) are sent by the alerts runner; this module keeps the rows.
 */
export type AlertKind = "bounce_rate" | "domain_failed" | "quota_daily" | "allowance_monthly" | "reputation" | "token_failed" | "events_silent" | "forward_failed" | "db_size"
  | "complaint_rate" | "webhook_failing" | "budget_near" | "key_grace";
/** The kinds an owner can be told about (and mute), with a plain name for the settings page. */
export const NOTICE_KINDS: { kind: AlertKind; label: string }[] = [
  { kind: "bounce_rate", label: "Bounce rate" }, { kind: "complaint_rate", label: "Complaint rate" },
  { kind: "domain_failed", label: "A domain cannot send" }, { kind: "events_silent", label: "No delivery events from Cloudflare" },
  { kind: "token_failed", label: "Cloudflare refused the API token" }, { kind: "forward_failed", label: "Forwarding failed" },
  { kind: "webhook_failing", label: "An app's webhook is failing" }, { kind: "budget_near", label: "An app near its daily budget" },
  { kind: "key_grace", label: "An old key still in use as its grace ends" }, { kind: "db_size", label: "Database size" },
];

/** Detail JSON stays valid: long strings are cut, not the document. */
const detailJson = (detail: unknown) => JSON.stringify(detail ?? null, (_k, v) => (typeof v === "string" && v.length > 512 ? v.slice(0, 512) + "…" : v)).slice(0, 4096);

export async function openAlert(env: Env, kind: AlertKind, scope: string, detail: unknown): Promise<boolean> {
  const now = nowIso();
  const r = await env.DB.prepare(
    "INSERT INTO alerts (id, kind, scope, state, opened_at, detail_json) SELECT ?1, ?2, ?3, 'open', ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE kind = ?2 AND scope = ?3 AND state = 'open')",
  ).bind(newId("al"), kind, scope, now, detailJson(detail)).run();
  if (r.meta.changes === 0) {
    // Already open: keep the detail current without touching opened_at.
    await env.DB.prepare("UPDATE alerts SET detail_json = ?3 WHERE kind = ?1 AND scope = ?2 AND state = 'open'").bind(kind, scope, detailJson(detail)).run();
  }
  return r.meta.changes === 1;
}

export async function resolveAlert(env: Env, kind: AlertKind, scope: string): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE alerts SET state = 'resolved', resolved_at = ?3 WHERE kind = ?1 AND scope = ?2 AND state = 'open'").bind(kind, scope, nowIso()).run();
  return r.meta.changes > 0;
}

export interface AlertRow { id: string; kind: AlertKind; scope: string; state: "open" | "resolved"; opened_at: string; resolved_at: string | null; acknowledged_at: string | null; detail_json: string | null }
/** The dashboard's shape (07 §Settings): a sentence, a link to the thing, and the raw detail. */
export interface AlertView { id: string; kind: AlertKind; scope: string; state: "open" | "resolved"; opened_at: string; resolved_at: string | null; acknowledged_at: string | null; text: string; link: string | null; link_label: string | null; detail: unknown }

export function alertView(a: AlertRow): AlertView {
  let detail: Record<string, unknown> = {};
  try { detail = (JSON.parse(a.detail_json ?? "{}") as Record<string, unknown>) ?? {}; } catch { /* truncated or old */ }
  const d = (k: string) => (typeof detail[k] === "string" ? (detail[k] as string) : null);
  const domain = d("domain") ?? a.scope;
  let text: string; let link: string | null = null; let link_label: string | null = null;
  switch (a.kind) {
    case "domain_failed":
      text = d("failed_stage") === "remove" ? `${domain}: removing it did not finish${d("error") ? `: ${explainDnsInline(d("error")!)}` : ""}` : d("failed_stage") ? `${domain}: adding it stopped at “${stageName(d("failed_stage"))}”${d("error") ? `: ${explainDnsInline(d("error")!)}` : ""}` : `${domain} cannot send any more${d("sending_reason") ? `: ${explainDnsInline(d("sending_reason")!)}` : ""}`;
      link = `/app/domains/${a.scope}`; link_label = domain; break;
    case "events_silent":
      text = `${domain}: no delivery events from Cloudflare since the send at ${d("last_send_at") ?? "?"}`; link = `/app/domains/${a.scope}`; link_label = domain; break;
    case "token_failed":
      text = `Cloudflare refused the API token${d("error") ? `: ${d("error")}` : ""}`; link = "/app/settings"; link_label = "Settings"; break;
    case "forward_failed":
      text = `${domain}: forwarding failed${d("error") ? `: ${d("error")}` : ""}`; link = `/app/domains/${a.scope}`; link_label = domain; break;
    case "bounce_rate": {
      const name = d("name") ?? a.scope;
      const pct = typeof detail.rate_pct === "number" ? `${detail.rate_pct} %` : "over the threshold";
      text = `${name}: bounce rate ${pct} over the last hour (${detail.bounced ?? "?"} of ${detail.recipients ?? "?"} recipients)`;
      link = a.scope.startsWith("app:") ? `/app/apps/${a.scope.slice(4)}` : a.scope.startsWith("domain:") ? `/app/domains/${a.scope.slice(7)}` : null; link_label = name; break;
    }
    case "complaint_rate": {
      const name = d("name") ?? a.scope;
      const pct = typeof detail.rate_pct === "number" ? `${detail.rate_pct} %` : "over the threshold";
      text = `${name}: complaint rate ${pct} over the last 24 hours (${detail.complained ?? "?"} of ${detail.recipients ?? "?"} recipients)`;
      link = a.scope.startsWith("app:") ? `/app/apps/${a.scope.slice(4)}` : a.scope.startsWith("domain:") ? `/app/domains/${a.scope.slice(7)}` : null; link_label = name; break;
    }
    case "webhook_failing": {
      const name = d("name") ?? a.scope;
      text = `${name}: its webhook is failing${typeof detail.dead === "number" && detail.dead ? ` (${detail.dead} event${detail.dead === 1 ? "" : "s"} given up in 24 hours)` : ""}${d("last_error") ? `: ${d("last_error")}` : ""}`;
      link = `/app/apps/${a.scope.replace(/^app:/, "")}/webhook`; link_label = name; break;
    }
    case "budget_near": {
      const name = d("name") ?? a.scope;
      text = `${name}: ${detail.used ?? "?"} of its ${detail.limit ?? "?"} recipients for today used (${detail.pct ?? "?"} %)`;
      link = `/app/apps/${a.scope.replace(/^app:/, "")}/sending`; link_label = name; break;
    }
    case "key_grace": {
      const name = d("app") ?? "an app";
      text = `${name}: the old key ${d("prefix") ?? ""} is still in use and stops working at ${d("grace_until") ?? "?"}`;
      link = d("app_id") ? `/app/apps/${d("app_id")}/keys` : null; link_label = name; break;
    }
    case "db_size":
      text = `Ownsend's database is ${d("size") ?? "large"}`; link = "/app/settings/data#retention"; link_label = "Settings"; break;
    default:
      text = `${a.kind.replace(/_/g, " ")} on ${a.scope}`; break;
  }
  return { id: a.id, kind: a.kind, scope: a.scope, state: a.state, opened_at: a.opened_at, resolved_at: a.resolved_at, acknowledged_at: a.acknowledged_at, text, link, link_label, detail };
}

export async function listAlerts(env: Env, state: "open" | "all" = "open"): Promise<AlertView[]> {
  const r = await env.DB.prepare(`SELECT id, kind, scope, state, opened_at, resolved_at, acknowledged_at, detail_json FROM alerts ${state === "open" ? "WHERE state = 'open'" : ""} ORDER BY opened_at DESC LIMIT 200`).all<AlertRow>();
  return r.results.map(alertView);
}

/**
 * Acknowledge an open alert. The audit row is in the same batch, written only when the acknowledgement took (the INSERT
 * selects from the row just stamped). Null when there is no open, unacknowledged alert with that id.
 */
export async function acknowledgeAlert(env: Env, id: string, actor?: { sub: string; ip: string }): Promise<AlertView | null> {
  const at = nowIso();
  const r = await env.DB.batch([
    env.DB.prepare("UPDATE alerts SET acknowledged_at = ?2 WHERE id = ?1 AND state = 'open' AND acknowledged_at IS NULL").bind(id, at),
    // One ack per alert, so the audit id derives from the alert id: a concurrent second ack in the same millisecond is ignored.
    ...(actor ? [env.DB.prepare("INSERT OR IGNORE INTO audit (id, actor, action, target, detail_json, ip, created_at) SELECT ?3, ?4, 'alert.ack', ?1, 'null', ?5, ?2 FROM alerts WHERE id = ?1 AND acknowledged_at = ?2").bind(id, at, `au_ack_${id}`, actor.sub, actor.ip || null)] : []),
  ]);
  if (r[0].meta.changes !== 1) return null;
  const row = await env.DB.prepare("SELECT id, kind, scope, state, opened_at, resolved_at, acknowledged_at, detail_json FROM alerts WHERE id = ?1").bind(id).first<AlertRow>();
  return row ? alertView(row) : null;
}
