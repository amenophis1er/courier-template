// The real Worker with made-up data, for looking at the dashboard on this machine (scripts/demo.sh): the site's
// screenshots come from it. Added to the Worker: the owner is signed in on every request under /app, Cloudflare's API
// is answered here so nothing leaves this machine, and POST /__demo/seed fills an empty install with a fortnight of a
// small shop's mail. Local only; never deployed.
import { Hono } from "hono";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { routes, type AppEnv } from "../../src/app/routes";
import { errorResponse } from "../../src/http";
import { handleEvent } from "../../src/events";
import { handleInbound } from "../../src/inbound";
import { outbound } from "../../src/outbound";
import { storeToken } from "../../src/token";
import { FakeCloudflare } from "../../test/cf-fake";
import { mime, mail } from "../../test/inbound-fake";

const OWNER = { sub: "sub-owner", email: "sam@acme.example" };
const ORIGIN = "https://mail.acme.example";
const ZONE = "acme.example";
const DAY = 86_400_000;

const cloudflare = new FakeCloudflare();
cloudflare.zones = [{ id: "zone1", name: ZONE }];
cloudflare.createMakesRecords = true;
cloudflare.addresses = [{ id: "addr1", email: "sam@acme.example", verified: "2026-11-01T00:00:00Z" }, { id: "addr2", email: "support-team@acme.example", verified: "2026-11-01T00:00:00Z" }];
let sent = 0;
let version = "demo";

outbound.fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith("/version.json")) return Response.json({ version, released_at: new Date().toISOString(), changelog_url: "https://ownsend.dev/changelog/" });
  if (!url.startsWith("https://api.cloudflare.com/client/v4/")) return new Response("ok", { status: 200 }); // an app's webhook endpoint
  if (/\/email\/sending\/send$/.test(new URL(url).pathname)) {
    const body = init?.body ? JSON.parse(init.body as string) : null;
    const addresses = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map((a) => (typeof a === "string" ? a : (a as { address: string }).address));
    const all = [...addresses(body?.to), ...addresses(body?.cc), ...addresses(body?.bcc)];
    // The onboarding probe's address is on Cloudflare's suppression list: answering so is what confirms the domain.
    const suppressed = all.filter((x) => x.startsWith("suppressed-probe@"));
    return Response.json({ success: true, errors: [], messages: [], result: { message_id: `<demo${++sent}@${ZONE}>`, delivered: [], queued: all.filter((x) => !suppressed.includes(x)), permanent_bounces: [], suppressed_recipients: suppressed } });
  }
  const r = await cloudflare.handle(input, init);
  if (!r) throw new Error(`demo: no answer for ${url}`);
  return r;
};

/** The dashboard behind a fixed owner: its routes, then its files, as src/app/index.ts serves them after the gate. */
const dashboard = new Hono<AppEnv>();
dashboard.use("*", async (c, next) => { c.set("identity", OWNER); c.set("ip", "203.0.113.9"); c.set("requestId", "req_DEMO"); await next(); });
dashboard.onError((e, c) => errorResponse(c, e));
dashboard.route("/app", routes);
dashboard.get("*", async (c) => {
  const url = new URL(c.req.url);
  const path = url.pathname.replace(/^\/app\/?/, "/");
  const res = await c.env.ASSETS.fetch(new Request(new URL(path === "/" ? "/index.html" : path, url.origin).toString(), { headers: c.req.raw.headers }));
  return res.status === 404 ? c.env.ASSETS.fetch(new Request(new URL("/index.html", url.origin).toString())) : res;
});

async function dash(env: Env, method: string, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = method === "GET" ? {} : { Origin: ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await dashboard.request(`${ORIGIN}/app${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const text = await res.text();
  if (res.status >= 300) throw new Error(`seed: ${method} ${path} answered ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function api(env: Env, ctx: ExecutionContext, key: string, path: string, body: unknown): Promise<any> {
  const res = await worker.fetch(new Request(`${ORIGIN}/api${path}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  if (res.status >= 300) throw new Error(`seed: POST /api${path} answered ${res.status} ${text}`);
  return JSON.parse(text);
}

/** The same numbers on every run, so two screenshots of one screen can be compared. */
function random(seed: number) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

const PEOPLE = ["Ada Okafor", "Bruno Lima", "Chloé Martin", "Dmitri Volkov", "Elena Rossi", "Farid Haddad", "Grace Kim", "Hugo Bernard", "Ines Sousa", "Jonas Weber", "Kemi Adeyemi", "Liam Murphy", "Maya Cohen", "Noor Rahman", "Oscar Lund", "Priya Nair", "Quentin Roy", "Rosa Vega", "Sven Olsen", "Tara Singh"];
const HOSTS = ["example.com", "example.org", "example.net"];
const PROVIDERS = ["gmail", "outlook", "yahoo", "icloud", "external_smtp"];
const address = (name: string, host: string) => `${name.toLowerCase().normalize("NFD").replace(/[^a-z ]/g, "").replace(" ", ".")}@${host}`;

interface Kind { app: "shop" | "billing" | "accounts"; from: string; subject: (n: number, who: string) => string; html: (who: string) => string; tag: string; weight: number }
const KINDS: Kind[] = [
  { app: "shop", from: "Acme Shop <orders@mail.acme.example>", subject: (n) => `Your order #${4100 + n} is confirmed`, html: (w) => `<p>Hi ${w},</p><p>Thanks for your order. We will email you again when it ships.</p>`, tag: "order-confirmation", weight: 5 },
  { app: "shop", from: "Acme Shop <orders@mail.acme.example>", subject: (n) => `Order #${4000 + n} has shipped`, html: (w) => `<p>Hi ${w},</p><p>Your parcel is on its way. Track it from your account.</p>`, tag: "shipping", weight: 4 },
  { app: "billing", from: "Acme Billing <billing@mail.acme.example>", subject: (n) => `Receipt for invoice INV-${2300 + n}`, html: (w) => `<p>Hi ${w},</p><p>We received your payment. The receipt is attached to your account.</p>`, tag: "receipt", weight: 3 },
  { app: "accounts", from: "Acme <no-reply@notify.acme.example>", subject: () => "Reset your password", html: (w) => `<p>Hi ${w},</p><p>Use the link below to choose a new password. It works for one hour.</p>`, tag: "password-reset", weight: 2 },
  { app: "accounts", from: "Acme <no-reply@notify.acme.example>", subject: () => "Confirm your email address", html: (w) => `<p>Hi ${w},</p><p>Confirm this address to finish creating your account.</p>`, tag: "verify-email", weight: 3 },
  { app: "accounts", from: "Acme <no-reply@notify.acme.example>", subject: () => "New sign-in to your account", html: (w) => `<p>Hi ${w},</p><p>We noticed a sign-in from a new device. If it was you, nothing to do.</p>`, tag: "security", weight: 1 },
];

function event(type: "delivered" | "bounced" | "deferred", messageId: string, recipient: string, at: string, n: number, provider: string, ms: number) {
  const delivery = type === "delivered" ? { status: "delivered", provider, deliveryTimeMs: ms, smtpStatusCode: "250", smtpResponse: "250 2.0.0 OK" }
    : type === "bounced" ? { status: "bounced", provider, smtpResponse: "550 5.1.1 The email account that you tried to reach does not exist" }
    : { status: "deferred", provider, smtpResponse: "451 4.2.0 Mailbox temporarily unavailable, try again later" };
  const bounce = type === "bounced" ? { type: "hard", classification: "permanent_failure", reason: "550 5.1.1 The email account that you tried to reach does not exist" }
    : type === "deferred" ? { type: "soft", classification: "temporary_failure", reason: "451 4.2.0 Mailbox temporarily unavailable, try again later" } : undefined;
  return {
    type: `cf.email.sending.message.${type}`,
    source: { type: "email.sending", zoneId: "zone1", domain: ZONE },
    payload: { eventId: `demo-${type}-${n}`, messageId, recipient, terminal: type !== "deferred", delivery, ...(bounce ? { bounce } : {}) },
    metadata: { accountId: "acct", eventSubscriptionId: "sub1", eventSchemaVersion: 1, eventTimestamp: at },
  };
}

async function seed(env: Env, ctx: ExecutionContext) {
  if (await env.DB.prepare("SELECT 1 AS x FROM domains LIMIT 1").first()) throw new Error("seed: already seeded; start from an empty state directory");
  version = env.COURIER_VERSION;
  const rnd = random(7);
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();

  await storeToken(env, "cf-demo-token-value", "0123456789abcdef0123456789abcdef", { sub: OWNER.sub, ip: "203.0.113.9" });
  const setupAt = iso(now - 21 * DAY);
  await env.KV.put("setup:v1", JSON.stringify({ claimed_at: setupAt, completed_at: setupAt }));

  await dash(env, "PATCH", "/api/settings", { alerts: { send_to: OWNER.email } });

  // Two sending domains, through the same stages the dashboard runs.
  const doms: Record<string, string> = {};
  for (const name of [`mail.${ZONE}`, `notify.${ZONE}`]) {
    const made = await dash(env, "POST", "/api/domains", { name });
    const id: string = made.domain.id;
    for (let i = 0; i < 12; i++) {
      const out = await dash(env, "POST", `/api/domains/${id}/stage`);
      if (out.failed) throw new Error(`seed: ${name} stopped at ${out.failed.key}: ${out.failed.error}`);
      if (out.domain.stage === "done") break;
    }
    doms[name] = id;
  }
  const mailDom = doms[`mail.${ZONE}`]!, notifyDom = doms[`notify.${ZONE}`]!;

  // Three apps: a key each, a webhook, a daily budget.
  const apps: Record<string, { id: string; key: string }> = {};
  for (const [name, grants, budget, description] of [["shop", [mailDom], 2000, "Storefront: order and shipping mail"], ["billing", [mailDom], 500, "Invoices and receipts"], ["accounts", [notifyDom], 1000, "Sign-up, password reset, security notices"]] as const) {
    const made = await dash(env, "POST", "/api/apps", { name, grants, description });
    await dash(env, "PATCH", `/api/apps/${made.app.id}`, { webhook_url: `https://${name}.${ZONE}/webhooks/ownsend`, daily_budget_recipients: budget });
    apps[name] = { id: made.app.id, key: made.key };
  }
  const sandbox = await dash(env, "POST", `/api/apps/${apps.accounts!.id}/keys`, { mode: "test", name: "ci" });
  await dash(env, "POST", `/api/apps/${apps.shop!.id}/keys`, { name: "staging" });

  for (const t of [
    { name: "Order confirmation", alias: "order-confirmation", subject: "Your order #{{{ORDER}}} is confirmed", from: "Acme Shop <orders@mail.acme.example>", html: "<h1>Thanks, {{{NAME}}}</h1><p>Order #{{{ORDER}}} is confirmed. We will email you again when it ships.</p>", variables: [{ key: "NAME", type: "string" }, { key: "ORDER", type: "string" }] },
    { name: "Receipt", alias: "receipt", subject: "Receipt for invoice {{{INVOICE}}}", from: "Acme Billing <billing@mail.acme.example>", html: "<p>Hi {{{NAME}}},</p><p>We received {{{AMOUNT}}} for invoice {{{INVOICE}}}.</p>", variables: [{ key: "NAME", type: "string" }, { key: "INVOICE", type: "string" }, { key: "AMOUNT", type: "string" }] },
    { name: "Password reset", alias: "password-reset", subject: "Reset your password", from: "Acme <no-reply@notify.acme.example>", html: "<p>Hi {{{NAME}}},</p><p><a href=\"{{{LINK}}}\">Choose a new password</a>. The link works for one hour.</p>", variables: [{ key: "NAME", type: "string" }, { key: "LINK", type: "string" }] },
  ]) {
    const tpl = await dash(env, "POST", "/api/templates", t);
    await dash(env, "POST", `/api/templates/${tpl.id}/publish`);
  }

  // Receiving on the shop's domain: a forward, two addresses handed to apps, the rest kept.
  await dash(env, "POST", `/api/domains/${mailDom}/receiving`, { enabled: true, default: "drop" });
  await dash(env, "PUT", `/api/domains/${mailDom}/rules`, { catchall: "store", rules: [
    { name: "Support", match: "exact", local_part: "support", action: "forward", target: "support-team@acme.example" },
    { name: "Order replies", match: "wildcard", local_part: "reply+*", action: "webhook", target: "shop" },
    { name: "Supplier invoices", match: "exact", local_part: "invoices", action: "webhook", target: "billing" },
  ] });

  // A fortnight of mail: each send goes through the public API with the app's key, then Cloudflare's events arrive.
  const total = KINDS.reduce((n, k) => n + k.weight, 0);
  const kind = () => { let x = rnd() * total; for (const k of KINDS) { if ((x -= k.weight) < 0) return k; } return KINDS[0]!; };
  const times: number[] = [];
  for (let d = 13; d >= 0; d--) {
    const weekend = [0, 6].includes(new Date(now - d * DAY).getUTCDay());
    const n = Math.round((weekend ? 9 : 22) + rnd() * 10 + (13 - d) * 0.6);
    for (let i = 0; i < n; i++) times.push(now - (d + rnd()) * DAY);
  }
  times.push(now - 150_000, now - 70_000, now - 20_000);
  times.sort((a, b) => a - b);
  const moves: D1PreparedStatement[] = [];
  const suppress: { email: string; at: string }[] = [];
  let n = 0, delayed = 0;
  for (const t of times) {
    const k = kind(); const who = pick(PEOPLE); const to = address(who, pick(HOSTS)); n++; const before = sent;
    // The reference makes every body different: two identical requests within a minute are one send to Ownsend.
    const html = `${k.html(who.split(" ")[0]!)}<p>Reference ${(100000 + n * 7919).toString(36).toUpperCase()}</p>`;
    const made = await api(env, ctx, apps[k.app]!.key, "/emails", { from: k.from, to: [to], subject: k.subject(n, who), html, text: html.replace(/<\/p><p>/g, "\n\n").replace(/<[^>]+>/g, ""), tags: [{ name: "category", value: k.tag }] });
    const id: string = made.id; const messageId = `<demo${sent}@${ZONE}>`;
    if (sent === before) throw new Error(`seed: send ${n} was answered from an earlier one`);
    const at = iso(t), provider = pick(PROVIDERS), ms = 600 + Math.floor(rnd() * 5200);
    moves.push(env.DB.prepare("UPDATE attempts SET created_at = ?2, updated_at = ?2, finished_at = ?2, budget_day = substr(?2, 1, 10) WHERE id = ?1").bind(id, at));
    moves.push(env.DB.prepare("UPDATE recipients SET created_at = ?2 WHERE attempt_id = ?1").bind(id, at));
    const x = rnd();
    if (now - t < 3 * 60_000) continue; // the last few are still on their way
    if (x < 0.01 && suppress.length < 4) { // a few bounces, never the 2 % at which the sender's health turns to Warning
      await handleEvent(env, event("bounced", messageId, to, iso(t + ms), n, provider, ms));
      suppress.push({ email: to, at: iso(t + ms) });
    } else if (delayed < 2 && now - t < 5 * 3_600_000 && now - t > (delayed ? 20 : 150) * 60_000) {
      delayed++; // two recent ones a mailbox has put off: still being retried
      // Dated now, then moved: news older than the send itself (made a moment ago) would not change a recipient still on its way.
      await handleEvent(env, event("deferred", messageId, to, iso(Date.now()), n, provider, ms));
      moves.push(env.DB.prepare("UPDATE recipients SET last_event_at = ?2, updated_at = ?2 WHERE attempt_id = ?1").bind(id, iso(t + ms)), env.DB.prepare("UPDATE events SET event_at = ?2 WHERE attempt_id = ?1").bind(id, iso(t + ms)));
    } else {
      const first = event("deferred", messageId, to, iso(t + ms), n, provider, ms);
      if (x < 0.06) await handleEvent(env, { ...first, payload: { ...first.payload, eventId: `demo-first-${n}` } });
      await handleEvent(env, event("delivered", messageId, to, iso(t + ms + (x < 0.06 ? 9 * 60_000 : 0)), n, provider, ms));
    }
  }
  // Two sandbox sends and three scheduled ones.
  for (const [subject, hoursAgo] of [["Confirm your email address", 2.2], ["Reset your password", 5.3]] as const) {
    const made = await api(env, ctx, sandbox.key, "/emails", { from: "Acme <no-reply@notify.acme.example>", to: ["delivered@ownsend.dev"], subject, text: "A sandbox send from the test suite." });
    moves.push(env.DB.prepare("UPDATE attempts SET created_at = ?2, updated_at = ?2, finished_at = ?2 WHERE id = ?1").bind(made.id, iso(now - hoursAgo * 3_600_000)), env.DB.prepare("UPDATE recipients SET created_at = ?2 WHERE attempt_id = ?1").bind(made.id, iso(now - hoursAgo * 3_600_000)));
  }
  for (const [app, from, subject, inHours, hoursAgo] of [["shop", "Acme Shop <orders@mail.acme.example>", "How was your order #4387?", 26, 0.4], ["billing", "Acme Billing <billing@mail.acme.example>", "Your subscription renews in 3 days", 9, 3.1], ["shop", "Acme Shop <orders@mail.acme.example>", "Your parcel arrives tomorrow", 3, 8.7]] as const) {
    const made = await api(env, ctx, apps[app]!.key, "/emails", { from, to: [address(pick(PEOPLE), pick(HOSTS))], subject, text: "Scheduled ahead of time.", scheduled_at: iso(now + inHours * 3_600_000) });
    moves.push(env.DB.prepare("UPDATE attempts SET created_at = ?2, updated_at = ?2 WHERE id = ?1").bind(made.id, iso(now - hoursAgo * 3_600_000)), env.DB.prepare("UPDATE recipients SET created_at = ?2 WHERE attempt_id = ?1").bind(made.id, iso(now - hoursAgo * 3_600_000)));
  }

  // Inbound mail over the same days.
  const inbound: [number, string, string, string, string, { name: string; type: string; content: string }[]?][] = [
    [0.08, "Grace Kim <grace.kim@example.org>", "support", "Where is my order #4391?", "Hi, my order has not moved since Monday. Can you check?"],
    [0.4, "Hugo Bernard <hugo.bernard@example.net>", "reply+4379", "Re: Order #4379 has shipped", "Thanks! Can I change the delivery address?"],
    [1.2, "Paperworks Ltd <accounts@paperworks.example>", "invoices", "Invoice PW-2291 for November", "Please find our invoice attached.", [{ name: "PW-2291.pdf", type: "application/pdf", content: "%PDF-1.4 demo" }]],
    [1.7, "Maya Cohen <maya.cohen@example.com>", "support", "Wrong size delivered", "I ordered a medium and received a large."],
    [2.3, "Liam Murphy <liam.murphy@example.org>", "hello", "Wholesale enquiry", "Do you offer wholesale pricing for orders over 200 units?"],
    [3.1, "Priya Nair <priya.nair@example.com>", "reply+4302", "Re: Your order #4302 is confirmed", "Please add gift wrapping if still possible."],
    [4.6, "Northgate Freight <billing@northgate.example>", "invoices", "Statement of account", "Your monthly statement is attached.", [{ name: "statement.pdf", type: "application/pdf", content: "%PDF-1.4 demo" }]],
    [6.2, "Oscar Lund <oscar.lund@example.net>", "press", "Interview request", "I write for a trade magazine and would like to talk to your founder."],
  ];
  for (const [daysAgo, from, local, subject, text, attachments] of inbound) {
    const at = now - daysAgo * DAY; const to = `${local}@mail.${ZONE}`;
    const r = await handleInbound(env, mail(mime({ from, to, subject, text, date: new Date(at).toUTCString(), messageId: `<${Math.floor(at / 1000)}@${from.split("@")[1]!.replace(">", "")}>`, attachments }), { from: from.replace(/.*<|>/g, ""), to }));
    if (r.id) moves.push(env.DB.prepare("UPDATE inbound SET created_at = ?2, updated_at = ?2 WHERE id = ?1").bind(r.id, iso(at)));
  }

  // Everything above happened "now": move it to when it is meant to have happened, and count today's budget again.
  for (let i = 0; i < moves.length; i += 50) await env.DB.batch(moves.slice(i, i + 50));
  const today = iso(now).slice(0, 10);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM bursts"),
    env.DB.prepare("UPDATE events SET received_at = event_at, applied_at = event_at WHERE event_at < ?1").bind(iso(now - 10 * 60_000)),
    env.DB.prepare("UPDATE budgets SET used = coalesce((SELECT sum(charged) FROM attempts a WHERE a.app_id = budgets.app_id AND a.budget_day = budgets.day AND a.refunded_at IS NULL), 0) WHERE day = ?1").bind(today),
    env.DB.prepare("UPDATE attempts SET created_at = ?1, updated_at = ?1, finished_at = ?1 WHERE request_ip = 'probe'").bind(setupAt),
    env.DB.prepare("UPDATE recipients SET created_at = ?1 WHERE attempt_id IN (SELECT id FROM attempts WHERE request_ip = 'probe')").bind(setupAt),
    // The install itself is three weeks old.
    env.DB.prepare("UPDATE apps SET created_at = ?1, updated_at = ?1").bind(setupAt),
    env.DB.prepare("UPDATE keys SET created_at = ?1, updated_at = ?1").bind(setupAt),
    env.DB.prepare("UPDATE grants SET created_at = ?1").bind(setupAt),
    env.DB.prepare("UPDATE domains SET created_at = ?1, updated_at = ?1, drop_suppressed_confirmed_at = ?1, subscription_ok_at = ?1").bind(setupAt),
    env.DB.prepare("UPDATE rules SET created_at = ?1, updated_at = ?1, last_hit_at = (SELECT max(i.created_at) FROM inbound i WHERE i.rule_id = rules.id)").bind(setupAt),
    env.DB.prepare("UPDATE templates SET created_at = ?1, updated_at = ?1, published_at = ?1").bind(iso(now - 16 * DAY)),
    env.DB.prepare("UPDATE template_versions SET created_at = ?1").bind(iso(now - 16 * DAY)),
    env.DB.prepare("UPDATE audit SET created_at = ?1").bind(setupAt),
  ]);

  // The suppression list as Cloudflare would hold it: the hard bounces, and one address the owner added.
  for (const s of suppress) cloudflare.suppressions.push({ id: cloudflare.id("sup"), email: s.email, scope: { type: "account" }, reason: "bounce", created_at: s.at });
  await dash(env, "POST", "/api/suppressions/refresh");
  await dash(env, "POST", "/api/suppressions", { address: "old-distributor@example.net", note: "Asked to be removed, 2 December" });

  return { sends: times.length, bounced: suppress.length, delayed, inbound: inbound.length, apps: Object.keys(apps) };
}

export default {
  ...worker,
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/__demo/seed" && req.method === "POST") {
      try { return Response.json(await seed(env, ctx)); } catch (e) { return new Response(e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e), { status: 500 }); }
    }
    if (url.pathname === "/app" || url.pathname.startsWith("/app/")) return dashboard.fetch(req, env, ctx);
    return worker.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
