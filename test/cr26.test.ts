import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, OWNER } from "./dash";
import { E, connect, resetFake, onCf } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { server } from "../src/server";
import { OPERATE_TOOLS } from "../src/mcp-owner";

/** domain and app lifecycle through the owner MCP server, the same functions as the dashboard's forms. */
let cf: FakeCloudflare; let op: string; let rd: string;
async function rpc(body: unknown, token: string) {
  const res = await server.request("https://courier.example.com/mcp/owner", { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.9" }, body: JSON.stringify(body) }, E);
  return JSON.parse(await res.text());
}
const call = async (name: string, args: Record<string, unknown> = {}, token = op) => { const r = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token); if (r.error) throw new Error(JSON.stringify(r.error)); return r.result as { isError: boolean; structuredContent: any }; };
const ok = async (name: string, args: Record<string, unknown> = {}) => { const r = await call(name, args); if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent)}`); return r.structuredContent; };
const err = async (name: string, args: Record<string, unknown> = {}) => { const r = await call(name, args); expect(r.isError).toBe(true); return r.structuredContent.error as { name: string; message: string }; };
const confirmSend = () => { cf.send = (body) => ({ result: { message_id: "<probe@example.com>", delivered: [], queued: [body.to[0].address], permanent_bounces: [], suppressed_recipients: [body.to[1].address] } }); };

beforeEach(async () => {
  await resetDb(); await E.KV.delete("token:v1"); await E.KV.delete("destinations:v1");
  resetFake(); cf = new FakeCloudflare(); onCf(cf.handle);
  await connect();
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2, alert_to = NULL WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
  op = (await dash("POST", "/api/settings/owner-tokens", { name: "op", scope: "operate" })).body.secret;
  rd = (await dash("POST", "/api/settings/owner-tokens", { name: "rd", scope: "read" })).body.secret;
});

describe("domains through the owner server", () => {
  it("previews, adds, runs the stages to done, checks records, patches, toggles receiving, and refuses the read scope", async () => {
    expect(OPERATE_TOOLS.map((t) => t.name)).toContain("add_domain");
    for (const t of OPERATE_TOOLS) { const r = await call(t.name, { name: "x", id: "x", grants: ["x"], rules: [], enabled: true, email: "x", domain_id: "x", key_id: "x", grace_hours: 0, address: "x", reason: "x", app_id: "x", delivery_id: "x" }, rd); expect(r.structuredContent.error.name, t.name).toBe("scope_insufficient"); }
    expect((await err("add_domain", { name: "mail.example.com", dmarc: "quarantine" })).name).toBe("validation_error");
    expect((await err("add_domain", { name: "mail.example.com", preview: "yes" })).name).toBe("invalid_parameter");
    expect((await E.DB.prepare("SELECT count(*) AS n FROM domains").first<any>()).n).toBe(0);
    const pv = await ok("add_domain", { name: "Mail.Example.com.", preview: true });
    expect(pv.records.length).toBeGreaterThanOrEqual(5);
    expect((await E.DB.prepare("SELECT count(*) AS n FROM domains").first<any>()).n).toBe(0);
    const added = await ok("add_domain", { name: "mail.example.com", dmarc: "none" });
    const id = added.domain.id as string; expect(added.domain.stage).toBe("created");
    expect((await err("add_domain", { name: "mail.example.com" })).name).toMatch(/validation|conflict|exists/);
    expect((await err("add_domain", { name: "nope.unknown.tld" })).name).toBeTruthy();
    const audit = await E.DB.prepare("SELECT actor FROM audit WHERE action LIKE 'domain%' ORDER BY created_at").all<any>();
    expect(audit.results.length).toBeGreaterThan(0); for (const a of audit.results) expect(a.actor).toMatch(/^owner_token:ot_/);
    // Up to the probe without a confirming send: the stage result says the probe is pending and being retried, not failed.
    let out: any;
    for (let i = 0; i < 4; i++) { out = await ok("run_domain_stage", { id }); if (out.domain.stage === "drop_set") break; }
    expect(out.domain.stage).toBe("drop_set"); expect(out.pending).toBeNull();
    out = await ok("run_domain_stage", { id });
    expect(out.failed).toBeNull(); expect(out.pending).toMatchObject({ key: "drop_confirmed", tries: 1, max_tries: 10, retry_in_s: 30 }); expect(out.pending.note).toContain("retried automatically");
    confirmSend();
    for (let i = 0; i < 7; i++) { out = await ok("run_domain_stage", { id }); if (out.domain.stage === "done") break; if (out.failed) throw new Error(JSON.stringify(out.failed)); }
    expect(out.pending).toBeNull();
    expect(out.domain.stage).toBe("done");
    const rec = await ok("check_domain_records", { id }); expect(rec.records.length).toBeGreaterThan(0); expect(rec.stages.length).toBe(7);
    expect((await ok("patch_domain", { id, preview_enabled: false })).domain.preview_enabled).toBe(false);
    expect((await err("patch_domain", { id, receiving_default: "bounce" })).name).toBe("invalid_parameter");
    expect((await err("set_domain_receiving", { id })).name).toBe("invalid_parameter");
    const on = await ok("set_domain_receiving", { id, enabled: true, default: "drop" }); expect(on.domain.receiving).toBe("enabled");
    expect((await E.DB.prepare("SELECT receiving_default FROM domains WHERE id = ?1").bind(id).first<any>()).receiving_default).toBe("drop");
    const off = await ok("set_domain_receiving", { id, enabled: false }); expect(off.domain.receiving).toBe("off");
    const list = await ok("list_domains"); expect(list.domains.map((d: any) => d.id)).toEqual([id]);
  });

  it("rules and destinations: read, replace as a whole with validation, add a destination; removal is a plan unless plan=false and is blocked by a grant", async () => {
    const { domain } = await ok("add_domain", { name: "mail.example.com" }); const id = domain.id as string;
    confirmSend(); for (let i = 0; i < 7; i++) { const o = await ok("run_domain_stage", { id }); if (o.domain.stage === "done") break; }
    await ok("set_domain_receiving", { id, enabled: true });
    const app = await ok("create_app", { name: "desk", grants: [id] });
    expect(app.key.startsWith("cr_live_")).toBe(true); expect(app.shown_once).toBe(true);
    // An app rule needs an active app.
    expect((await err("put_domain_rules", { id, rules: [{ name: "Help", match: "exact", local_part: "help", action: "webhook", target: "nosuch" }] })).name).toBe("app_no_webhook");
    expect((await ok("put_domain_rules", { id, rules: [{ name: "Help", match: "exact", local_part: "help", action: "webhook", target_id: app.app.id }] })).rules[0]).toMatchObject({ target_id: app.app.id });
    expect((await ok("get_domain_rules", { id })).apps).toEqual([{ id: app.app.id, name: "desk", webhook: false }]);
    await ok("put_domain_rules", { id, rules: [] });
    await ok("update_app", { id: app.app.id, webhook_url: "https://desk.example.net/hook" });
    const r0 = await ok("get_domain_rules", { id }); expect(r0.rules).toEqual([]); expect(r0.destinations).toContain("owner@example.com");
    const r1 = await ok("put_domain_rules", { id, rules: [{ name: "Help", match: "exact", local_part: "help", action: "webhook", target_id: app.app.id }, { name: "Tickets", match: "wildcard", local_part: "t-*", action: "forward", target: "ops@example.com" }], catchall: "store" });
    expect(r1.rules.map((r: any) => r.local_part)).toEqual(["help", "t-*"]); expect(r1.catchall).toBe("store");
    expect((await err("put_domain_rules", { id, rules: [{ name: "Bad", match: "exact", local_part: "a b", action: "drop" }] })).name).toBe("validation_error");
    expect((await err("put_domain_rules", { id, rules: "nope" })).name).toBe("validation_error");
    expect((await ok("put_domain_rules", { id, rules: [{ id: r1.rules[0].id, name: "Help renamed", match: "exact", local_part: "help", action: "webhook", target: "desk" }] })).rules).toHaveLength(1);
    const dest = await ok("add_destination", { email: "Someone <new@example.net>" }); expect(dest.email).toBe("new@example.net");
    expect((await err("add_destination", { email: "not an address" })).name).toBe("validation_error");
    expect((await ok("list_destinations")).pending).toContain("new@example.net");
    // Removal: plan by default, blocked while an app has the grant.
    const plan = await ok("remove_domain", { id }); expect(plan.blocked_by.map((a: any) => a.id)).toEqual([app.app.id]);
    expect((await E.DB.prepare("SELECT removed_at FROM domains WHERE id = ?1").bind(id).first<any>()).removed_at).toBeNull();
    expect((await err("remove_domain", { id, plan: false })).name).toBeTruthy();
    await ok("remove_grant", { id: app.app.id, domain_id: id });
    const gone = await ok("remove_domain", { id, plan: false }); expect(gone.removed).toBe(true);
    expect((await E.DB.prepare("SELECT removed_at FROM domains WHERE id = ?1").bind(id).first<any>()).removed_at).not.toBeNull();
  });
});

describe("apps through the owner server", () => {
  it("creates, updates (webhook secret once), grants, keys, archive plan then archive, unarchive", async () => {
    const { domain } = await ok("add_domain", { name: "mail.example.com" }); const id = domain.id as string;
    confirmSend(); for (let i = 0; i < 7; i++) { const o = await ok("run_domain_stage", { id }); if (o.domain.stage === "done") break; }
    expect((await err("create_app", { name: "courier", grants: [id] })).name).toBe("validation_error");
    expect((await err("create_app", { name: "shop", grants: [] })).name).toBe("validation_error");
    expect((await err("create_app", { name: "shop" })).name).toBe("validation_error");
    const made = await ok("create_app", { name: "shop", grants: [id], description: "The shop", default_from: "Shop <no-reply@mail.example.com>" });
    const appId = made.app.id as string; expect(made.key.startsWith("cr_live_")).toBe(true);
    expect(JSON.stringify(await E.DB.prepare("SELECT * FROM keys WHERE app_id = ?1").bind(appId).all())).not.toContain(made.key.slice(-20));
    const up = await ok("update_app", { id: appId, webhook_url: "https://hooks.example.net/courier", daily_budget_recipients: 500, description: null });
    expect(up.webhook_secret).toMatch(/^whsec_/); expect(up.shown_once).toBe(true); expect(up.app.daily_budget_recipients).toBe(500); expect(up.app.description ?? "").toBe("");
    expect((await ok("update_app", { id: appId, burst_per_minute: 10 })).webhook_secret).toBeUndefined();
    expect((await err("update_app", { id: appId, daily_budget_recipients: 0 })).name).toBe("validation_error");
    expect((await err("update_app", { id: appId, webhook_url: "ftp://x" })).name).toBe("validation_error");
    // Keys
    const k2 = await ok("create_key", { id: appId }); expect(k2.key.startsWith("cr_live_")).toBe(true);
    const rot = await ok("rotate_key", { id: appId, key_id: k2.row.id, grace_hours: 1 }); expect(rot.key).not.toBe(k2.key); expect(rot.old.id).toBe(k2.row.id);
    const oldRow = await E.DB.prepare("SELECT state, grace_until FROM keys WHERE id = ?1").bind(k2.row.id).first<any>();
    expect(oldRow.state).toBe("grace"); expect(Date.parse(oldRow.grace_until) - Date.now()).toBeGreaterThan(50 * 60_000);
    expect((await err("rotate_key", { id: appId, key_id: rot.row.id })).name).toBe("validation_error");
    expect((await ok("revoke_key", { id: appId, key_id: rot.row.id })).row.state).toBe("revoked");
    const ws = await ok("rotate_webhook_secret", { id: appId }); expect(ws.secret).toMatch(/^whsec_/);
    // Grants
    const { domain: d2 } = await ok("add_domain", { name: "news.example.com" }); const id2 = d2.id as string;
    expect((await ok("add_grant", { id: appId, domain_id: id2 })).grants.map((g: any) => g.id).sort()).toEqual([id, id2].sort());
    const rg = await ok("remove_grant", { id: appId, domain_id: id2 }); expect(rg.grants.map((g: any) => g.id)).toEqual([id]);
    expect((await err("remove_grant", { id: appId, domain_id: "dom_nope" })).name).toBe("not_found");
    // Archive: plan first.
    const plan = await ok("archive_app", { id: appId }); expect(plan.keys.length).toBeGreaterThan(0);
    expect((await E.DB.prepare("SELECT state FROM apps WHERE id = ?1").bind(appId).first<any>()).state).toBe("active");
    const arch = await ok("archive_app", { id: appId, plan: false }); expect(arch.app.archived_at).toBeTruthy();
    expect((await E.DB.prepare("SELECT archived_at FROM apps WHERE id = ?1").bind(appId).first<any>()).archived_at).not.toBeNull();
    expect((await ok("unarchive_app", { id: appId })).app.archived_at).toBeFalsy();
    const audit = await E.DB.prepare("SELECT DISTINCT actor FROM audit WHERE target = ?1").bind(appId).all<any>();
    expect(audit.results.map((a) => a.actor)).toEqual([expect.stringMatching(/^owner_token:ot_/)]);
    // No plaintext key or secret anywhere in the audit trail.
    const trail = JSON.stringify((await E.DB.prepare("SELECT detail_json FROM audit").all()).results);
    for (const secret of [made.key, k2.key, rot.key, up.webhook_secret, ws.secret]) expect(trail).not.toContain(secret.slice(-16));
  });
});
