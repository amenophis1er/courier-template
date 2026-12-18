import type { FetchLike } from "../src/outbound";

/**
 * A stateful fake of the Cloudflare API surface uses: zones, sending subdomains and their DNS, zone DNS records,
 * queues, event subscriptions, suppressions, Email Routing, and the send endpoint (the one test/send.ts already fakes is
 * reused when `send` is not overridden). Each call is logged; `fail(path, status, code)` makes the next matching call
 * fail once; `dnsStatus` decides what dns/status answers.
 */
export interface FakeSuppression { id: string; email: string; scope: { type: string; value?: string }; note?: string | null; reason?: string; read_only?: boolean; expires_at?: string | null; created_at?: string }
export interface Rec { id: string; type: string; name: string; content: string; priority?: number; locked?: boolean; created_on?: string }
export interface Sub { id: string; name: string; enabled: boolean; events: string[]; source: { type: string; zone_id?: string; domain?: string }; destination: { type: string; queue_id: string } }

export class FakeCloudflare {
  zones: { id: string; name: string }[] = [{ id: "zone1", name: "example.com" }, { id: "zone2", name: "other.org" }];
  /** D1 databases on the account; the real API reports `file_size` in bytes. */
  databases: { uuid: string; name: string; file_size: number }[] = [{ uuid: "d1-ownsend-uuid", name: "ownsend", file_size: 4_194_304 }];
  createMakesRecords = false;
  /** Like the real API: the sending domain's /dns hands out TXT values quoted. */
  quoteRequired = false;
  subdomains = new Map<string, { tag: string; zone: string; name: string; drop_suppressed_recipients: boolean; preview_enabled: boolean }>();
  records: Rec[] = [];
  queues = [{ queue_id: "q-events", queue_name: "ownsend-events" }, { queue_id: "q-jobs", queue_name: "ownsend-jobs" }];
  subscriptions: Sub[] = [];
  suppressions: FakeSuppression[] = [];
  routing = new Map<string, { enabled: boolean; status: string }>();
  /** Runs when a call switches a zone's routing on: a test adds what "someone else" creates in the same moment. */
  onZoneOn?: () => void;
  catchAll = new Map<string, { enabled: boolean; actions: { type: string; value?: string[] }[]; matchers: { type: string }[]; name?: string }>();
  rules = new Map<string, unknown[]>();
  addresses: { id: string; email: string; verified: string | null }[] = [
    { id: "addr1", email: "owner@example.com", verified: "2026-11-01T00:00:00Z" }, { id: "addr2", email: "ops@example.com", verified: "2026-11-01T00:00:00Z" }, { id: "addr3", email: "pending@example.com", verified: null },
  ];
  /** dns/status answer per subdomain tag: "ready" or a list of error codes. */
  dnsStatus = new Map<string, "ready" | string[]>();
  /** Send answers: a function of the body, or undefined to delegate to the caller's default. */
  send: ((body: any) => { status?: number; result?: any; errors?: { code: number; message: string }[] } | undefined) | null = null;
  calls: { method: string; path: string; body: any }[] = [];
  private fails: { re: RegExp; method?: string; status: number; code: number; message: string; times: number; skip: number; query: boolean }[] = [];
  private n = 0;
  id(p: string) { return `${p}${++this.n}`; }

  /** opts.skip lets that many matching calls through first; opts.query matches the path with its query string. */
  fail(path: RegExp, status = 400, code = 1000, message = "injected failure", times = 1, method?: string, opts: { skip?: number; query?: boolean } = {}) { this.fails.push({ re: path, method, status, code, message, times, skip: opts.skip ?? 0, query: !!opts.query }); }

  requiredFor(name: string): Omit<Rec, "id">[] {
    return [
      { type: "MX", name: `cf-bounce.${name}`, content: "route1.mx.cloudflare.net", priority: 69 },
      { type: "MX", name: `cf-bounce.${name}`, content: "route2.mx.cloudflare.net", priority: 71 },
      { type: "MX", name: `cf-bounce.${name}`, content: "route3.mx.cloudflare.net", priority: 83 },
      { type: "TXT", name: `cf-bounce.${name}`, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
      { type: "TXT", name: `cf-bounce._domainkey.${name}`, content: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhki" },
      { type: "TXT", name: `_dmarc.${name}`, content: "v=DMARC1; p=reject; rua=mailto:dmarc@example.com" },
    ];
  }

  private statusFor(tag: string, name: string) {
    const required = this.requiredFor(name);
    const st = this.dnsStatus.get(tag);
    if (st === "ready") return { status: "ready", records: required, errors: [] };
    if (Array.isArray(st)) return { status: "misconfigured", records: required, errors: st.map((code) => ({ code })) };
    // Derive from what exists: everything present → ready, else missing codes.
    const errors: { code: string; missing?: unknown }[] = [];
    const has = (r: Omit<Rec, "id">) => this.records.some((e) => e.type === r.type && e.name === r.name && (e.content === r.content || (r.type === "TXT" && r.name.startsWith("_dmarc.") && e.content.replace(/^"/, "").startsWith("v=DMARC1"))));
    if (!required.slice(0, 3).every(has)) errors.push({ code: "mx.missing" });
    if (!has(required[3])) errors.push({ code: "spf.missing" });
    if (!has(required[4])) errors.push({ code: "dkim.missing" });
    if (!has(required[5])) errors.push({ code: "dmarc.missing" });
    return { status: errors.length ? "unconfigured" : "ready", records: required, errors };
  }

  private ok(result: unknown, extra: Record<string, unknown> = {}, status = 200) { return Response.json({ success: true, errors: [], messages: [], result, ...extra }, { status }); }
  private err(status: number, code: number, message: string) { return Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status }); }

  handle: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace("/client/v4", "");
    const body = init?.body ? JSON.parse(init.body as string) : null;
    this.calls.push({ method, path: path + (url.search || ""), body });
    const f = this.fails.find((x) => x.re.test(x.query ? path + (url.search || "") : path) && (!x.method || x.method === method) && x.times > 0);
    if (f && f.skip > 0) f.skip--;
    else if (f) { f.times--; return this.err(f.status, f.code, f.message); }
    let m: RegExpMatchArray | null;

    if ((m = path.match(/^\/accounts\/[^/]+\/d1\/database$/)) && method === "GET") {
      const name = url.searchParams.get("name"); // the real API searches by name (substring), it does not filter exactly
      return this.ok(this.databases.filter((d) => !name || d.name.includes(name)).map((d) => ({ uuid: d.uuid, name: d.name, version: "production", created_at: "2026-12-01T00:00:00Z" })), { result_info: { page: 1, per_page: 100, count: this.databases.length, total_count: this.databases.length } });
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/]+)$/)) && method === "GET") {
      const d = this.databases.find((x) => x.uuid === m![1]);
      return d ? this.ok({ uuid: d.uuid, name: d.name, version: "production", num_tables: 23, file_size: d.file_size, created_at: "2026-12-01T00:00:00Z" }) : this.err(404, 7404, "not_found");
    }
    if (path === "/zones" && method === "GET") {
      const acct = url.searchParams.get("account.id");
      return this.ok(this.zones.map((z) => ({ ...z, status: "active", account: { id: acct } })), { result_info: { page: 1, total_pages: 1 } });
    }
    if ((m = path.match(/^\/zones\/([^/]+)\/email\/sending\/subdomains\/preview$/)) && method === "POST") return this.ok({ ...this.statusFor("", body.name), errors: [] });
    if ((m = path.match(/^\/zones\/([^/]+)\/email\/sending\/subdomains$/))) {
      if (method === "GET") return this.ok([...this.subdomains.values()].filter((s) => s.zone === m![1]).map((s) => ({ tag: s.tag, name: s.name, drop_suppressed_recipients: s.drop_suppressed_recipients, preview_enabled: s.preview_enabled, enabled: true })));
      if ([...this.subdomains.values()].some((s) => s.name === body.name)) return this.err(409, 10301, "sending subdomain already exists");
      const sub = { tag: this.id("sub"), zone: m[1], name: body.name, drop_suppressed_recipients: false, preview_enabled: true };
      this.subdomains.set(sub.tag, sub);
      // Like Cloudflare on a zone of the account: creating the sending domain writes its records (DMARC p=reject included).
      if (this.createMakesRecords) for (const r of this.requiredFor(sub.name)) {
        if (r.name.startsWith("_dmarc.") && this.records.some((e) => e.name === r.name && e.content.replace(/^"/, "").startsWith("v=DMARC1"))) continue; // an existing DMARC is left alone
        this.records.push({ created_on: new Date().toISOString(), id: this.id("rec"), ...r });
      }
      return this.ok({ tag: sub.tag, name: sub.name, drop_suppressed_recipients: false, preview_enabled: true, enabled: true });
    }
    if ((m = path.match(/^\/zones\/([^/]+)\/email\/sending\/subdomains\/([^/]+)(\/dns(\/status)?)?$/))) {
      const sub = this.subdomains.get(m[2]);
      if (!sub) return this.err(404, 10300, "no such subdomain");
      if (!m[3]) {
        if (method === "DELETE") { this.subdomains.delete(sub.tag); return this.ok({ tag: sub.tag }); }
        if (method === "PATCH") { if (body.drop_suppressed_recipients !== undefined) sub.drop_suppressed_recipients = body.drop_suppressed_recipients; if (body.preview_enabled !== undefined) sub.preview_enabled = body.preview_enabled; }
        return this.ok({ tag: sub.tag, name: sub.name, drop_suppressed_recipients: sub.drop_suppressed_recipients, preview_enabled: sub.preview_enabled, enabled: true });
      }
      if (m[4]) return this.ok(this.statusFor(sub.tag, sub.name));
      if (method === "GET") return this.ok(this.requiredFor(sub.name).map((r) => (this.quoteRequired && r.type === "TXT" ? { ...r, content: `"${r.content}"` } : r)));
      // POST dns = "fix": add what is missing (a DMARC that exists under any policy is left alone).
      for (const r of this.requiredFor(sub.name)) {
        const exists = this.records.some((e) => e.type === r.type && e.name === r.name && (e.content === r.content || (r.name.startsWith("_dmarc.") && e.content.replace(/^"/, "").startsWith("v=DMARC1"))));
        if (!exists) this.records.push({ created_on: new Date().toISOString(), id: this.id("rec"), ...r });
      }
      return this.ok(this.statusFor(sub.tag, sub.name));
    }
    if ((m = path.match(/^\/zones\/([^/]+)\/dns_records(\/([^/]+))?$/))) {
      if (m[3] && method === "DELETE") { const i = this.records.findIndex((r) => r.id === m![3]); if (i < 0) return this.err(404, 81044, "Record does not exist."); if (this.records[i].locked) return this.err(400, 1046, "This record is managed by Email Routing. Disable Email Routing to modify/remove this record."); this.records.splice(i, 1); return this.ok({ id: m[3] }); }
      // The real API returns TXT content quoted (and chunked past 255 bytes); the fake quotes on the way out.
      if (method === "GET") { const name = url.searchParams.get("name"); const type = url.searchParams.get("type"); return this.ok(this.records.filter((r) => (!name || r.name === name) && (!type || r.type === type)).map((r) => (r.type === "TXT" && !r.content.startsWith("\"") ? { ...r, content: `"${r.content}"` } : r))); }
      if (method === "POST") { const r = { id: this.id("rec"), type: body.type, name: body.name, content: body.content, priority: body.priority, created_on: new Date().toISOString() }; this.records.push(r); return this.ok(r); }
      if (m[3] && method === "PATCH") { const r = this.records.find((x) => x.id === m![3]); if (!r) return this.err(404, 81044, "Record does not exist."); if (body.content !== undefined) r.content = body.content; return this.ok(r); }
    }
    if (path.match(/^\/accounts\/[^/]+\/queues$/)) return this.ok(this.queues);
    if (path.match(/^\/accounts\/[^/]+\/email\/routing\/addresses$/) && method === "POST") {
      if (this.addresses.some((a) => a.email === body.email)) return this.err(409, 2002, "destination address already exists");
      const a = { id: this.id("addr"), email: body.email, verified: null }; this.addresses.push(a); return this.ok(a);
    }
    if (path.match(/^\/accounts\/[^/]+\/email\/routing\/addresses$/) && method === "GET") {
      const onlyVerified = url.searchParams.get("verified") === "true";
      const all = this.addresses.filter((a) => !onlyVerified || a.verified);
      const perPage = Math.min(Math.max(Number(url.searchParams.get("per_page") ?? 20), 5), 50), page = Number(url.searchParams.get("page") ?? 1);
      return this.ok(all.slice((page - 1) * perPage, page * perPage), { result_info: { page, per_page: perPage, count: all.length, total_count: all.length } });
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/event_subscriptions\/subscriptions(\/([^/]+))?$/))) {
      if (!m[2] && method === "GET") {
        const q = url.searchParams.get("queue_id");
        const all = this.subscriptions.filter((s) => !q || s.destination.queue_id === q);
        const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 20), 50), page = Number(url.searchParams.get("page") ?? 1);
        return this.ok(all.slice((page - 1) * perPage, page * perPage), { result_info: { page, per_page: perPage, total_pages: Math.max(1, Math.ceil(all.length / perPage)), count: all.length } });
      }
      if (!m[2] && method === "POST") {
        if (body.source?.type !== "email.sending" || !body.source.domain || !body.source.zone_id) return this.err(400, 1001, "invalid source");
        if (body.events.some((e: string) => e.startsWith("cf."))) return this.err(400, 1002, "unknown event type");
        const s: Sub = { id: this.id("esub"), name: body.name, enabled: body.enabled ?? true, events: body.events, source: body.source, destination: body.destination };
        this.subscriptions.push(s); return this.ok(s);
      }
      const s = this.subscriptions.find((x) => x.id === m![2]);
      if (!s) return this.err(404, 1003, "no such subscription");
      if (method === "DELETE") { this.subscriptions = this.subscriptions.filter((x) => x !== s); return this.ok({ id: s.id }); }
      if (method === "PATCH") { Object.assign(s, body); return this.ok(s); }
      return this.ok(s);
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/email\/sending\/suppressions(\/([^/]+))?$/))) {
      const view = (s: FakeSuppression) => ({ id: s.id, email: s.email, scope: s.scope, note: s.note ?? null, reason: s.reason ?? "manual", read_only: s.read_only ?? false, expires_at: s.expires_at ?? null, created_at: s.created_at ?? "2026-11-01T00:00:00Z" });
      if (!m[2] && method === "GET") {
        const e = url.searchParams.get("email"); const st = url.searchParams.get("scope_type");
        const per = Math.min(Number(url.searchParams.get("per_page") ?? 10), 100); const start = Number(url.searchParams.get("cursor") ?? 0);
        const all = this.suppressions.filter((s) => (!e || s.email.toLowerCase() === e.toLowerCase()) && (!st || s.scope.type === st));
        const page = all.slice(start, start + per);
        return this.ok(page.map(view), { result_info: { count: page.length, per_page: per, next_cursor: start + per < all.length ? String(start + per) : null } });
      }
      if (!m[2] && method === "POST") {
        const scope = body.scope ?? { type: "account" };
        if (this.suppressions.some((s) => s.email.toLowerCase() === String(body.email).toLowerCase() && s.scope.type === scope.type && (s.scope.value ?? null) === (scope.value ?? null))) return this.err(409, 2009, "suppression already exists");
        const s: FakeSuppression = { id: this.id("sup"), email: body.email, scope, note: body.note, reason: "manual", read_only: false, expires_at: body.expires_at ?? null, created_at: new Date().toISOString() };
        this.suppressions.push(s); return this.ok(view(s));
      }
      if (m[2] && method === "DELETE") {
        const i = this.suppressions.findIndex((s) => s.id === m![2]);
        if (i < 0) return this.err(404, 2004, "suppression not found");
        if (this.suppressions[i].read_only) return this.err(409, 2010, "suppression is read-only");
        this.suppressions.splice(i, 1); return this.ok({ id: m[2] });
      }
    }
    if ((m = path.match(/^\/zones\/([^/]+)\/email\/routing(\/(enable|disable|dns|rules|rules\/catch_all))?$/))) {
      const z = m[1];
      const cur = this.routing.get(z) ?? { enabled: false, status: "unconfigured" };
      if (!m[2]) { if (!this.routing.has(z)) return this.err(404, 2000, "not configured"); return this.ok({ ...cur, id: z, name: this.zones.find((x) => x.id === z)?.name }); }
      const zoneName = this.zones.find((x) => x.id === z)?.name ?? "";
      // Switching the zone on adds and locks records at the apex: MX and SPF for an apex enable, and Email Routing's DKIM key
      // (seen live on 2026-12-13: cf2024-1._domainkey.<zone>). A subdomain's routing/dns POST switches the zone on too, and
      // then brings the apex SPF and DKIM only.
      const zoneOn = (mx: boolean) => {
        const add = [...(mx ? [{ type: "MX", content: "route1.mx.cloudflare.net", priority: 24 }, { type: "MX", content: "route2.mx.cloudflare.net", priority: 7 }, { type: "MX", content: "route3.mx.cloudflare.net", priority: 61 }] : []), { type: "TXT", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" }];
        // An SPF is added only when the apex has none (Cloudflare merges into an existing one instead).
        const hasSpf = this.records.some((e) => e.type === "TXT" && e.name === zoneName && /^"?v=spf1/.test(e.content));
        for (const r of add) if (!(r.type === "TXT" && hasSpf) && !this.records.some((e) => e.type === r.type && e.name === zoneName && e.content === r.content)) this.records.push({ created_on: new Date().toISOString(), id: this.id("rec"), name: zoneName, ...r, locked: true });
        this.onZoneOn?.();
        const dkim = `cf2024-1._domainkey.${zoneName}`;
        if (!this.records.some((e) => e.name === dkim)) this.records.push({ created_on: new Date().toISOString(), id: this.id("rec"), type: "TXT", name: dkim, content: "v=DKIM1; h=sha256; k=rsa; p=FAKEKEY", locked: true });
      };
      if (m[3] === "enable") { if (!cur.enabled) zoneOn(true); this.routing.set(z, { enabled: true, status: "ready" }); return this.ok({ enabled: true, status: "ready" }); }
      // OpenAPI: disabling "also removes additional MX records"; the TXT records stay (as they did on a live zone, 2026-12-13).
      if (m[3] === "disable") { this.routing.set(z, { enabled: false, status: "unconfigured" }); this.records = this.records.filter((r) => !(r.type === "MX" && r.name === zoneName && /mx\.cloudflare\.net$/.test(r.content))); return this.ok({ enabled: false, status: "unconfigured" }); }
      if (m[3] === "dns") {
        // POST {name}: subdomain routing = Cloudflare adds that name's MX/SPF records (02 §4). DELETE: disables the ZONE's routing
        // (OpenAPI: "Disable your Email Routing zone"); a {name} body is not modelled, so the fake does what the real API documents.
        if (method === "POST") {
          if (!body?.name || body.name === this.zones.find((x) => x.id === z)?.name) return this.err(400, 2002, "must be a subdomain");
          if (!cur.enabled) { zoneOn(false); this.routing.set(z, { enabled: true, status: "misconfigured" }); }
          for (const r of [{ type: "MX", content: "route1.mx.cloudflare.net", priority: 24 }, { type: "MX", content: "route2.mx.cloudflare.net", priority: 7 }, { type: "MX", content: "route3.mx.cloudflare.net", priority: 61 }, { type: "TXT", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" }]) {
            if (!this.records.some((e) => e.type === r.type && e.name === body.name && e.content === r.content)) this.records.push({ created_on: new Date().toISOString(), id: this.id("rec"), name: body.name, ...r, locked: true });
          }
          return this.ok({ enabled: true, status: "ready", name: body.name });
        }
        // PATCH {name}: unlocks the records Email Routing locked for that name (they can then be deleted like any other).
        // Without a name (an empty body): unlocks every record Email Routing locked in the zone. A name that is the apex
        // answers 2033, as live.
        if (method === "PATCH") {
          if (body?.name === zoneName) return this.err(400, 2033, "Subdomain not found");
          for (const x of this.records) if (body?.name ? x.name === body.name : x.name === zoneName || x.name.endsWith(`.${zoneName}`)) x.locked = false;
          return this.ok({ name: body?.name ?? zoneName });
        }
        if (method === "DELETE") { this.routing.set(z, { enabled: false, status: "unconfigured" }); this.records = this.records.filter((r) => !(r.type === "MX" && r.name === this.zones.find((x) => x.id === z)?.name)); return this.ok({ enabled: false, status: "unconfigured" }); }
        return this.ok({ enabled: true, status: "ready" });
      }
      if (m[3] === "rules") return this.ok(this.rules.get(z) ?? []);
      if (m[3] === "rules/catch_all") {
        if (method === "PUT") { this.catchAll.set(z, { enabled: body.enabled === true, actions: body.actions, matchers: body.matchers, name: body.name }); return this.ok({ id: "ca", ...this.catchAll.get(z) }); }
        const ca = this.catchAll.get(z); if (!ca) return this.err(404, 2001, "no catch-all"); return this.ok({ id: "ca", ...ca });
      }
    }
    if (path.match(/^\/accounts\/[^/]+\/email\/sending\/send$/) && this.send) {
      const p = this.send(body);
      if (p) {
        if (p.errors) return this.err(p.status ?? 400, p.errors[0].code, p.errors[0].message);
        return this.ok(p.result, {}, p.status ?? 200);
      }
    }
    return undefined as unknown as Response;
  };
}
