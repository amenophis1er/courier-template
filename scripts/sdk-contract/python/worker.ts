// The real Worker, for a contract run over HTTP on this machine (scripts/sdk-contract-python.sh): an SDK that is not
// JavaScript cannot be loaded into the test harness the way ownsend-node is, so it talks to `wrangler dev` instead.
// Added to the Worker: three routes under /__contract (seed, what reached Cloudflare, the server's webhook signer), and
// answers for Cloudflare's API, so nothing leaves this machine. Local only; never deployed.
import { Hono } from "hono";
import worker from "../../../src/index";
import type { Env } from "../../../src/env";
import { routes, type AppEnv } from "../../../src/app/routes";
import { errorResponse } from "../../../src/http";
import { handleInbound } from "../../../src/inbound";
import { outbound } from "../../../src/outbound";
import { storeToken } from "../../../src/token";
import { signPayload } from "../../../src/webhooks";
import { FakeCloudflare } from "../../../test/cf-fake";
import { mime, mail } from "../../../test/inbound-fake";

const OWNER = { sub: "sub-owner", email: "owner@example.com" };
const ORIGIN = "https://courier.example.com";

/** What was handed to Cloudflare's send endpoint, in order. */
const sent: unknown[] = [];
const cloudflare = new FakeCloudflare();

outbound.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith("https://api.cloudflare.com/client/v4/")) return new Response("ok", { status: 200 }); // a webhook endpoint
  if (/\/email\/sending\/send$/.test(new URL(url).pathname)) {
    const body = init?.body ? JSON.parse(init.body as string) : null;
    sent.push(body);
    const addresses = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map((a) => (typeof a === "string" ? a : (a as { address: string }).address));
    const queued = [...addresses(body?.to), ...addresses(body?.cc), ...addresses(body?.bcc)];
    return Response.json({ success: true, errors: [], messages: [], result: { message_id: `<m${sent.length}@contract.example>`, delivered: [], queued, permanent_bounces: [], suppressed_recipients: [] } });
  }
  const r = await cloudflare.handle(input, init);
  if (!r) throw new Error(`contract: no answer for ${url}`);
  return r;
};

/** The dashboard's routes behind a fixed owner, as test/dash.ts has them. */
const dashboard = new Hono<AppEnv>();
dashboard.use("*", async (c, next) => { c.set("identity", OWNER); c.set("ip", "203.0.113.9"); c.set("requestId", "req_CONTRACT"); await next(); });
dashboard.onError((e, c) => errorResponse(c, e));
dashboard.route("/app", routes);

async function dash(env: Env, method: string, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = method === "GET" ? {} : { Origin: ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await dashboard.request(`${ORIGIN}/app${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const text = await res.text();
  if (res.status >= 300) throw new Error(`seed: ${method} ${path} answered ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function seed(env: Env) {
  if (await env.DB.prepare("SELECT 1 AS x FROM domains WHERE id = 'dom_a'").first()) throw new Error("seed: already seeded; start from an empty state directory");
  await storeToken(env, "cf-contract-token-value", "acct0123456789abcdef", { sub: OWNER.sub, ip: "203.0.113.9" });
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO domains (id, zone_id, zone_name, name, sending_state, drop_suppressed, drop_suppressed_confirmed_at, receiving_state, created_at, updated_at) VALUES ('dom_a', 'zone1', 'example.com', 'a.example.com', 'verified', 1, ?1, 'enabled', ?1, ?1)").bind(now).run();
  const app = await dash(env, "POST", "/api/apps", { name: "shop", grants: ["dom_a"] });
  const test = await dash(env, "POST", `/api/apps/${app.app.id}/keys`, { mode: "test", name: "ci" });
  const tpl = await dash(env, "POST", "/api/templates", { name: "Welcome", alias: "welcome", subject: "Hi {{{NAME}}}", from: "Shop <orders@a.example.com>", html: "<p>Hi {{{NAME}}}</p>", variables: [{ key: "NAME", type: "string" }] });
  await dash(env, "POST", `/api/templates/${tpl.id}/publish`);
  await dash(env, "PUT", "/api/domains/dom_a/rules", { rules: [{ name: "jobs", match: "exact", local_part: "jobs", action: "webhook", target: "shop" }] });
  const inbound: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await handleInbound(env, mail(mime({ to: "jobs@a.example.com", subject: `m${i}`, messageId: `<m${i}@sender.example>`, text: "hi", attachments: i === 0 ? [{ name: "cv.txt", type: "text/plain", content: "my cv" }] : [] }), { to: "jobs@a.example.com" }));
    inbound.push(r.id as string);
  }
  return { key: app.key, test_key: test.key, from: "orders@a.example.com", to: "ann@example.org", inbound };
}

export default {
  ...worker,
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__contract/")) {
      try {
        if (url.pathname === "/__contract/seed" && req.method === "POST") return Response.json(await seed(env));
        if (url.pathname === "/__contract/sent") return Response.json(sent);
        if (url.pathname === "/__contract/sign" && req.method === "POST") {
          const { secrets, body } = (await req.json()) as { secrets: string[]; body: string };
          return Response.json({ header: await signPayload(secrets, body) });
        }
        return new Response("no such contract route", { status: 404 });
      } catch (e) {
        return new Response(e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e), { status: 500 });
      }
    }
    return worker.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
