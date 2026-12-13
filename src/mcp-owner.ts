import type { Env } from "./env";
import { HttpError } from "./http";
import { searchAudit } from "./auditlog";
import { str, strList, bool, intOrNull, invalid } from "./validate";
import { mcpServer, requireStr, optStr, optInt, optStrList, type ToolDef } from "./mcp-transport";
import { authenticateOwnerToken, type OwnerTokenRow } from "./ownertokens";
import { overview, accountView } from "./overview";
import { queryLog, dashboardEmail, rejectionDetail } from "./log";
import { inboundDetail } from "./inbound";
import * as apps from "./apps";
import * as domains from "./domains";
import { getRules, putRules, addDestination, destinationsView } from "./rules";
import { listSuppressions, addSuppression, removeSuppression } from "./suppressions";
import { listAlerts, acknowledgeAlert } from "./alerts";
import { alertSettingsView, patchSettings, testAlerts } from "./settings";
import { listDeliveries, replayDelivery, deliveryView } from "./webhooks";
import * as templates from "./templates";

/**
 * Owner-side MCP server: the dashboard for operators, at POST /mcp/owner. The caller holds an owner token from
 * Settings or an OAuth access token from the consent flow (src/oauth.ts). Scope `read` gets the read tools; `operate`
 * adds what the dashboard's forms do (OPERATE_TOOLS), each audited as `owner_token:<id>`. Without a token
 * the 401 points at the protected-resource metadata, so an MCP client can start the OAuth flow by itself.
 */
export const RESOURCE_PATH = "/mcp/owner";
export const SCOPES = { read: "courier.read", operate: "courier.operate" } as const;

const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const ID = (what: string) => ({ type: "object", properties: { id: S(`The ${what} id.`) }, required: ["id"] });

export const READ_TOOLS: readonly ToolDef[] = [
  { name: "overview", description: "What the dashboard's Overview shows: needs-attention rows (pending domains, webhook failures, token problems, storage), today's and this month's counts, recent failures.", inputSchema: { type: "object", properties: {} } },
  { name: "account", description: "The Cloudflare account panel: the token's state, domain and suppression counts, 30-day bounce and complaint rates with the reputation judgement, database size. Cloudflare exposes no sending quota, so none is shown.", inputSchema: { type: "object", properties: {} } },
  { name: "search_log", description: "Search the send/receive log: outbound emails, inbound messages and rejected sends across all apps. Filter by direction, app, domain, state, time and a free-text query on recipient, sender, Ownsend id, Message-ID or subject. Paged with cursor.", inputSchema: { type: "object", properties: {
    direction: S("out, in or rejected.", { enum: ["out", "in", "rejected"] }), app: { type: "array", items: S("App id, or `none` for rows without an app."), maxItems: 20 }, domain: { type: "array", items: S("Domain id."), maxItems: 20 },
    attempt: { type: "array", items: S("Outbound state: accepted, sent, partial, failed, unknown, rejected, canceled (a scheduled send canceled before it left; never counted as failed)."), maxItems: 10 }, recipient_outcome: { type: "array", items: S("Per-recipient outcome, e.g. delivered, bounced, complained, suppressed."), maxItems: 10 }, inbound_outcome: { type: "array", items: S("Inbound outcome."), maxItems: 10 }, sandbox: { type: "string", enum: ["only", "hide"], description: "only: just the emails sent with test (sandbox) keys; hide: leave them out." },
    from: S("ISO time, inclusive lower bound."), to: S("ISO time, exclusive upper bound."), q_type: S("What q matches.", { enum: ["recipient", "sender", "courier_id", "message_id", "subject"] }), q: S("The text to match."), cursor: S("The previous page's next_cursor."), limit: { type: "integer", minimum: 1, maximum: 200, default: 50 } } } },
  { name: "get_email", description: "One outbound email in full, as the dashboard sees it: bodies while retained, per-recipient status, Cloudflare's response, the event trail and webhook deliveries.", inputSchema: ID("Ownsend email (em_…)") },
  { name: "get_inbound", description: "One inbound message in full: parsed headers, text and html, authentication results, structured addresses, attachments, the rule that matched and the webhook deliveries.", inputSchema: ID("inbound message (in_…)") },
  { name: "get_rejection", description: "One pre-admission rejection: which key, why, what was sent.", inputSchema: ID("rejection") },
  { name: "list_apps", description: "Every app with its state (active, paused, archived), grants, budget and webhook.", inputSchema: { type: "object", properties: { include_archived: { type: "boolean", default: false } } } },
  { name: "get_app", description: "One app in detail: keys (prefixes only), grants, limits, webhook, recent activity.", inputSchema: ID("app") },
  { name: "list_deliveries", description: "An app's webhook deliveries, newest first, with state (pending, queued, delivered, retrying, dead), attempts and the last response.", inputSchema: { type: "object", properties: { app_id: S("The app id."), state: { type: "array", items: S("pending, queued, delivered, retrying or dead."), maxItems: 5 }, cursor: S("The previous page's next_cursor."), limit: { type: "integer", minimum: 1, maximum: 200, default: 50 } }, required: ["app_id"] } },
  { name: "list_domains", description: "Every sending/receiving domain with its onboarding stage and health.", inputSchema: { type: "object", properties: {} } },
  { name: "list_zones", description: "The zones on the Cloudflare account. A domain is one of these or a subdomain of one; check here before add_domain.", inputSchema: { type: "object", properties: {} } },
  { name: "get_domain", description: "One domain in detail: DNS records and their status, sending and receiving state, rules.", inputSchema: ID("domain") },
  { name: "list_suppressions", description: "The account suppression list (bounced, complained, manual), filterable by scope, reason, source and address.", inputSchema: { type: "object", properties: { scope: S("account, or a sending domain's name; comma-separated."), reason: S("Comma-separated reasons."), source: S("Comma-separated sources."), address: S("Address substring.") } } },
  { name: "list_alerts", description: "Open alerts (or all) with their text, scope, state and link.", inputSchema: { type: "object", properties: { state: S("open (default) or all.", { enum: ["open", "all"] }) } } },
  { name: "get_alert_settings", description: "How the owner is told about alerts: thresholds (bounce, complaint, budget), the email address, the webhook (its origin only), which kinds are on or muted, quiet hours and the cooldown.", inputSchema: { type: "object", properties: {} } },
  { name: "list_templates", description: "The account's email templates: id, name, alias, status (draft or published) and whether the draft has unpublished changes. Apps send a published one with template: {id, variables}.", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 100 }, after: S("Paging: the last id of the previous page.") } } },
  { name: "get_template", description: "One template in full (by id or alias): the draft's subject, from, html, text and declared variables, the published version number, and with versions=true its version history.", inputSchema: { type: "object", properties: { id: S("Template id or alias."), versions: { type: "boolean", default: false } }, required: ["id"] } },
  { name: "search_audit", description: "The audit log, newest first: sign-ins (passkey, just-this-once, mode changes), agent connections and what they did, app/key changes, domain and suppression changes, settings and installer actions. Each entry has a plain label, the actor (you, an agent by name, the installer, an app key), the target, the detail and the IP. Filter by group, actor kind or exact actor, action, target and time. Paged with cursor.", inputSchema: { type: "object", properties: {
    group: S("signin, agents, apps, domains or settings.", { enum: ["signin", "agents", "apps", "domains", "settings"] }), actor: S("owner, agent, installer, key, or an exact actor such as owner_token:<id>."), action: S("An exact action, e.g. passkey.login."), target: S("An exact target id."),
    from: S("ISO time, inclusive lower bound."), to: S("ISO time, exclusive upper bound."), cursor: S("The previous page's next_cursor."), limit: { type: "integer", minimum: 1, maximum: 200, default: 50 } } } },
];

export const OPERATE_TOOLS: readonly ToolDef[] = [
  { name: "pause_app", description: "Pause an app: its sends are refused with 403 app_paused until resumed. Give the reason shown in the dashboard.", inputSchema: { type: "object", properties: { id: S("The app id."), reason: S("Why, 1–256 characters.") }, required: ["id", "reason"] } },
  { name: "resume_app", description: "Resume a paused app.", inputSchema: ID("app") },
  { name: "add_suppression", description: "Add one address to the account suppression list (Cloudflare and Ownsend). Sends to it are dropped from then on.", inputSchema: { type: "object", properties: { address: S("One bare address, name@example.com.") }, required: ["address"] } },
  { name: "remove_suppression", description: "Remove a suppression by id. Ownsend refuses to remove the test address (suppressed-probe@) of a domain it has; one left by a domain that was removed (leftover: true) can be removed.", inputSchema: ID("suppression") },
  { name: "replay_delivery", description: "Queue a webhook delivery again, with a fresh attempt. Use when the receiving endpoint was fixed.", inputSchema: { type: "object", properties: { app_id: S("The app id."), delivery_id: S("The delivery id.") }, required: ["app_id", "delivery_id"] } },
  { name: "acknowledge_alert", description: "Acknowledge an open alert so it stops showing as new.", inputSchema: ID("alert") },
  { name: "set_alert_settings", description: "Change how the owner is told about alerts. Any subset. Setting a webhook URL the first time (or rotate_webhook_secret) returns its signing secret once. Every alert kind is on unless listed in kinds_off.", inputSchema: { type: "object", properties: {
    send_to: S("Email address for alerts; empty for the owner's."), webhook_url: S("HTTPS URL that receives a signed JSON POST per alert (Slack and Discord incoming webhooks work as they are); empty removes it."),
    rotate_webhook_secret: { type: "boolean" }, kinds_off: { type: "array", items: S("An alert kind, as get_alert_settings lists them.") },
    quiet_hours: { type: ["object", "null"], description: "Hours when notices wait and then go out as one digest; null for none.", properties: { start: { type: "integer", minimum: 0, maximum: 23 }, end: { type: "integer", minimum: 0, maximum: 23 }, tz: S("IANA time zone, e.g. Europe/Paris; UTC by default.") } },
    bounce_rate_pct: { type: "integer", minimum: 1, maximum: 50 }, complaint_rate_pct: { type: "number", minimum: 0.1, maximum: 10 }, min_recipients_per_hour: { type: "integer", minimum: 1 },
    quota_pct: { type: "integer", minimum: 50, maximum: 100, description: "An app's share of its daily budget that opens budget_near." }, cooldown_hours: { type: "integer", minimum: 1, maximum: 72 } } } },
  { name: "create_template", description: "Create an email template as a draft (publish_template makes it sendable). Placeholders are {{{KEY}}} and must be declared in variables.", inputSchema: { type: "object", properties: { name: S("1 to 128 characters."), alias: S("Optional: usable instead of the id when sending (template.id). Letters, digits, . _ -; null clears."), subject: S("Default subject; the send request's subject wins. May use {{{KEY}}}."), from: S("Default sender; the send request's from wins."), reply_to: S("Default reply-to."),
    html: S("The HTML body with {{{KEY}}} placeholders. Values are HTML-escaped."), text: { type: ["string", "null"], description: "Text body with placeholders; null generates it from the HTML, \"\" sends none." },
    variables: { type: "array", maxItems: 50, items: { type: "object", properties: { key: S("ASCII letters, digits, underscore; up to 50."), type: S("string or number.", { enum: ["string", "number"] }), fallback_value: { type: ["string", "number"], description: "Used when a send gives no value; without one the value is required." } }, required: ["key", "type"] }, description: "Every placeholder must be declared." } }, required: ["name", "html"] } },
  { name: "update_template", description: "Change a template's draft (any subset of fields). Sends keep using the published version until publish_template.", inputSchema: { type: "object", properties: { id: S("Template id or alias."), name: S("1 to 128 characters."), alias: S("Optional: usable instead of the id when sending (template.id). Letters, digits, . _ -; null clears."), subject: S("Default subject; the send request's subject wins. May use {{{KEY}}}."), from: S("Default sender; the send request's from wins."), reply_to: S("Default reply-to."),
    html: S("The HTML body with {{{KEY}}} placeholders. Values are HTML-escaped."), text: { type: ["string", "null"], description: "Text body with placeholders; null generates it from the HTML, \"\" sends none." },
    variables: { type: "array", maxItems: 50, items: { type: "object", properties: { key: S("ASCII letters, digits, underscore; up to 50."), type: S("string or number.", { enum: ["string", "number"] }), fallback_value: { type: ["string", "number"], description: "Used when a send gives no value; without one the value is required." } }, required: ["key", "type"] }, description: "Every placeholder must be declared." } }, required: ["id"] } },
  { name: "publish_template", description: "Publish the draft as a new version, which sends use from then on. With version, roll back: that earlier version is sent again and becomes the draft. Confirm with the owner first.", inputSchema: { type: "object", properties: { id: S("Template id or alias."), version: { type: "integer", minimum: 1, description: "An earlier version number to roll back to." } }, required: ["id"] } },
  { name: "test_alerts", description: "Send a test notice now on each channel (the webhook, signed, and an email to the alert address) and say whether each arrived.", inputSchema: { type: "object", properties: {} } },
  // Lifecycle: what the dashboard's forms do, so an agent can onboard a domain or set up an app with the owner approving in chat.
  { name: "add_domain", description: "Add a sending domain (a zone on the account or a subdomain of one, e.g. mail.example.com). With preview=true, only shows what would be created (zone, records). Returns the domain and the DNS records Ownsend adds; then run_domain_stage drives the onboarding.", inputSchema: { type: "object", properties: { name: S("The domain, e.g. mail.example.com."), dmarc: S("DMARC policy to publish: reject (default) or none.", { enum: ["reject", "none"] }), preview: { type: "boolean", default: false } }, required: ["name"] } },
  { name: "check_domain_records", description: "Re-check the domain's DNS records against Cloudflare and return each record's status and the onboarding stages.", inputSchema: ID("domain") },
  { name: "run_domain_stage", description: "Run the next onboarding stage of a domain (create → records → verify DNS → drop suppressed recipients → confirm drop with a probe send → subscribe to events → done). Call again while stage is not done. A `failed` field says what to fix. A `pending` field means the confirmation send is being retried by Ownsend itself (Cloudflare refuses mail from a new sending domain for about a minute): wait a minute and check with get_domain instead of re-running the stage.", inputSchema: ID("domain") },
  { name: "set_domain_receiving", description: "Turn receiving (Email Routing) on or off for a domain. When on, the default for mail no rule matches is forward_owner or drop.", inputSchema: { type: "object", properties: { id: S("The domain id."), enabled: { type: "boolean" }, default: S("forward_owner (default) or drop; only when enabling.", { enum: ["forward_owner", "drop"] }) }, required: ["id", "enabled"] } },
  { name: "patch_domain", description: "Change a domain's settings: preview_enabled (Cloudflare's flag on the sending domain; Ownsend itself lets a domain send only once DNS is verified and the drop check passed) and receiving_default.", inputSchema: { type: "object", properties: { id: S("The domain id."), preview_enabled: { type: "boolean" }, receiving_default: S("forward_owner or drop.", { enum: ["forward_owner", "drop"] }) }, required: ["id"] } },
  { name: "get_domain_rules", description: "The inbound rules of a domain: each rule's match (exact or wildcard local part), sender filter, size cap and action (webhook to an app, forward to a verified destination, store, drop), plus the catch-all and the verified destinations.", inputSchema: ID("domain") },
  { name: "put_domain_rules", description: "Replace a domain's inbound rules as a whole (the same contract as the dashboard): rules in order, each {id? (keep an existing rule's id to update it), name, match: exact|wildcard, local_part, sender_filter? (addresses or @domains), max_size_mb?, enabled?, action: webhook|forward|store|drop, target? (the app's name for webhook, a verified address for forward), target_id? (the app id for webhook, instead of target)}, and the catch-all drop|forward_owner|store. Read get_domain_rules first and send the full list back.", inputSchema: { type: "object", properties: { id: S("The domain id."), rules: { type: "array", items: { type: "object" }, maxItems: 50 }, catchall: S("drop, forward_owner or store.", { enum: ["drop", "forward_owner", "store"] }) }, required: ["id", "rules"] } },
  { name: "list_destinations", description: "The account's verified forwarding destinations (Email Routing addresses).", inputSchema: { type: "object", properties: {} } },
  { name: "add_destination", description: "Add a forwarding destination address; Cloudflare emails it a verification link, and rules can forward to it once verified.", inputSchema: { type: "object", properties: { email: S("One bare address.") }, required: ["email"] } },
  { name: "remove_domain", description: "Remove a domain from Ownsend and Cloudflare Email Sending. With plan=true (default), only returns what blocks it (apps granted the domain) and what would be deleted or kept. Call again with plan=false to remove.", inputSchema: { type: "object", properties: { id: S("The domain id."), plan: { type: "boolean", default: true } }, required: ["id"] } },
  { name: "create_app", description: "Create an app with its first API key. The key is returned once here and never again: hand it to the owner, do not store it elsewhere. Grants name the domains the app may send from.", inputSchema: { type: "object", properties: { name: S("1 to 64 characters: letters, digits, space, dot, underscore, dash."), description: S("Up to 256 characters."), grants: { type: "array", items: S("Domain id."), minItems: 1, maxItems: 50 }, default_from: S("Optional default From address on a granted domain.") }, required: ["name", "grants"] } },
  { name: "update_app", description: "Change an app's settings. Only the fields given change; null clears description, default_from, recipient_allow, daily_budget_recipients, burst_per_minute or webhook_url. Setting a webhook_url on an app that has no signing secret yet returns the secret once (rotate_webhook_secret otherwise).", inputSchema: { type: "object", properties: { id: S("The app id."), description: { type: ["string", "null"] }, default_from: { type: ["string", "null"] }, recipient_allow: { type: ["array", "null"], items: S("Address or @domain pattern."), maxItems: 200 }, body_retention: { type: "boolean" }, daily_budget_recipients: { type: ["integer", "null"], minimum: 1, maximum: 10000000 }, burst_per_minute: { type: ["integer", "null"], minimum: 1, maximum: 100000 }, webhook_url: { type: ["string", "null"] } }, required: ["id"] } },
  { name: "add_grant", description: "Let an app send from a domain.", inputSchema: { type: "object", properties: { id: S("The app id."), domain_id: S("The domain id.") }, required: ["id", "domain_id"] } },
  { name: "remove_grant", description: "Stop an app sending from a domain. Returns the impact (default From on that domain, recent sends, rules).", inputSchema: { type: "object", properties: { id: S("The app id."), domain_id: S("The domain id.") }, required: ["id", "domain_id"] } },
  { name: "create_key", description: "Issue an additional API key for an app; returned once. An optional name (up to 64 characters) tells keys apart. mode test makes a sandbox key (os_test_…): its sends are checked and logged but never sent, and not charged to the daily budget.", inputSchema: { type: "object", properties: { id: S("The app id."), name: S("Optional label, such as Production or Claude agent."), mode: { type: "string", enum: ["live", "test"], default: "live", description: "live (default) or test: a sandbox key." } }, required: ["id"] } },
  { name: "rename_key", description: "Set or clear a key's name; the key itself does not change.", inputSchema: { type: "object", properties: { id: S("The app id."), key_id: S("The key id (from get_app)."), name: { type: ["string", "null"], description: "The new name; null or empty clears it." } }, required: ["id", "key_id", "name"] } },
  { name: "rotate_key", description: "Replace a key with a new one, keeping the old one valid for grace_hours (0 to 72). The new key is returned once.", inputSchema: { type: "object", properties: { id: S("The app id."), key_id: S("The key id (from get_app)."), grace_hours: { type: "integer", minimum: 0, maximum: 72 } }, required: ["id", "key_id", "grace_hours"] } },
  { name: "revoke_key", description: "Revoke a key now. Emails the key scheduled that have not left yet fail when they come due, and are refunded; a rotation does not stop them.", inputSchema: { type: "object", properties: { id: S("The app id."), key_id: S("The key id.") }, required: ["id", "key_id"] } },
  { name: "rotate_webhook_secret", description: "Issue a new webhook signing secret (returned once); the old one keeps verifying for a while.", inputSchema: ID("app") },
  { name: "archive_app", description: "Archive an app: its keys are revoked, its grants removed and its inbound rules disabled. With plan=true (default) only returns what would happen.", inputSchema: { type: "object", properties: { id: S("The app id."), plan: { type: "boolean", default: true } }, required: ["id"] } },
  { name: "unarchive_app", description: "Bring an archived app back: grants on domains still present and the rules archiving disabled are restored, so inbound routing to it resumes; keys are not restored (create_key).", inputSchema: ID("app") },
];

const OPERATE = new Set(OPERATE_TOOLS.map((t) => t.name));
/** A boolean argument: absent → the default; anything but true/false is refused (a string "yes" must not create a domain). */
function flag(args: Record<string, unknown>, k: string, dflt: boolean): boolean {
  const v = args[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "boolean") throw new HttpError(400, "invalid_parameter", `${k} must be true or false.`);
  return v;
}

async function run(env: Env, t: OwnerTokenRow, name: string, args: Record<string, unknown>, ip: string, ownHost: string): Promise<unknown> {
  if (OPERATE.has(name) && t.scope !== "operate") throw new HttpError(403, "scope_insufficient", `${name} needs an owner token with the operate scope; this one is read-only.`);
  const actor = { sub: `owner_token:${t.id}`, ip };
  switch (name) {
    case "overview": return overview(env);
    case "account": return accountView(env);
    case "search_log": {
      const direction = optStr(args, "direction");
      if (direction && !["out", "in", "rejected"].includes(direction)) throw new HttpError(400, "invalid_parameter", "direction is out, in or rejected.");
      const qt = optStr(args, "q_type");
      if (qt && !["recipient", "sender", "courier_id", "message_id", "subject"].includes(qt)) throw new HttpError(400, "invalid_parameter", "q_type is not valid.");
      return queryLog(env, { direction: direction as "out" | "in" | "rejected" | undefined, app: optStrList(args, "app"), domain: optStrList(args, "domain"), attempt: optStrList(args, "attempt", 10), recipient_outcome: optStrList(args, "recipient_outcome", 10), inbound_outcome: optStrList(args, "inbound_outcome", 10),
        from: optStr(args, "from") ?? null, to: optStr(args, "to") ?? null, q_type: qt as "recipient" | undefined, q: optStr(args, "q") ?? null, cursor: optStr(args, "cursor") ?? null, limit: optInt(args, "limit", 1, 200, 50), sandbox: (optStr(args, "sandbox") ?? null) as never });
    }
    case "search_audit": return searchAudit(env, { group: optStr(args, "group") ?? null, actor: optStr(args, "actor") ?? null, action: optStr(args, "action") ?? null, target: optStr(args, "target") ?? null, from: optStr(args, "from") ?? null, to: optStr(args, "to") ?? null, cursor: optStr(args, "cursor") ?? null, limit: optInt(args, "limit", 1, 200, 50) });
    case "get_email": return dashboardEmail(env, requireStr(args, "id"));
    case "get_inbound": return inboundDetail(env, requireStr(args, "id"));
    case "get_rejection": return rejectionDetail(env, requireStr(args, "id"));
    case "list_apps": return { apps: await apps.listApps(env, args.include_archived === true) };
    case "get_app": return apps.appDetail(env, requireStr(args, "id"));
    case "list_deliveries": {
      const appId = requireStr(args, "app_id");
      const state = optStrList(args, "state", 5);
      for (const s of state ?? []) if (!["pending", "queued", "delivered", "retrying", "dead"].includes(s)) throw new HttpError(400, "invalid_parameter", `state has no value "${s.slice(0, 20)}".`);
      if (!(await env.DB.prepare("SELECT 1 FROM apps WHERE id = ?1").bind(appId).first())) throw new HttpError(404, "not_found", "No such app.");
      return listDeliveries(env, appId, { state, cursor: optStr(args, "cursor") ?? null, limit: optInt(args, "limit", 1, 200, 50) });
    }
    case "list_domains": return { domains: await domains.listDomainViews(env) };
    case "list_zones": return { zones: await domains.listZones(env) };
    case "get_domain": return domains.domainDetail(env, requireStr(args, "id"));
    case "list_suppressions": return listSuppressions(env, { scope: optStr(args, "scope") ?? null, reason: optStr(args, "reason") ?? null, source: optStr(args, "source") ?? null, address: optStr(args, "address") ?? null });
    case "list_alerts": return { alerts: await listAlerts(env, optStr(args, "state") === "all" ? "all" : "open") };
    case "get_alert_settings": return { alerts: await alertSettingsView(env) };
    case "set_alert_settings": {
      const out = (await patchSettings(env, { alerts: args }, actor)) as { alert_webhook_secret?: string };
      return { alerts: await alertSettingsView(env), ...(out.alert_webhook_secret ? { webhook_secret: out.alert_webhook_secret, note: "Shown once: keep it to verify Ownsend-Signature." } : {}) };
    }
    case "test_alerts": return testAlerts(env, ownHost, actor);
    case "list_templates": return templates.listTemplates(env, { limit: optInt(args, "limit", 1, 100, 100), after: optStr(args, "after") ?? null });
    case "get_template": { const id = requireStr(args, "id"); const t = await templates.getTemplate(env, id); return flag(args, "versions", false) ? { ...t, ...(await templates.listVersions(env, id)) } : t; }
    case "create_template": return templates.createTemplate(env, args, actor);
    case "update_template": { const { id: _id, ...rest } = args; return templates.updateTemplate(env, requireStr(args, "id"), rest, actor); }
    case "publish_template": { const v = intOrNull(args, "version", { min: 1, max: 1_000_000 }); return templates.publishTemplate(env, requireStr(args, "id"), actor, v ? { version: v } : {}); }
    case "pause_app": { const reason = requireStr(args, "reason"); if (reason.length > 256) throw new HttpError(400, "invalid_parameter", "reason is at most 256 characters."); return { app: await apps.pauseApp(env, requireStr(args, "id"), reason, actor) }; }
    case "resume_app": return { app: await apps.resumeApp(env, requireStr(args, "id"), actor) };
    case "add_suppression": return { suppression: await addSuppression(env, { address: requireStr(args, "address") }, actor) };
    case "remove_suppression": return removeSuppression(env, requireStr(args, "id"), actor);
    case "replay_delivery": return { delivery: deliveryView(await replayDelivery(env, requireStr(args, "app_id"), requireStr(args, "delivery_id"), actor)) };
    case "acknowledge_alert": { const a = await acknowledgeAlert(env, requireStr(args, "id"), actor); if (!a) throw new HttpError(404, "not_found", "No open, unacknowledged alert with that id."); return { alert: a }; }
    // Domains
    case "add_domain": {
      const dmarc = args.dmarc ?? "reject";
      if (dmarc !== "reject" && dmarc !== "none") throw new HttpError(422, "validation_error", "dmarc must be reject or none.");
      if (flag(args, "preview", false)) return domains.previewDomain(env, requireStr(args, "name"), dmarc);
      return domains.createDomain(env, { name: requireStr(args, "name"), dmarc }, actor);
    }
    case "check_domain_records": return domains.recheckRecords(env, requireStr(args, "id"));
    case "run_domain_stage": return domains.runStage(env, requireStr(args, "id"), actor);
    case "set_domain_receiving": {
      const id = requireStr(args, "id");
      if (args.enabled === undefined) throw new HttpError(400, "invalid_parameter", "enabled is required.");
      if (!flag(args, "enabled", false)) return { domain: await domains.disableReceiving(env, id, actor) };
      const d = optStr(args, "default")?.trim() ?? "forward_owner";
      if (d !== "forward_owner" && d !== "drop") throw new HttpError(400, "invalid_parameter", "default must be forward_owner or drop.");
      return { domain: await domains.enableReceiving(env, id, d, actor) };
    }
    case "patch_domain": {
      const rd = optStr(args, "receiving_default")?.trim();
      if (rd !== undefined && rd !== "forward_owner" && rd !== "drop") throw new HttpError(400, "invalid_parameter", "receiving_default must be forward_owner or drop.");
      const pe = args.preview_enabled; if (pe !== undefined && typeof pe !== "boolean") throw new HttpError(400, "invalid_parameter", "preview_enabled must be true or false.");
      return { domain: await domains.patchDomain(env, requireStr(args, "id"), { preview_enabled: pe as boolean | undefined, receiving_default: rd as "forward_owner" | "drop" | undefined }, actor) };
    }
    case "get_domain_rules": return getRules(env, requireStr(args, "id"));
    case "put_domain_rules": return putRules(env, requireStr(args, "id"), { rules: args.rules, catchall: args.catchall }, actor);
    case "list_destinations": return destinationsView(env);
    case "add_destination": return addDestination(env, { email: args.email }, actor);
    case "remove_domain": { const id = requireStr(args, "id"); if (flag(args, "plan", true)) return domains.removePlan(env, id); return domains.removeDomain(env, id, actor); }
    // Apps
    case "create_app": {
      const r = await apps.createApp(env, { name: str(args, "name", { required: true, max: 64 })!, description: str(args, "description", { max: 256 }), grants: strList(args, "grants") ?? [], default_from: str(args, "default_from", { max: 320 }) }, actor);
      return { app: r.app, key: r.key, shown_once: true };
    }
    case "update_app": {
      const b = args;
      const patch: apps.Patch = {
        description: b.description === null ? "" : str(b, "description", { max: 256 }),
        default_from: b.default_from === null ? "" : str(b, "default_from", { max: 320 }),
        recipient_allow: "recipient_allow" in b ? (b.recipient_allow === null ? null : strList(b, "recipient_allow", { max: 200, itemMax: 320 })!) : undefined,
        body_retention: bool(b, "body_retention"),
        daily_budget_recipients: intOrNull(b, "daily_budget_recipients", { min: 1, max: 10_000_000 }),
        burst_per_minute: intOrNull(b, "burst_per_minute", { min: 1, max: 100_000 }),
        webhook_url: "webhook_url" in b ? (b.webhook_url === null ? null : str(b, "webhook_url", { required: true, max: 2048 })!) : undefined,
      };
      const r = await apps.updateApp(env, requireStr(args, "id"), patch, actor, ownHost);
      return r.webhook_secret ? { app: r.app, webhook_secret: r.webhook_secret, shown_once: true } : { app: r.app };
    }
    case "add_grant": return { grants: await apps.addGrant(env, requireStr(args, "id"), requireStr(args, "domain_id"), actor) };
    case "remove_grant": return apps.removeGrant(env, requireStr(args, "id"), requireStr(args, "domain_id"), actor);
    case "create_key": { const r = await apps.createKey(env, requireStr(args, "id"), actor, apps.keyName(args.name) ?? null, apps.keyMode(args.mode)); return { key: r.key, row: r.row, shown_once: true }; }
    case "rename_key":
      // Required, so a call that forgets it never clears a name by accident; null or "" clears on purpose.
      if (!("name" in args)) throw new HttpError(400, "invalid_parameter", "name is required (null clears it).");
      return apps.renameKey(env, requireStr(args, "id"), requireStr(args, "key_id"), apps.keyName(args.name) ?? null, actor);
    case "rotate_key": {
      const grace = intOrNull(args, "grace_hours", { min: 0, max: apps.MAX_GRACE_HOURS });
      if (grace === undefined || grace === null) throw invalid("grace_hours", "is required (0 to 72)");
      const r = await apps.rotateKey(env, requireStr(args, "id"), requireStr(args, "key_id"), grace, actor);
      return { key: r.key, row: r.row, old: r.old, shown_once: true };
    }
    case "revoke_key": return apps.revokeKey(env, requireStr(args, "id"), requireStr(args, "key_id"), actor);
    case "rotate_webhook_secret": return { ...(await apps.rotateWebhookSecret(env, requireStr(args, "id"), actor)), shown_once: true };
    case "archive_app": { const id = requireStr(args, "id"); if (flag(args, "plan", true)) return apps.archivePlan(env, id); return apps.archiveApp(env, id, actor); }
    case "unarchive_app": return { app: await apps.unarchiveApp(env, requireStr(args, "id"), actor) };
  }
  throw new HttpError(400, "invalid_parameter", `Unknown tool ${name}.`);
}

export const mcpOwner = mcpServer<OwnerTokenRow>({
  authenticate: async (env, req) => {
    try { return await authenticateOwnerToken(env, req.headers.get("Authorization") ?? undefined); }
    catch (e) {
      // RFC 9728: tell the client where the authorization server is, so it can run the OAuth flow.
      if (e instanceof HttpError && e.statusCode === 401) {
        const origin = `https://${env.PUBLIC_HOST || new URL(req.url).host}`;
        const presented = !!req.headers.get("Authorization");
        throw new HttpError(401, e.name, e.message, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${RESOURCE_PATH}"${presented ? ', error="invalid_token"' : ""}` });
      }
      throw e;
    }
  },
  serverInfo: (_t, env) => ({ name: "ownsend-owner", title: "Ownsend (owner)", version: env.COURIER_VERSION }),
  instructions: (t, ctx) => `Operate the Ownsend install at ${ctx.ownHost} as its owner, through the connection "${t.name}" (${t.scope === "operate" ? "read and operate" : "read-only"}). Read tools mirror the dashboard: overview, log search, emails and inbound messages in full, apps, domains, suppressions, alerts, templates, the audit log.${t.scope === "operate" ? " Operate tools do what the dashboard's forms do: pause/resume apps, suppressions, replay deliveries, acknowledge alerts, add and onboard domains (add_domain then run_domain_stage until done), receiving and inbound rules, create and configure apps, keys and webhook secrets, archive, write and publish templates. Every write is audited to the owner. Tools that return a key or secret return it once: show it to the owner, never store it. Before a removal, archive or rotation, confirm with the owner; remove_domain and archive_app default to a plan." : " Writes need a connection with the operate scope."}`,
  tools: (t) => (t.scope === "operate" ? [...READ_TOOLS, ...OPERATE_TOOLS] : READ_TOOLS),
  knownTools: () => [...READ_TOOLS, ...OPERATE_TOOLS],
  run: (env, t, name, args, ctx) => run(env, t, name, args, ctx.ip, ctx.ownHost),
});
