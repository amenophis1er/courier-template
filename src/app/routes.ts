import { Hono } from "hono";
import type { Env } from "../env";
import { HttpError, attachmentDisposition } from "../http";
import { preflight } from "../preflight";
import * as apps from "../apps";
import { bool, intOrNull, readJson, str, strList, invalid } from "../validate";
import { queryLog, dashboardEmail, rejectionDetail } from "../log";
import { listDeliveries, replayDelivery, replayDead, deadEvents, REPLAY_ALL_MAX, deliveryView } from "../webhooks";
import * as domains from "../domains";
import { listAlerts, acknowledgeAlert } from "../alerts";
import { audit, auditStatement } from "../access";
import { cancelScheduled } from "../send/queued";
import { inboundDetail, inboundObject } from "../inbound";
import { getRules, putRules, addDestination, destinationsView } from "../rules";
import { listSuppressions, addSuppression, removeSuppression, refreshSuppressions } from "../suppressions";
import * as setup from "../setup";
import * as passkeys from "../passkeys";
import { searchAudit } from "../auditlog";
import * as apptest from "../apptest";
import { overview, accountView, refreshAccount } from "../overview";
import { settingsView, patchSettings, testToken, jobsView, deadLetters, diagnostics, checkUpdatesNow, testAlerts } from "../settings";
import { listOwnerTokens, mintOwnerToken, revokeOwnerToken } from "../ownertokens";
import { checkRequest, answer } from "../oauth";
import * as templates from "../templates";

export type AppEnv = { Bindings: Env; Variables: { requestId: string; identity: { sub: string; email: string }; ip: string } };

export const RECOVERY = {
  message: "Ownsend stores its owner twice, in KV and in D1. Only one of them is set, so every dashboard request is refused until you repair it. Nothing re-bootstraps on its own.",
  steps: [
    "wrangler kv key delete owner:v1 --binding KV",
    "wrangler d1 execute courier --remote --command \"UPDATE settings SET owner_sub = NULL\"",
    "Reload this page and sign in. The first identity that passes Access becomes the owner.",
  ],
};

/**
 * Dashboard JSON routes (/app/api/*). Mounted behind the Access + owner gate in ./index.ts; tests mount them behind a fake identity.
 * Mutations must carry an Origin equal to the Worker's hostname (spec §7) and write an audit row (done in the service).
 */
export const routes = new Hono<AppEnv>();

routes.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("Origin");
    let ok = false;
    try { ok = !!origin && new URL(origin).origin === new URL(c.req.url).origin; } catch { ok = false; }
    if (!ok) throw new HttpError(403, "bad_origin", "Mutations must come from the dashboard origin.");
  }
  await next();
});

const actor = (c: { get: (k: "identity" | "ip") => unknown }) => ({ sub: (c.get("identity") as { sub: string }).sub, ip: (c.get("ip") as string) ?? "" });

routes.get("/api/whoami", async (c) => {
  const st = await passkeys.authState(c.env);
  const session = st.mode === "access" ? null : await passkeys.sessionOf(c.env, c.req.raw);
  return c.json({
    email: c.get("identity").email, sub: c.get("identity").sub, team: st.mode === "passkey" ? null : setup.teamHost(c.env.TEAM_DOMAIN), version: c.env.COURIER_VERSION, setup_step: await setup.currentStep(c.env),
    // A "just this once" session (12 hours, no passkey behind it) is marked so the header can say when it ends.
    auth: { mode: st.mode, session: !!session, session_expires_at: session?.expires_at ?? null, temporary: !!session && passkeys.isTemporary(session) },
  });
});

// Passkeys and sessions (A32): the owner's own; the ceremonies are the public /app/auth/* endpoints.
routes.get("/api/passkeys", async (c) => c.json(await passkeys.listPasskeys(c.env, c.get("identity").sub, c.req.raw)));
routes.post("/api/passkeys/:id/remove", async (c) => { await passkeys.removePasskey(c.env, c.get("identity").sub, c.req.param("id"), actor(c).ip); return c.json({ ok: true }); });
routes.post("/api/passkeys/:id/rename", async (c) => {
  const name = (str(await readJson(c.req.raw), "name", { required: true, max: 60 }) ?? "").trim();
  if (!name) throw new HttpError(422, "validation_error", "name is required.");
  await passkeys.renamePasskey(c.env, c.get("identity").sub, c.req.param("id"), name); return c.json({ ok: true });
});
routes.post("/api/auth/mode", async (c) => c.json({ mode: await passkeys.setMode(c.env, c.get("identity").sub, String((await readJson(c.req.raw)).mode ?? ""), actor(c).ip) }));
routes.post("/api/sessions/revoke-others", async (c) => c.json({ revoked: await passkeys.revokeOtherSessions(c.env, c.req.raw, c.get("identity").sub) }));
routes.get("/api/preflight", async (c) => c.json(await preflight(c.env)));
routes.get("/api/recovery", (c) => c.json(RECOVERY));

// First-run wizard (04 §1): each step saves on its own; the step is derived server-side.
routes.get("/api/setup", async (c) => c.json(await setup.setupView(c.env)));
routes.post("/api/setup/claim", async (c) => c.json(await setup.claimSetup(c.env, await readJson(c.req.raw), { ...actor(c), email: c.get("identity").email })));
routes.post("/api/setup/app", async (c) => c.json(await setup.createFirstApp(c.env, await readJson(c.req.raw), actor(c))));
routes.post("/api/setup/token", async (c) => c.json(await setup.connectToken(c.env, await readJson(c.req.raw), actor(c))));
routes.post("/api/setup/domain", async (c) => c.json(await setup.chooseDomain(c.env, await readJson(c.req.raw), actor(c))));
routes.post("/api/setup/test", async (c) => c.json(await setup.sendTest(c.env, await readJson(c.req.raw), actor(c), new URL(c.req.url).host)));
routes.post("/api/setup/received", async (c) => c.json(await setup.confirmReceived(c.env, await readJson(c.req.raw))));
routes.post("/api/setup/complete", async (c) => c.json(await setup.completeSetup(c.env, await readJson(c.req.raw), actor(c))));

// Domains (screens 5.1–5.3, W2). The list carries both the onboarding view and `sendable` for the grants checklist.
routes.get("/api/domains", async (c) => c.json({ domains: await domains.listDomainViews(c.env) }));
routes.get("/api/zones", async (c) => c.json({ zones: await domains.listZones(c.env) }));

routes.post("/api/domains", async (c) => {
  const b = await readJson(c.req.raw);
  if (b.preview === true) return c.json(await domains.previewDomain(c.env, b.name, b.dmarc === "none" ? "none" : "reject"));
  return c.json(await domains.createDomain(c.env, { name: b.name, dmarc: b.dmarc }, actor(c)), 201);
});
routes.get("/api/domains/:id", async (c) => c.json(await domains.domainDetail(c.env, c.req.param("id"))));
routes.get("/api/domains/:id/records", async (c) => c.json(await domains.recheckRecords(c.env, c.req.param("id"))));
routes.post("/api/domains/:id/stage", async (c) => c.json(await domains.runStage(c.env, c.req.param("id"), actor(c))));
routes.patch("/api/domains/:id", async (c) => {
  const b = await readJson(c.req.raw);
  const rd = str(b, "receiving_default", { max: 32 });
  if (rd !== undefined && rd !== "forward_owner" && rd !== "drop") throw invalid("receiving_default", "must be forward_owner or drop");
  return c.json({ domain: await domains.patchDomain(c.env, c.req.param("id"), { preview_enabled: bool(b, "preview_enabled"), receiving_default: rd as "forward_owner" | "drop" | undefined }, actor(c)) });
});
routes.get("/api/domains/:id/receiving", async (c) => c.json(await domains.receivingPlan(c.env, c.req.param("id"))));
routes.post("/api/domains/:id/receiving", async (c) => {
  const b = await readJson(c.req.raw);
  const enabled = bool(b, "enabled");
  if (enabled === undefined) throw invalid("enabled", "is required");
  if (!enabled) return c.json({ domain: await domains.disableReceiving(c.env, c.req.param("id"), actor(c)) });
  const d = str(b, "default", { max: 32 }) ?? "forward_owner";
  if (d !== "forward_owner" && d !== "drop") throw invalid("default", "must be forward_owner or drop");
  return c.json({ domain: await domains.enableReceiving(c.env, c.req.param("id"), d, actor(c)) });
});
routes.get("/api/domains/:id/remove-plan", async (c) => c.json(await domains.removePlan(c.env, c.req.param("id"))));
routes.delete("/api/domains/:id", async (c) => c.json(await domains.removeDomain(c.env, c.req.param("id"), actor(c))));

// Overview and the account panel.
routes.get("/api/overview", async (c) => c.json(await overview(c.env)));
routes.get("/api/account", async (c) => c.json(await accountView(c.env)));
routes.post("/api/account/refresh", async (c) => c.json(await refreshAccount(c.env, actor(c))));

// Settings and diagnostics.
routes.get("/api/settings", async (c) => c.json(await settingsView(c.env)));
routes.patch("/api/settings", async (c) => c.json(await patchSettings(c.env, await readJson(c.req.raw), actor(c))));
routes.post("/api/settings/token/test", async (c) => c.json(await testToken(c.env, actor(c))));
routes.post("/api/settings/updates/check", async (c) => c.json(await checkUpdatesNow(c.env)));
routes.post("/api/settings/alerts/test", async (c) => c.json(await testAlerts(c.env, c.env.PUBLIC_HOST || new URL(c.req.url).host, actor(c))));

// Templates. Paths take the id or the alias, as on Resend.
routes.get("/api/templates", async (c) => c.json(await templates.listTemplates(c.env, { limit: Number(c.req.query("limit") ?? 100) || 100, after: c.req.query("after") ?? null })));
routes.post("/api/templates", async (c) => c.json(await templates.createTemplate(c.env, await readJson(c.req.raw), actor(c)), 201));
routes.post("/api/templates/preview", async (c) => c.json(templates.preview(await readJson(c.req.raw))));
routes.get("/api/templates/:id", async (c) => c.json(await templates.getTemplate(c.env, c.req.param("id"))));
routes.patch("/api/templates/:id", async (c) => c.json(await templates.updateTemplate(c.env, c.req.param("id"), await readJson(c.req.raw), actor(c))));
routes.delete("/api/templates/:id", async (c) => c.json(await templates.deleteTemplate(c.env, c.req.param("id"), actor(c))));
routes.get("/api/templates/:id/versions", async (c) => c.json(await templates.listVersions(c.env, c.req.param("id"))));
routes.post("/api/templates/:id/publish", async (c) => {
  const b = await readJson(c.req.raw).catch(() => ({}));
  const version = intOrNull(b, "version", { min: 1, max: 1_000_000 });
  return c.json(await templates.publishTemplate(c.env, c.req.param("id"), actor(c), version ? { version } : {}));
});
routes.post("/api/templates/:id/duplicate", async (c) => c.json(await templates.duplicateTemplate(c.env, c.req.param("id"), actor(c)), 201));
routes.post("/api/templates/:id/test", async (c) => {
  const b = await readJson(c.req.raw).catch(() => ({} as Record<string, unknown>));
  return c.json(await templates.testSend(c.env, c.req.param("id"), b.values, c.env.PUBLIC_HOST || new URL(c.req.url).host, actor(c)));
});
// Owner connections for the owner MCP server: manual tokens shown once, OAuth connections approved on /app/connect.
routes.get("/api/settings/owner-tokens", async (c) => c.json({ tokens: await listOwnerTokens(c.env) }));
routes.post("/api/settings/owner-tokens", async (c) => c.json(await mintOwnerToken(c.env, await readJson(c.req.raw), actor(c)), 201));
routes.post("/api/settings/owner-tokens/:id/revoke", async (c) => c.json({ token: await revokeOwnerToken(c.env, c.req.param("id"), actor(c)) }));
// The OAuth consent screen's two calls: what is asked (validated, shown to the owner) and the owner's answer.
const ownOrigin = (c: { env: Env; req: { url: string } }) => `https://${c.env.PUBLIC_HOST || new URL(c.req.url).host}`;
routes.get("/api/oauth/request", async (c) => c.json(await checkRequest(c.env, ownOrigin(c), c.req.query())));
routes.post("/api/oauth/consent", async (c) => {
  const b = await readJson(c.req.raw);
  const params = b.params; if (!params || typeof params !== "object" || Array.isArray(params)) throw invalid("params", "must be an object");
  const approve = bool(b, "approve"); if (approve === undefined) throw invalid("approve", "is required");
  const scope = str(b, "scope") ?? "read";
  if (scope !== "read" && scope !== "operate") throw invalid("scope", "must be read or operate");
  const req = await checkRequest(c.env, ownOrigin(c), params as Record<string, unknown>);
  const a = actor(c);
  const redirect = await answer(c.env, req, a.sub, { approve, scope }, ownOrigin(c));
  await auditStatement(c.env, a.sub, approve ? "oauth_consent_approve" : "oauth_consent_deny", req.client.id, { client: req.client.name, scope, redirect_host: req.client.redirect_host }, a.ip).run();
  return c.json({ redirect });
});
routes.get("/api/jobs", async (c) => c.json(await jobsView(c.env)));
routes.get("/api/dead-letters", async (c) => c.json(await deadLetters(c.env)));
routes.get("/api/diagnostics", async (c) => {
  const d = await diagnostics(c.env, new URL(c.req.url).host);
  return new Response(JSON.stringify(d, null, 2), { headers: { "Content-Type": "application/json", "Content-Disposition": attachmentDisposition(`courier-diagnostics-${d.generated_at.slice(0, 19).replace(/[:T]/g, "-")}.json`), "Cache-Control": "private, no-store" } });
});

// Alerts.
// The audit log, read-only: Settings › Activity.
routes.get("/api/audit", async (c) => {
  const q = (k: string) => c.req.query(k) || null;
  const limit = Number(c.req.query("limit") ?? 50);
  return c.json(await searchAudit(c.env, { group: q("group"), actor: q("actor"), action: q("action"), target: q("target"), from: q("from"), to: q("to"), cursor: q("cursor"), limit: Number.isFinite(limit) ? limit : 50 }));
});
routes.get("/api/alerts", async (c) => c.json({ alerts: await listAlerts(c.env, c.req.query("state") === "all" ? "all" : "open"), generated_at: new Date().toISOString() }));
routes.post("/api/alerts/:id/ack", async (c) => {
  const a = actor(c);
  const alert = await acknowledgeAlert(c.env, c.req.param("id"), { sub: a.sub, ip: a.ip });
  if (!alert) throw new HttpError(404, "not_found", "No open, unacknowledged alert with that id.");
  return c.json({ alert });
});

// Apps (screens 4.1 to 4.5)
routes.get("/api/apps", async (c) => c.json({ apps: await apps.listApps(c.env, c.req.query("archived") === "1") }));

routes.post("/api/apps", async (c) => {
  const b = await readJson(c.req.raw);
  const grants = strList(b, "grants") ?? [];
  const r = await apps.createApp(c.env, { name: str(b, "name", { required: true, max: 64 })!, description: str(b, "description", { max: 256 }), grants, default_from: str(b, "default_from", { max: 320 }) }, actor(c));
  return c.json({ app: r.app, key: r.key, shown_once: true }, 201);
});

routes.get("/api/apps/:id", async (c) => c.json(await apps.appDetail(c.env, c.req.param("id"))));

routes.patch("/api/apps/:id", async (c) => {
  const b = await readJson(c.req.raw);
  const patch: apps.Patch = {
    // Explicit null clears a text field, like the other nullable fields.
    description: b.description === null ? "" : str(b, "description", { max: 256 }),
    default_from: b.default_from === null ? "" : str(b, "default_from", { max: 320 }),
    recipient_allow: "recipient_allow" in b ? (b.recipient_allow === null ? null : strList(b, "recipient_allow", { max: 200, itemMax: 320 })!) : undefined,
    body_retention: bool(b, "body_retention"),
    daily_budget_recipients: intOrNull(b, "daily_budget_recipients", { min: 1, max: 10_000_000 }),
    burst_per_minute: intOrNull(b, "burst_per_minute", { min: 1, max: 100_000 }),
    webhook_url: "webhook_url" in b ? (b.webhook_url === null ? null : str(b, "webhook_url", { required: true, max: 2048 })!) : undefined,
  };
  const r = await apps.updateApp(c.env, c.req.param("id"), patch, actor(c), new URL(c.req.url).host);
  return c.json(r.webhook_secret ? { app: r.app, webhook_secret: r.webhook_secret, shown_once: true } : { app: r.app });
});

routes.post("/api/apps/:id/pause", async (c) => {
  const b = await readJson(c.req.raw);
  return c.json({ app: await apps.pauseApp(c.env, c.req.param("id"), str(b, "reason", { required: true, max: 256 })!, actor(c)) });
});
routes.post("/api/apps/:id/resume", async (c) => c.json({ app: await apps.resumeApp(c.env, c.req.param("id"), actor(c)) }));

routes.post("/api/apps/:id/grants", async (c) => {
  const b = await readJson(c.req.raw);
  return c.json({ grants: await apps.addGrant(c.env, c.req.param("id"), str(b, "domain_id", { required: true })!, actor(c)) });
});
routes.get("/api/apps/:id/grants/:domainId/impact", async (c) => c.json(await apps.grantImpact(c.env, c.req.param("id"), c.req.param("domainId"))));
routes.delete("/api/apps/:id/grants/:domainId", async (c) => c.json(await apps.removeGrant(c.env, c.req.param("id"), c.req.param("domainId"), actor(c))));

routes.post("/api/apps/:id/keys", async (c) => {
  // The body is optional: older clients post nothing.
  const text = await c.req.raw.text();
  let b: Record<string, unknown> = {};
  if (text.trim()) { try { b = JSON.parse(text); } catch { throw invalid("body", "must be JSON"); } if (!b || typeof b !== "object" || Array.isArray(b)) throw invalid("body", "must be a JSON object"); }
  const r = await apps.createKey(c.env, c.req.param("id"), actor(c), apps.keyName(b.name) ?? null, apps.keyMode(b.mode));
  return c.json({ key: r.key, row: r.row, shown_once: true }, 201);
});
routes.post("/api/apps/:id/keys/:keyId/rotate", async (c) => {
  const b = await readJson(c.req.raw);
  const grace = intOrNull(b, "grace_hours", { min: 0, max: apps.MAX_GRACE_HOURS });
  if (grace === undefined || grace === null) throw invalid("grace_hours", "is required (0 to 72)");
  const r = await apps.rotateKey(c.env, c.req.param("id"), c.req.param("keyId"), grace, actor(c));
  return c.json({ key: r.key, row: r.row, old: r.old, shown_once: true }, 201);
});
routes.post("/api/apps/:id/keys/:keyId/rename", async (c) => {
  const b = await readJson(c.req.raw);
  if (!("name" in b)) throw invalid("name", "is required (null clears it)");
  return c.json(await apps.renameKey(c.env, c.req.param("id"), c.req.param("keyId"), apps.keyName(b.name) ?? null, actor(c)));
});
routes.post("/api/apps/:id/keys/:keyId/revoke", async (c) => c.json(await apps.revokeKey(c.env, c.req.param("id"), c.req.param("keyId"), actor(c))));

routes.post("/api/apps/:id/webhook/rotate", async (c) => c.json({ ...(await apps.rotateWebhookSecret(c.env, c.req.param("id"), actor(c))), shown_once: true }));

routes.get("/api/apps/:id/test", async (c) => c.json(await apptest.appTestView(c.env, c.req.param("id"))));
routes.post("/api/apps/:id/test", async (c) => c.json(await apptest.sendAppTest(c.env, c.req.param("id"), await readJson(c.req.raw), actor(c), new URL(c.req.url).host)));
routes.get("/api/apps/:id/archive", async (c) => c.json(await apps.archivePlan(c.env, c.req.param("id"))));
routes.post("/api/apps/:id/archive", async (c) => c.json(await apps.archiveApp(c.env, c.req.param("id"), actor(c))));
routes.post("/api/apps/:id/unarchive", async (c) => c.json({ app: await apps.unarchiveApp(c.env, c.req.param("id"), actor(c)) }));

// Log and detail (04 §3, §7; 07 contract). .
const list = (v: string | undefined) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
routes.get("/api/log", async (c) => {
  const q = c.req.query();
  const direction = q.direction;
  if (direction && direction !== "out" && direction !== "in" && direction !== "rejected") throw new HttpError(400, "invalid_parameter", "direction is out, in or rejected.");
  const qt = q.q_type;
  if (qt && !["recipient", "sender", "courier_id", "message_id", "subject"].includes(qt)) throw new HttpError(400, "invalid_parameter", "q_type is not valid.");
  const limit = q.limit ? Number(q.limit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw new HttpError(400, "invalid_parameter", "limit is 1 to 200.");
  return c.json(await queryLog(c.env, { direction: direction as "out" | "in" | "rejected" | undefined, app: list(q.app), domain: list(q.domain), attempt: list(q.attempt), recipient_outcome: list(q.recipient_outcome), inbound_outcome: list(q.inbound_outcome), from: q.from, to: q.to, q_type: qt as never, q: q.q, cursor: q.cursor, limit, sandbox: (q.sandbox || null) as never }));
});
routes.get("/api/emails/:id", async (c) => c.json(await dashboardEmail(c.env, c.req.param("id"))));
// The owner cancels a scheduled email, as its app can; audited.
routes.post("/api/emails/:id/cancel", async (c) => {
  const id = c.req.param("id");
  const before = await c.env.DB.prepare("SELECT canceled_at, subject, app_id FROM attempts WHERE id = ?1").bind(id).first<{ canceled_at: string | null; subject: string; app_id: string }>();
  const out = await cancelScheduled(c.env, id, null);
  if (before && !before.canceled_at) await audit(c.env, actor(c).sub, "email.cancel", id, { subject: before.subject, app_id: before.app_id }, actor(c).ip);
  return c.json(out);
});
routes.get("/api/inbound/:id", async (c) => c.json(await inboundDetail(c.env, c.req.param("id"))));
routes.get("/api/inbound/:id/raw", async (c) => {
  const o = await inboundObject(c.env, c.req.param("id"), { raw: true });
  return new Response(o.body, { headers: { "Content-Type": o.contentType, "Content-Disposition": attachmentDisposition(o.filename), "Content-Length": String(o.size), "Cache-Control": "private, no-store" } });
});
routes.get("/api/inbound/:id/attachments/:n", async (c) => {
  const n = Number(c.req.param("n"));
  if (!Number.isInteger(n) || n < 0) throw new HttpError(404, "not_found", "No such attachment.");
  const o = await inboundObject(c.env, c.req.param("id"), { attachment: n });
  return new Response(o.body, { headers: { "Content-Type": o.contentType, "Content-Disposition": attachmentDisposition(o.filename), "Content-Length": String(o.size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
});
routes.get("/api/domains/:id/rules", async (c) => c.json(await getRules(c.env, c.req.param("id"))));
routes.get("/api/destinations", async (c) => c.json(await destinationsView(c.env)));
routes.post("/api/destinations", async (c) => c.json(await addDestination(c.env, await readJson(c.req.raw), actor(c))));
routes.put("/api/domains/:id/rules", async (c) => c.json(await putRules(c.env, c.req.param("id"), await readJson(c.req.raw), actor(c))));
// Suppressions (07 §Suppressions): the cache, Cloudflare behind add/remove/refresh.
routes.get("/api/suppressions", async (c) => c.json(await listSuppressions(c.env, { scope: c.req.query("scope"), reason: c.req.query("reason"), source: c.req.query("source"), address: c.req.query("address") })));
routes.post("/api/suppressions", async (c) => c.json({ suppression: await addSuppression(c.env, await readJson(c.req.raw), actor(c)) }, 201));
routes.post("/api/suppressions/refresh", async (c) => c.json(await refreshSuppressions(c.env, actor(c))));
routes.delete("/api/suppressions/:id", async (c) => c.json(await removeSuppression(c.env, c.req.param("id"), actor(c))));
routes.get("/api/rejections/:id", async (c) => c.json(await rejectionDetail(c.env, c.req.param("id"))));
routes.get("/api/apps/:id/deliveries", async (c) => {
  const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw new HttpError(400, "invalid_parameter", "limit is 1 to 200.");
  const state = list(c.req.query("state"));
  if (state && state.length > 5) throw new HttpError(400, "invalid_parameter", "state takes at most 5 values.");
  for (const s of state ?? []) if (!["pending", "queued", "delivered", "retrying", "dead"].includes(s)) throw new HttpError(400, "invalid_parameter", `state has no value "${s.slice(0, 20)}".`);
  if (!(await c.env.DB.prepare("SELECT 1 FROM apps WHERE id = ?1").bind(c.req.param("id")).first())) throw new HttpError(404, "not_found", "No such app.");
  return c.json(await listDeliveries(c.env, c.req.param("id"), { state, cursor: c.req.query("cursor"), limit }));
});
// How many events "Replay all dead" would replay now (capped at one more than a click handles).
routes.get("/api/apps/:id/deliveries/replayable", async (c) => {
  if (!(await c.env.DB.prepare("SELECT 1 FROM apps WHERE id = ?1").bind(c.req.param("id")).first())) throw new HttpError(404, "not_found", "No such app.");
  const n = (await deadEvents(c.env, c.req.param("id"), REPLAY_ALL_MAX + 1)).length;
  return c.json({ dead_events: Math.min(n, REPLAY_ALL_MAX), more: n > REPLAY_ALL_MAX });
});
routes.post("/api/apps/:id/deliveries/replay-dead", async (c) => c.json(await replayDead(c.env, c.req.param("id"), actor(c))));
routes.post("/api/apps/:id/deliveries/:deliveryId/replay", async (c) => c.json({ delivery: deliveryView(await replayDelivery(c.env, c.req.param("id"), c.req.param("deliveryId"), actor(c))) }, 201));

routes.all("/api/*", () => { throw new HttpError(404, "not_found", "No such dashboard route."); });
