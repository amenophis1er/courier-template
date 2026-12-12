import { describe, it, expect, beforeEach } from "vitest";
import { dash, resetDb, seedDomain, OWNER } from "./dash";
import { E, connect, resetFake, onCf, calls, call, appWithKey, msg } from "./send";
import { FakeCloudflare } from "./cf-fake";
import { server } from "../src/server";
import { systemGrantsSync } from "../src/domains";
import { dashboardEmail } from "../src/log";
import { htmlToText, render, placeholders, unquotedPlaceholder } from "../src/templates";

/** templates on Resend's shape (template: {id, variables}), drafts and versions, the editor's preview, the MCP tools. */
const sent = () => calls.filter((c) => /\/email\/sending\/send$/.test(new URL(c.url).pathname)).map((c) => c.body);
const attempt = (id: string) => E.DB.prepare("SELECT * FROM attempts WHERE id = ?1").bind(id).first<any>();
const audit = (action: string) => E.DB.prepare("SELECT * FROM audit WHERE action = ?1").bind(action).all<any>().then((r) => r.results);

const ORDER = {
  name: "Order confirmation", alias: "order-confirmation", subject: "Your order of {{{PRODUCT}}}", from: "Shop <orders@a.example.com>",
  html: "<h1>Thanks, {{{NAME}}}</h1><p>{{{PRODUCT}}} for {{{PRICE}}} USD.</p><p><a href=\"https://shop.example.com/o\">Track it</a></p>",
  variables: [{ key: "NAME", type: "string", fallback_value: "there" }, { key: "PRODUCT", type: "string" }, { key: "PRICE", type: "number" }],
};
async function published(over: Record<string, unknown> = {}) {
  const c = await dash("POST", "/api/templates", { ...ORDER, ...over });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const p = await dash("POST", `/api/templates/${c.body.id}/publish`);
  expect(p.status).toBe(200);
  return p.body;
}

let key: string; let appId: string;
beforeEach(async () => {
  await resetDb();
  resetFake();
  onCf(new FakeCloudflare().handle);
  await connect();
  await seedDomain("dom_a", "a.example.com");
  await E.DB.prepare("UPDATE settings SET owner_sub = ?1, owner_email = ?2 WHERE id = 1").bind(OWNER.sub, OWNER.email).run();
  ({ key, app: { id: appId } } = await appWithKey({ patch: { body_retention: true } }));
});

describe("rendering", () => {
  it("escapes values in HTML only, accepts {{KEY}} and {{{ KEY }}}, and generates a text part with link targets", () => {
    const r = render({ subject: "Hi {{NAME}}", from_addr: null, reply_to: null, html: "<p>{{{ NAME }}} & {{{X}}}</p><a href='https://e.example/x'>go</a>", text: null, variables_json: "[]" }, { NAME: "<b>Ann</b> & \"co\"" });
    expect(r.html).toBe("<p>&lt;b&gt;Ann&lt;/b&gt; &amp; &quot;co&quot; & {{{X}}}</p><a href='https://e.example/x'>go</a>");
    expect(r.subject).toBe("Hi <b>Ann</b> & \"co\"");
    expect(r.text).toBe("<b>Ann</b> & \"co\" & {{{X}}}\n\ngo (https://e.example/x)");
    expect(render({ subject: null, from_addr: null, reply_to: null, html: "<p>x</p>", text: "", variables_json: "[]" }, {}).text).toBeNull();
    expect(placeholders("{{A}} {{{ B }}} {{A}}")).toEqual(["A", "B"]);
    expect(htmlToText("<style>p{}</style><ul><li>one</li><li>two</li></ul><p>a&nbsp;b</p>")).toBe("- one\n- two\n\na b");
  });

  it("fills in one pass (a value holding a placeholder stays text), reads only own keys, and converts tricky HTML to text", () => {
    const c = { subject: null, from_addr: null, reply_to: null, html: "<p>{{{A}}} {{{B}}}</p>", text: "{{{A}}}", variables_json: "[]" };
    expect(render(c, { A: "{{{B}}}", B: "b" })).toMatchObject({ html: "<p>{{{B}}} b</p>", text: "{{{B}}}" });
    expect(render({ ...c, html: "<p>{{{constructor}}}</p>" }, {}).html).toBe("<p>{{{constructor}}}</p>");
    expect(unquotedPlaceholder('<a href=https://e.example/{{X}}>go</a>')).toBe(true);
    expect(unquotedPlaceholder("<td width={{{W}}}>")).toBe(true);
    expect(unquotedPlaceholder('<p>Total == {{X}}</p><a href="https://e.example/?q={{X}}">go</a><img alt=\'{{{X}}}\'>')).toBe(false);
    expect(htmlToText('<p><a href="https://e.example/?a=1&amp;b=2">&lt;b&gt;Hi&lt;/b&gt; &amp;lt;</a></p><p>&constructor;</p>')).toBe("<b>Hi</b> &lt; (https://e.example/?a=1&b=2)\n\n&constructor;");
    expect(htmlToText('<p title="a > b">Hello</p><table><tr><td>Item</td><td>Price</td></tr></table><p>&#65; &copy; &#x1F600; &amp;lt;</p>')).toBe("Hello\n\nItem Price\n\nA © 😀 &lt;");
  });
});

describe("templates in the dashboard", () => {
  it("refuses an undeclared placeholder, a reserved or repeated key, a fallback of the wrong type and a taken alias, naming the field", async () => {
    for (const [body, part] of [
      [{ ...ORDER, html: "<p>{{{NAEM}}}</p>" }, "html uses {{{NAEM}}}, not declared"],
      [{ ...ORDER, subject: "{{{X}}}" }, "subject uses {{{X}}}"],
      [{ ...ORDER, variables: [...ORDER.variables, { key: "EMAIL", type: "string" }] }, "variables[3].key is reserved"],
      [{ ...ORDER, variables: [...ORDER.variables, { key: "NAME", type: "string" }] }, "declared twice"],
      [{ ...ORDER, variables: [{ key: "PRICE", type: "number", fallback_value: "ten" }] }, "variables[0].fallback_value must be a number"],
      [{ ...ORDER, alias: "tpl_x" }, "alias"],
      [{ ...ORDER, html: "" }, "html is required"],
      [{ ...ORDER, nope: 1 }, "nope is not a field"],
      [{ ...ORDER, html: "<a href={{{PRODUCT}}}>x</a> {{{NAME}}} {{{PRICE}}}" }, "unquoted attribute"],
    ] as const) {
      const r = await dash("POST", "/api/templates", body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.body.message).toContain(part);
    }
    await dash("POST", "/api/templates", ORDER);
    expect((await dash("POST", "/api/templates", { ...ORDER, name: "Other" })).status).toBe(409);
  });

  it("drafts, publishes into numbered versions, tells unpublished changes apart, rolls back, duplicates and deletes (freeing the alias)", async () => {
    const t = (await dash("POST", "/api/templates", ORDER)).body;
    expect(t).toMatchObject({ object: "template", status: "draft", version: null, alias: "order-confirmation", has_unpublished_versions: false, variables: [{ key: "NAME", type: "string", fallback_value: "there" }, { key: "PRODUCT", type: "string", fallback_value: null }, { key: "PRICE", type: "number", fallback_value: null }] });
    expect((await dash("POST", `/api/templates/order-confirmation/publish`)).body).toMatchObject({ status: "published", version: 1, has_unpublished_versions: false });
    expect((await dash("POST", `/api/templates/${t.id}/publish`)).body.version).toBe(1); // nothing changed: no new version
    expect((await dash("PATCH", `/api/templates/${t.id}`, { name: "Renamed" })).body.has_unpublished_versions).toBe(false); // the name is not content
    expect((await dash("PATCH", `/api/templates/${t.id}`, { subject: "Order {{{PRODUCT}}} confirmed" })).body.has_unpublished_versions).toBe(true);
    expect((await dash("POST", `/api/templates/${t.id}/publish`)).body).toMatchObject({ version: 2, subject: "Order {{{PRODUCT}}} confirmed" });
    const vs = (await dash("GET", `/api/templates/${t.id}/versions`)).body.versions;
    expect(vs.map((v: any) => [v.number, v.current])).toEqual([[2, true], [1, false]]);
    const back = (await dash("POST", `/api/templates/${t.id}/publish`, { version: 1 })).body;
    expect(back).toMatchObject({ version: 1, subject: "Your order of {{{PRODUCT}}}", has_unpublished_versions: false });
    expect((await dash("POST", `/api/templates/${t.id}/publish`, { version: 9 })).status).toBe(404);
    const dup = (await dash("POST", `/api/templates/${t.id}/duplicate`)).body;
    expect((await dash("GET", `/api/templates/${dup.id}`)).body).toMatchObject({ name: "Renamed (copy)", alias: null, status: "draft" });
    expect((await dash("GET", "/api/templates")).body).toMatchObject({ object: "list", has_more: false, data: [{ id: dup.id }, { id: t.id, status: "published" }] });
    expect((await dash("DELETE", `/api/templates/${t.id}`)).body).toEqual({ object: "template", id: t.id, deleted: true });
    expect((await dash("GET", `/api/templates/order-confirmation`)).status).toBe(404);
    expect((await dash("POST", "/api/templates", ORDER)).status).toBe(201); // the alias is free again
    expect((await audit("template.publish")).length).toBe(2); expect(await audit("template.rollback")).toHaveLength(1);
  });

  it("previews unsaved content with sample values, naming missing and undeclared placeholders, without refusing", async () => {
    const r = await dash("POST", "/api/templates/preview", { html: "<p>{{{NAME}}} {{{PRICE}}} {{{OOPS}}}</p>", subject: "Hi {{{NAME}}}", variables: ORDER.variables, values: { PRICE: "12" } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ subject: "Hi there", html: "<p>there 12 {{{OOPS}}}</p>", missing: ["PRODUCT"], undeclared: ["OOPS"] });
  });

  it("a test send renders the saved draft with sample values and goes to the owner from the system app", async () => {
    await systemGrantsSync(E);
    const t = (await dash("POST", "/api/templates", ORDER)).body;
    expect((await dash("POST", `/api/templates/${t.id}/test`, { values: { PRODUCT: "Lamp" } })).body.message).toContain("values.PRICE is required");
    const r = await dash("POST", `/api/templates/${t.id}/test`, { values: { PRODUCT: "Lamp", PRICE: 30 } });
    expect(r.body).toMatchObject({ ok: true, to: OWNER.email });
    expect(sent()[0]).toMatchObject({ subject: "[Test] Your order of Lamp", to: [{ address: OWNER.email }] });
    expect(sent()[0].from.address).toBe("courier@a.example.com");
  });
});

describe("sending with a template", () => {
  it("renders the published version: values escaped, subject and from from the template, text generated, the version recorded", async () => {
    const t = await published();
    const r = await call(key, { to: ["ann@example.org"], template: { id: t.id, variables: { NAME: "<Ann>", PRODUCT: "Lamp", PRICE: 30 } } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const m = sent()[0];
    expect(m).toMatchObject({ subject: "Your order of Lamp", from: { address: "orders@a.example.com", name: "Shop" } });
    expect(m.html).toContain("<h1>Thanks, &lt;Ann&gt;</h1><p>Lamp for 30 USD.</p>");
    expect(m.text).toContain("Thanks, <Ann>"); expect(m.text).toContain("Track it (https://shop.example.com/o)");
    expect(await attempt(r.body.id)).toMatchObject({ template_id: t.id, template_version_id: t.current_version_id, subject: "Your order of Lamp" });
    const d = await dashboardEmail(E, r.body.id);
    expect(d.email.template).toEqual({ id: t.id, name: "Order confirmation", version: 1, deleted: false });
    // Body retention keeps the rendered email, as for any other.
    expect((d as any).body?.html ?? "").toContain("Thanks, &lt;Ann&gt;");
  });

  it("the request's subject, from and reply_to win; the alias works; a fallback fills a missing value", async () => {
    await published({ reply_to: "help@a.example.com" });
    const r = await call(key, { from: "Other <other@a.example.com>", subject: "Plain subject", reply_to: "me@a.example.com", to: ["ann@example.org"], template: { id: "order-confirmation", variables: { PRODUCT: "Lamp", PRICE: 1 } } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(sent()[0]).toMatchObject({ subject: "Plain subject", from: { address: "other@a.example.com" } });
    expect(sent()[0].html).toContain("Thanks, there");
    expect(JSON.stringify(sent()[0])).toContain("me@a.example.com");
  });

  it("refuses with 422 naming the field: a missing value, a wrong type, html beside a template, an unknown or unpublished template", async () => {
    await published();
    const draft = (await dash("POST", "/api/templates", { ...ORDER, alias: "draft-one", name: "Draft" })).body;
    for (const [template, extra, part] of [
      [{ id: "order-confirmation", variables: { PRICE: 1 } }, {}, "template.variables.PRODUCT is required"],
      [{ id: "order-confirmation", variables: { PRODUCT: "x", PRICE: "1" } }, {}, "template.variables.PRICE must be a number"],
      [{ id: "order-confirmation", variables: { PRODUCT: "x".repeat(2001), PRICE: 1 } }, {}, "at most 2000 characters"],
      [{ id: "order-confirmation", variables: { PRODUCT: "x", PRICE: 2 ** 60 } }, {}, "template.variables.PRICE must be at most 9007199254740991"],
      [{ id: "order-confirmation", variables: { PRODUCT: "x", PRICE: 1 } }, { html: "<p>x</p>" }, "html cannot be combined with template"],
      [{ id: "nope" }, {}, "template.id names no template"],
      [{ id: draft.id }, {}, "not published yet"],
      [{ id: "order-confirmation", extra: 1 }, {}, "template.extra is not a field"],
      ["order-confirmation", {}, "template must be {id, variables}"],
    ] as const) {
      const r = await call(key, { to: ["ann@example.org"], template, ...extra });
      expect(r.status, JSON.stringify(template)).toBe(422);
      expect(r.body).toMatchObject({ name: "validation_error" });
      expect(r.body.message).toContain(part);
    }
    // A template without a default subject needs one in the request.
    await dash("POST", "/api/templates", { name: "No subject", alias: "nosub", html: "<p>x</p>" }); await dash("POST", "/api/templates/nosub/publish");
    expect((await call(key, { to: ["ann@example.org"], from: "a@a.example.com", template: { id: "nosub" } })).body.message).toContain("subject is required");
    expect(sent()).toHaveLength(0);
  });

  it("variables named like built-in object keys work: their values, their fallbacks", async () => {
    await published({ alias: "proto", name: "Proto", subject: "S", html: "<p>{{{constructor}}} {{{__proto__}}} {{{toString}}}</p>", variables: [{ key: "constructor", type: "string", fallback_value: "c" }, { key: "__proto__", type: "string" }, { key: "toString", type: "string", fallback_value: "t" }] });
    const r = await call(key, JSON.stringify({ from: "a@a.example.com", to: ["ann@example.org"], template: { id: "proto", variables: JSON.parse('{"__proto__": "p"}') } }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(sent()[0].html).toBe("<p>c p t</p>");
  });

  it("a retry with the same Idempotency-Key replays even after the template was deleted or needs a new variable", async () => {
    const t = await published();
    const body = { to: ["ann@example.org"], template: { id: t.id, variables: { PRODUCT: "Lamp", PRICE: 3 } } };
    const first = await call(key, body, { "Idempotency-Key": "del-1" });
    await dash("PATCH", `/api/templates/${t.id}`, { html: "<p>{{{PRODUCT}}} {{{PRICE}}} {{{NAME}}} {{{CODE}}}</p>", variables: [...ORDER.variables, { key: "CODE", type: "string" }] });
    await dash("POST", `/api/templates/${t.id}/publish`);
    expect((await call(key, body, { "Idempotency-Key": "del-1" })).body.id).toBe(first.body.id);
    await dash("DELETE", `/api/templates/${t.id}`);
    const again = await call(key, body, { "Idempotency-Key": "del-1" });
    expect(again.status).toBe(200); expect(again.body.id).toBe(first.body.id);
  });

  it("pins the version: earlier emails keep theirs after a republish, and an Idempotency-Key retry still replays", async () => {
    const t = await published();
    const body = { to: ["ann@example.org"], template: { id: t.id, variables: { PRODUCT: "Lamp", PRICE: 3 } } };
    const first = await call(key, body, { "Idempotency-Key": "order-1" });
    await dash("PATCH", `/api/templates/${t.id}`, { html: "<p>New {{{PRODUCT}}} {{{PRICE}}} {{{NAME}}}</p>" });
    await dash("POST", `/api/templates/${t.id}/publish`);
    const retry = await call(key, body, { "Idempotency-Key": "order-1" });
    expect(retry.status).toBe(200); expect(retry.body.id).toBe(first.body.id); expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    const second = await call(key, { ...body, to: ["bob@example.org"] });
    expect((await dashboardEmail(E, first.body.id)).email.template?.version).toBe(1);
    expect((await dashboardEmail(E, second.body.id)).email.template?.version).toBe(2);
    expect(sent()[1].html).toBe("<p>New Lamp 3 there</p>");
    await dash("DELETE", `/api/templates/${t.id}`);
    expect((await dashboardEmail(E, second.body.id)).email.template).toMatchObject({ name: "Order confirmation", deleted: true });
    expect((await call(key, { ...body, to: ["cy@example.org"] })).status).toBe(422);
  });

  it("works in a batch, each email with its own template and values", async () => {
    await published();
    const r = await call(key, [
      { to: ["a@example.org"], template: { id: "order-confirmation", variables: { PRODUCT: "A", PRICE: 1 } } },
      msg({ to: ["b@example.org"] }),
    ], {}, "POST", "/api/emails/batch");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = (await E.DB.prepare("SELECT subject, template_id FROM attempts ORDER BY subject").all<any>()).results;
    expect(rows).toEqual([{ subject: "Order 1", template_id: null }, { subject: "Your order of A", template_id: expect.stringMatching(/^tpl_/) }]);
  });
});

describe("MCP", () => {
  async function rpc(path: string, token: string, name: string, args: Record<string, unknown>) {
    const res = await server.request(`https://courier.example.com${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.9" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }, E);
    const r = JSON.parse(await res.text());
    return r.result as { isError: boolean; structuredContent: any };
  }

  it("the owner writes, publishes and rolls back templates (operate scope); the app lists published ones and sends one", async () => {
    const op = (await dash("POST", "/api/settings/owner-tokens", { name: "op", scope: "operate" })).body.secret;
    const rd = (await dash("POST", "/api/settings/owner-tokens", { name: "rd", scope: "read" })).body.secret;
    const c = await rpc("/mcp/owner", op, "create_template", ORDER);
    expect(c.isError, JSON.stringify(c.structuredContent)).toBe(false);
    const id = c.structuredContent.id;
    expect((await rpc("/mcp/owner", rd, "create_template", ORDER)).structuredContent.error.name).toBe("scope_insufficient");
    expect((await rpc("/mcp/owner", op, "publish_template", { id })).structuredContent.version).toBe(1);
    expect((await rpc("/mcp/owner", op, "update_template", { id, subject: "v2 {{{PRODUCT}}}" })).structuredContent.has_unpublished_versions).toBe(true);
    await rpc("/mcp/owner", op, "publish_template", { id });
    expect((await rpc("/mcp/owner", op, "publish_template", { id, version: 1 })).structuredContent.version).toBe(1);
    const g = (await rpc("/mcp/owner", rd, "get_template", { id: "order-confirmation", versions: true })).structuredContent;
    expect(g.versions.map((v: any) => v.number)).toEqual([2, 1]);
    expect((await rpc("/mcp/owner", rd, "list_templates", {})).structuredContent.data).toHaveLength(1);
    expect((await rpc("/mcp/owner", op, "update_template", { id, html: "{{{NOPE}}}" })).structuredContent.error.name).toBe("validation_error");

    const list = (await rpc("/mcp", key, "list_templates", {})).structuredContent.templates;
    expect(list).toEqual([{ id, alias: "order-confirmation", name: "Order confirmation", version: 1, subject: "Your order of {{{PRODUCT}}}", variables: expect.any(Array) }]);
    const s = await rpc("/mcp", key, "send_email", { to: ["ann@example.org"], template: { id: "order-confirmation", variables: { PRODUCT: "Lamp", PRICE: 2 } } });
    expect(s.isError, JSON.stringify(s.structuredContent)).toBe(false);
    expect(sent()[0].subject).toBe("Your order of Lamp");
  });
});
