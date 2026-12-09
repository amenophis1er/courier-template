import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain } from "./dash";
import { E, resetFake, appWithKey } from "./send";

/** D1: the Apps list's 24 h columns come from the server, with the domain detail's definitions. */
beforeEach(async () => { await resetDb(); resetFake(); });

describe("GET /api/apps send columns", () => {
  it("counts attempts that reached Cloudflare in 24 h, their delivered and bounced recipients, and the last send", async () => {
    await seedDomain("dom_a", "a.example.com");
    const { app } = await appWithKey({ name: "shop" });
    const now = Date.now();
    const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
    const attempt = (id: string, state: string, when: string, n = 1) =>
      E.DB.prepare("INSERT INTO attempts (id, app_id, domain_id, from_addr, subject, recipient_count, charged, state, created_at, updated_at) VALUES (?1, ?2, 'dom_a', 'o@a.example.com', 's', ?5, ?5, ?3, ?4, ?4)").bind(id, app.id, state, when, n).run();
    const rcpt = (id: string, att: string, status: string, when: string) =>
      E.DB.prepare("INSERT INTO recipients (id, attempt_id, address, address_norm, field, status, terminal, created_at, updated_at) VALUES (?1, ?2, ?5, ?5, 'to', ?3, 1, ?4, ?4)").bind(id, att, status, when, `${id}@example.org`).run();
    await attempt("em_1", "sent", at(10), 2); await rcpt("rc_1", "em_1", "delivered", at(10)); await rcpt("rc_2", "em_1", "bounced_hard", at(10));
    await attempt("em_2", "partial", at(60)); await rcpt("rc_3", "em_2", "delivered", at(60));
    await attempt("em_3", "rejected", at(5)); // never reached Cloudflare: not counted, not the last send
    await attempt("em_4", "sent", at(3 * 24 * 60)); await rcpt("rc_4", "em_4", "delivered", at(3 * 24 * 60)); // older than 24 h
    // A soft bounce counts as bounced; a recipient still "sent" is not delivered; a recipient that changed a minute
    // ago on a 30 h old attempt is outside the window (the attempt's time decides, as on the domain detail).
    await attempt("em_5", "sent", at(30), 2); await rcpt("rc_5", "em_5", "bounced_soft", at(30)); await rcpt("rc_6", "em_5", "sent", at(30));
    await attempt("em_6", "sent", at(30 * 60)); await rcpt("rc_7", "em_6", "delivered", at(1));
    const r = await dash("GET", "/api/apps");
    const shop = (r.body.apps as any[]).find((a) => a.name === "shop");
    expect(shop).toMatchObject({ sent_24h: 3, delivered_24h: 2, bounced_24h: 2, last_send_at: at(10) });
    // D14: the log row says how many of its recipients were delivered.
    const log = await dash("GET", "/api/log?direction=out");
    expect((log.body.rows as any[]).find((x) => x.id === "em_1")).toMatchObject({ state: ["recipient", "bounced_hard"], delivered: 1, failed_final: 1, recipients: 2 });
    const system = (r.body.apps as any[]).find((a) => a.is_system);
    expect(system).toMatchObject({ sent_24h: 0, delivered_24h: 0, bounced_24h: 0, last_send_at: null });
  });
});

/** D13: inbound rows have no app, so the log names their domain. */
describe("log rows for inbound mail", () => {
  it("carry the receiving domain's name", async () => {
    await seedDomain("dom_a", "a.example.com");
    const now = new Date().toISOString();
    await E.DB.prepare("INSERT INTO inbound (id, domain_id, stage, envelope_from, envelope_to, subject, size_bytes, action, outcome, reason, created_at, updated_at) VALUES ('in_1', 'dom_a', 'done', 'x@example.org', 'help@a.example.com', 'Re: help', 100, 'forward', 'forward_failed', 'destination refused', ?1, ?1)").bind(now).run();
    const r = await dash("GET", "/api/log?direction=in");
    expect(r.body.rows).toEqual([expect.objectContaining({ id: "in_1", app: null, domain: "a.example.com" })]);
  });
});
