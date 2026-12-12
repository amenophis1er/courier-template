import type { Env } from "./env";
import { HttpError } from "./http";
import { parseAddress } from "./validate";
import { newId, nowIso } from "./ids";
import { audit } from "./access";
import { sendEmail } from "./send/send";
import { systemAuthed, systemSender } from "./notices";

/**
 * Templates, on Resend's shape: `POST /api/emails` takes `template: { id, variables }` instead of html/text, where
 * `id` is the template's id or alias and `variables` fills its `{{{KEY}}}` placeholders. One account-wide list; any app
 * may send a published template from a domain granted to it. The template holds a draft; publishing copies it into a
 * numbered, immutable version, which is what sends use until the next publish (or a roll back to an older version).
 *
 * Values are HTML-escaped in the HTML body and left as they are in the subject and the text body. There is no logic in a
 * template: placeholders only, as Resend documents them.
 */
export const MAX_VARIABLES = 50;
export const MAX_VALUE_CHARS = 2000;
export const MAX_BODY_CHARS = 512 * 1024;
const KEY = /^[A-Za-z0-9_]{1,50}$/;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Resend reserves these names (its pages list both unsubscribe spellings). */
export const RESERVED_KEYS = new Set(["FIRST_NAME", "LAST_NAME", "EMAIL", "UNSUBSCRIBE_URL", "RESEND_UNSUBSCRIBE_URL", "contact", "this"]);
/** `{{{KEY}}}` (Resend's form) or `{{KEY}}`, spaces allowed inside the braces. */
const PLACEHOLDER = /\{\{\{\s*([A-Za-z0-9_]+)\s*\}\}\}|\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export type VarType = "string" | "number";
export interface VariableDecl { key: string; type: VarType; fallback_value?: string | number | null }
export interface TemplateRow {
  id: string; name: string; alias: string | null; subject: string | null; from_addr: string | null; reply_to: string | null; html: string; text: string | null;
  variables_json: string; current_version_id: string | null; draft_changed: number; published_at: string | null; created_at: string; updated_at: string; deleted_at: string | null;
}
export interface VersionRow { id: string; template_id: string; number: number; subject: string | null; from_addr: string | null; reply_to: string | null; html: string; text: string | null; variables_json: string; created_at: string }
type Content = Pick<TemplateRow, "subject" | "from_addr" | "reply_to" | "html" | "text" | "variables_json">;

const bad = (field: string, why: string) => new HttpError(422, "validation_error", `${field} ${why}.`);
const notFound = () => new HttpError(404, "not_found", "No template with this id or alias.");

// ── Rendering ───────────────────────────────────────────────────────────────────────────────────────────────────────

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

/** Every placeholder key a string uses, in order of first use. */
export function placeholders(s: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (s ?? "").matchAll(PLACEHOLDER)) out.add(m[1] ?? m[2]);
  return [...out];
}

function fill(s: string, values: Record<string, string | number>, html: boolean): string {
  return s.replace(PLACEHOLDER, (whole, a: string | undefined, b: string | undefined) => {
    const k = (a ?? b)!;
    if (!Object.hasOwn(values, k)) return whole;
    const v = String(values[k]);
    return html ? escapeHtml(v) : v;
  });
}

/** A plain-text part from HTML, for a template without one (as Resend does): blocks become lines, links keep their URL. */
const TAG = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g;
const NAMED: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", copy: "©", reg: "®", trade: "™", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", euro: "€", pound: "£", middot: "·", bull: "•" };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    const k = e.toLowerCase();
    return Object.hasOwn(NAMED, k) ? NAMED[k] : m;
  });
}
export function htmlToText(html: string): string {
  let s = html
    .replace(/<(head|style|script|title)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/a\s*>/gi, (_m, h1: string | undefined, h2: string | undefined, inner: string) => {
      // Entities are decoded once, at the end, for the whole text.
      const href = (h1 ?? h2 ?? "").trim();
      const label = inner.replace(TAG, "").trim();
      return href && !/^(mailto:|#|javascript:)/i.test(href) && href !== label ? `${label} (${href})` : label;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, "\n- ")
    .replace(/<\/(td|th)\s*>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote|section|article|header|footer)\s*>/gi, "\n\n")
    .replace(TAG, "");
  s = decodeEntities(s).replace(/\u00a0/g, " ");
  return s.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The values a send uses: what the request gives for each declared key, else its fallback. Keys the template does not
 * declare are ignored. A declared key with neither is refused, naming it, as is a value of the wrong type.
 */
export function resolveValues(decls: VariableDecl[], given: unknown, field = "template.variables"): Record<string, string | number> {
  if (given !== undefined && given !== null && (typeof given !== "object" || Array.isArray(given))) throw bad(field, "must be an object of variable name to value");
  const g = (given ?? {}) as Record<string, unknown>;
  // Null-prototype and own keys only: a variable may be named constructor or __proto__.
  const out: Record<string, string | number> = Object.create(null);
  for (const d of decls) {
    const v = Object.hasOwn(g, d.key) ? g[d.key] : undefined;
    if (v === undefined || v === null) {
      if (d.fallback_value === undefined || d.fallback_value === null) throw bad(`${field}.${d.key}`, "is required: the template declares it without a fallback value");
      out[d.key] = d.fallback_value;
      continue;
    }
    out[d.key] = checkValue(v, d.type, `${field}.${d.key}`);
  }
  return out;
}

function checkValue(v: unknown, type: VarType, field: string): string | number {
  if (type === "number") {
    if (typeof v !== "number" || !Number.isFinite(v)) throw bad(field, "must be a number");
    if (Math.abs(v) > Number.MAX_SAFE_INTEGER) throw bad(field, `must be at most ${Number.MAX_SAFE_INTEGER}`);
    return v;
  }
  if (typeof v !== "string") throw bad(field, "must be a string");
  if (v.length > MAX_VALUE_CHARS) throw bad(field, `must be at most ${MAX_VALUE_CHARS} characters`);
  return v;
}

export interface Rendered { subject: string | null; html: string; text: string | null }
/** A template's content with the values filled in. A null text part is generated from the HTML; an empty one stays off. */
export function render(c: Content, values: Record<string, string | number>): Rendered {
  const html = fill(c.html, values, true);
  const text = c.text === null ? htmlToText(html) || null : c.text === "" ? null : fill(c.text, values, false);
  return { subject: c.subject === null ? null : fill(c.subject, values, false), html, text };
}

// ── Validation of a template's fields ───────────────────────────────────────────────────────────────────────────────

export interface TemplateInput { name?: string; alias?: string | null; subject?: string | null; from?: string | null; reply_to?: string | null; html?: string; text?: string | null; variables?: VariableDecl[] }

const FIELDS = new Set(["name", "alias", "subject", "from", "reply_to", "html", "text", "variables"]);

/** Reads create/update fields; `partial` for an update (every field optional, null clears the optional ones). */
export function readInput(b: Record<string, unknown>, partial: boolean): TemplateInput {
  for (const k of Object.keys(b)) if (!FIELDS.has(k)) throw bad(k, "is not a field of a template");
  const out: TemplateInput = {};
  if (b.name !== undefined || !partial) {
    if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 128) throw bad("name", "is required: 1 to 128 characters");
    out.name = b.name.trim();
  }
  if (b.alias !== undefined) {
    if (b.alias === null || b.alias === "") out.alias = null;
    else if (typeof b.alias !== "string" || !ALIAS.test(b.alias) || /^tpl_/i.test(b.alias)) throw bad("alias", "must be 1 to 64 letters, digits, dots, underscores or dashes, starting with a letter or digit, and not start with tpl_");
    else out.alias = b.alias;
  }
  if (b.subject !== undefined) {
    if (b.subject === null || b.subject === "") out.subject = null;
    else if (typeof b.subject !== "string" || new TextEncoder().encode(b.subject).length > 998 || /[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(b.subject)) throw bad("subject", "must be at most 998 bytes, without line breaks or control characters");
    else out.subject = b.subject;
  }
  for (const [k, key] of [["from", "from"], ["reply_to", "reply_to"]] as const) {
    if (b[k] === undefined) continue;
    let v = b[k];
    if (Array.isArray(v)) { if (v.length > 1) throw bad(k, "accepts one address only on Ownsend"); v = v[0] ?? null; }
    if (v === null || v === "") { out[key] = null; continue; }
    if (typeof v !== "string" || !parseAddress(v)) throw bad(k, "is not a valid address");
    out[key] = v;
  }
  if (b.html !== undefined || !partial) {
    if (typeof b.html !== "string" || !b.html.trim()) throw bad("html", "is required");
    if (b.html.length > MAX_BODY_CHARS) throw bad("html", `must be at most ${MAX_BODY_CHARS} characters`);
    out.html = b.html;
  }
  if (b.text !== undefined) {
    if (b.text !== null && typeof b.text !== "string") throw bad("text", "must be a string, \"\" for no text part, or null to generate it from the HTML");
    if (typeof b.text === "string" && b.text.length > MAX_BODY_CHARS) throw bad("text", `must be at most ${MAX_BODY_CHARS} characters`);
    out.text = b.text as string | null;
  }
  if (b.variables !== undefined) out.variables = readDecls(b.variables);
  return out;
}

function readDecls(v: unknown): VariableDecl[] {
  if (v === null) return [];
  if (!Array.isArray(v)) throw bad("variables", "must be a list of {key, type, fallback_value}");
  if (v.length > MAX_VARIABLES) throw bad("variables", `must have at most ${MAX_VARIABLES} entries`);
  const seen = new Set<string>();
  return v.map((raw, i) => {
    const f = `variables[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad(f, "must be an object");
    const o = raw as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!["key", "type", "fallback_value"].includes(k)) throw bad(`${f}.${k}`, "is not a field of a variable");
    if (typeof o.key !== "string" || !KEY.test(o.key)) throw bad(`${f}.key`, "must be 1 to 50 ASCII letters, digits or underscores");
    if (RESERVED_KEYS.has(o.key)) throw bad(`${f}.key`, `is reserved: ${o.key}`);
    if (seen.has(o.key)) throw bad(`${f}.key`, `is declared twice: ${o.key}`);
    seen.add(o.key);
    if (o.type !== "string" && o.type !== "number") throw bad(`${f}.type`, "must be string or number");
    const d: VariableDecl = { key: o.key, type: o.type };
    if (o.fallback_value !== undefined && o.fallback_value !== null) d.fallback_value = checkValue(o.fallback_value, o.type, `${f}.fallback_value`);
    return d;
  });
}

/** Every placeholder must be declared: a typo would otherwise go out as `{{{NAEM}}}`. */
function checkPlaceholders(c: Content) {
  // Escaping protects text and quoted attributes; in an unquoted attribute value a space would start a new attribute.
  if (unquotedPlaceholder(c.html)) throw bad("html", "puts a placeholder in an unquoted attribute value: write attr=\"{{{KEY}}}\" with quotes");
  const declared = new Set(decls(c).map((d) => d.key));
  for (const [field, s] of [["subject", c.subject], ["html", c.html], ["text", c.text]] as const) {
    const missing = placeholders(s).filter((k) => !declared.has(k));
    if (missing.length) throw bad(field, `uses ${missing.map((k) => `{{{${k}}}}`).join(", ")}, not declared in variables`);
  }
}

/** Whether a placeholder sits in an unquoted attribute value of some tag (text and quoted values are fine). */
export function unquotedPlaceholder(html: string): boolean {
  for (const tag of html.match(/<[A-Za-z][^\s/>]*(?:[^>"']|"[^"]*"|'[^']*')*>/g) ?? []) {
    for (const m of tag.matchAll(/\s[^\s"'=<>\/]+\s*=\s*([^\s"'>][^\s>]*)/g)) if (m[1].includes("{{")) return true;
  }
  return false;
}

const decls = (c: { variables_json: string }) => JSON.parse(c.variables_json) as VariableDecl[];

// ── Views ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const varView = (d: VariableDecl) => ({ key: d.key, type: d.type, fallback_value: d.fallback_value ?? null });

/** Resend's template object, plus `version` (the published version's number) and `object`. */
export async function templateView(env: Env, t: TemplateRow) {
  const v = t.current_version_id ? await env.DB.prepare("SELECT number FROM template_versions WHERE id = ?1").bind(t.current_version_id).first<{ number: number }>() : null;
  return {
    object: "template", id: t.id, current_version_id: t.current_version_id, alias: t.alias, name: t.name, created_at: t.created_at, updated_at: t.updated_at,
    status: t.current_version_id ? "published" : "draft", published_at: t.published_at, version: v?.number ?? null,
    from: t.from_addr, subject: t.subject, reply_to: t.reply_to, html: t.html, text: t.text, variables: decls(t).map(varView),
    has_unpublished_versions: !!t.draft_changed && !!t.current_version_id,
  };
}

const summary = (t: TemplateRow) => ({ id: t.id, name: t.name, alias: t.alias, status: t.current_version_id ? "published" : "draft", published_at: t.published_at, created_at: t.created_at, updated_at: t.updated_at, has_unpublished_versions: !!t.draft_changed && !!t.current_version_id });

// ── Storage ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A live template by id or alias. */
export async function findTemplate(env: Env, idOrAlias: string): Promise<TemplateRow | null> {
  return env.DB.prepare("SELECT * FROM templates WHERE (id = ?1 OR alias = ?1) AND deleted_at IS NULL").bind(idOrAlias).first<TemplateRow>();
}
async function mustFind(env: Env, idOrAlias: string) { const t = await findTemplate(env, idOrAlias); if (!t) throw notFound(); return t; }

export async function listTemplates(env: Env, o: { limit?: number; after?: string | null } = {}) {
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 100);
  const rows = (await env.DB.prepare(
    `SELECT * FROM templates WHERE deleted_at IS NULL ${o.after ? "AND id < ?2" : ""} ORDER BY id DESC LIMIT ?1`,
  ).bind(limit + 1, ...(o.after ? [o.after] : [])).all<TemplateRow>()).results;
  return { object: "list", data: rows.slice(0, limit).map(summary), has_more: rows.length > limit };
}

/** What an app may send (its MCP list_templates): published versions only, with their variables; no draft content. */
export async function publishedTemplates(env: Env) {
  const rows = (await env.DB.prepare(
    "SELECT t.id, t.name, t.alias, v.number, v.subject, v.variables_json FROM templates t JOIN template_versions v ON v.id = t.current_version_id WHERE t.deleted_at IS NULL ORDER BY t.name LIMIT 200",
  ).all<{ id: string; name: string; alias: string | null; number: number; subject: string | null; variables_json: string }>()).results;
  return rows.map((r) => ({ id: r.id, alias: r.alias, name: r.name, version: r.number, subject: r.subject, variables: decls(r).map(varView) }));
}

export const getTemplate = async (env: Env, idOrAlias: string) => templateView(env, await mustFind(env, idOrAlias));

async function aliasFree(env: Env, alias: string, except: string | null) {
  const other = await env.DB.prepare("SELECT id FROM templates WHERE alias = ?1 AND deleted_at IS NULL").bind(alias).first<{ id: string }>();
  if (other && other.id !== except) throw new HttpError(409, "conflict", `Another template already uses the alias ${alias}.`);
}

type Actor = { sub: string; ip: string };

export async function createTemplate(env: Env, body: Record<string, unknown>, actor: Actor) {
  const i = readInput(body, false);
  const now = nowIso();
  const row: TemplateRow = {
    id: newId("tpl"), name: i.name!, alias: i.alias ?? null, subject: i.subject ?? null, from_addr: i.from ?? null, reply_to: i.reply_to ?? null, html: i.html!, text: i.text === undefined ? null : i.text,
    variables_json: JSON.stringify(i.variables ?? []), current_version_id: null, draft_changed: 1, published_at: null, created_at: now, updated_at: now, deleted_at: null,
  };
  checkPlaceholders(row);
  if (row.alias) await aliasFree(env, row.alias, null);
  await env.DB.prepare(
    "INSERT INTO templates (id, name, alias, subject, from_addr, reply_to, html, text, variables_json, draft_changed, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?10)",
  ).bind(row.id, row.name, row.alias, row.subject, row.from_addr, row.reply_to, row.html, row.text, row.variables_json, now).run();
  await audit(env, actor.sub, "template.create", row.id, { name: row.name, alias: row.alias }, actor.ip);
  return templateView(env, row);
}

export async function updateTemplate(env: Env, idOrAlias: string, body: Record<string, unknown>, actor: Actor) {
  const t = await mustFind(env, idOrAlias);
  const i = readInput(body, true);
  const next: TemplateRow = {
    ...t, name: i.name ?? t.name, alias: i.alias === undefined ? t.alias : i.alias, subject: i.subject === undefined ? t.subject : i.subject,
    from_addr: i.from === undefined ? t.from_addr : i.from, reply_to: i.reply_to === undefined ? t.reply_to : i.reply_to, html: i.html ?? t.html,
    text: i.text === undefined ? t.text : i.text, variables_json: i.variables === undefined ? t.variables_json : JSON.stringify(i.variables), updated_at: nowIso(),
  };
  checkPlaceholders(next);
  if (next.alias && next.alias !== t.alias) await aliasFree(env, next.alias, t.id);
  const content = (r: Content) => JSON.stringify([r.subject, r.from_addr, r.reply_to, r.html, r.text, r.variables_json]);
  next.draft_changed = t.draft_changed || content(next) !== content(t) ? 1 : 0;
  // Never writes a template deleted meanwhile (that would take its freed alias back); the alias is checked again in SQL.
  const r = await env.DB.prepare(
    `UPDATE templates SET name = ?2, alias = ?3, subject = ?4, from_addr = ?5, reply_to = ?6, html = ?7, text = ?8, variables_json = ?9, draft_changed = ?10, updated_at = ?11
     WHERE id = ?1 AND deleted_at IS NULL AND (?3 IS NULL OR NOT EXISTS (SELECT 1 FROM templates o WHERE o.alias = ?3 AND o.id != ?1))`,
  ).bind(t.id, next.name, next.alias, next.subject, next.from_addr, next.reply_to, next.html, next.text, next.variables_json, next.draft_changed, next.updated_at).run();
  if (!r.meta.changes) {
    if (!(await findTemplate(env, t.id))) throw notFound();
    throw new HttpError(409, "conflict", `Another template already uses the alias ${next.alias}.`);
  }
  await audit(env, actor.sub, "template.update", t.id, { name: next.name, fields: Object.keys(i) }, actor.ip);
  return templateView(env, next);
}

/**
 * Publish the draft as a new version; with `version`, roll back: that version is sent again and becomes the draft.
 * Publishing an unchanged draft is a no-op that answers the template as it is.
 */
export async function publishTemplate(env: Env, idOrAlias: string, actor: Actor, o: { version?: number } = {}) {
  const t = await mustFind(env, idOrAlias);
  const now = nowIso();
  if (o.version !== undefined) {
    const v = await env.DB.prepare("SELECT * FROM template_versions WHERE template_id = ?1 AND number = ?2").bind(t.id, o.version).first<VersionRow>();
    if (!v) throw new HttpError(404, "not_found", `This template has no version ${o.version}.`);
    await env.DB.prepare(
      "UPDATE templates SET current_version_id = ?2, subject = ?3, from_addr = ?4, reply_to = ?5, html = ?6, text = ?7, variables_json = ?8, draft_changed = 0, published_at = ?9, updated_at = ?9 WHERE id = ?1",
    ).bind(t.id, v.id, v.subject, v.from_addr, v.reply_to, v.html, v.text, v.variables_json, now).run();
    await audit(env, actor.sub, "template.rollback", t.id, { name: t.name, version: v.number }, actor.ip);
    return getTemplate(env, t.id);
  }
  if (t.current_version_id && !t.draft_changed) return templateView(env, t);
  const id = newId("tv");
  // The number is taken in the INSERT itself, so two publishes at once cannot take the same one (UNIQUE refuses the second).
  // The version copies the draft as it stands inside this transaction (not as read above), so an edit made meanwhile is
  // either in it or still marked unpublished, never lost.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO template_versions (id, template_id, number, subject, from_addr, reply_to, html, text, variables_json, created_at)
       SELECT ?1, t.id, (SELECT coalesce(MAX(number), 0) + 1 FROM template_versions WHERE template_id = t.id), t.subject, t.from_addr, t.reply_to, t.html, t.text, t.variables_json, ?3
       FROM templates t WHERE t.id = ?2 AND t.deleted_at IS NULL`,
    ).bind(id, t.id, now),
    env.DB.prepare("UPDATE templates SET current_version_id = ?2, draft_changed = 0, published_at = ?3, updated_at = ?3 WHERE id = ?1 AND EXISTS (SELECT 1 FROM template_versions WHERE id = ?2)").bind(t.id, id, now),
  ]);
  const n = await env.DB.prepare("SELECT number FROM template_versions WHERE id = ?1").bind(id).first<number>("number");
  if (n === null) throw notFound(); // deleted meanwhile
  await audit(env, actor.sub, "template.publish", t.id, { name: t.name, version: n }, actor.ip);
  return getTemplate(env, t.id);
}

export async function duplicateTemplate(env: Env, idOrAlias: string, actor: Actor) {
  const t = await mustFind(env, idOrAlias);
  const now = nowIso();
  const id = newId("tpl");
  const name = `${t.name} (copy)`.slice(0, 128);
  await env.DB.prepare(
    "INSERT INTO templates (id, name, alias, subject, from_addr, reply_to, html, text, variables_json, draft_changed, created_at, updated_at) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9)",
  ).bind(id, name, t.subject, t.from_addr, t.reply_to, t.html, t.text, t.variables_json, now).run();
  await audit(env, actor.sub, "template.duplicate", id, { from: t.id, name }, actor.ip);
  return { object: "template", id };
}

/** Deleted templates keep their rows (the Log still names them); the alias is freed. */
export async function deleteTemplate(env: Env, idOrAlias: string, actor: Actor) {
  const t = await mustFind(env, idOrAlias);
  await env.DB.prepare("UPDATE templates SET deleted_at = ?2, alias = NULL, updated_at = ?2 WHERE id = ?1").bind(t.id, nowIso()).run();
  await audit(env, actor.sub, "template.delete", t.id, { name: t.name, alias: t.alias }, actor.ip);
  return { object: "template", id: t.id, deleted: true };
}

export async function listVersions(env: Env, idOrAlias: string) {
  const t = await mustFind(env, idOrAlias);
  const rows = (await env.DB.prepare("SELECT * FROM template_versions WHERE template_id = ?1 ORDER BY number DESC LIMIT 100").bind(t.id).all<VersionRow>()).results;
  return { versions: rows.map((v) => ({ id: v.id, number: v.number, created_at: v.created_at, current: v.id === t.current_version_id, subject: v.subject, from: v.from_addr, reply_to: v.reply_to, html: v.html, text: v.text, variables: decls(v).map(varView) })) };
}

/**
 * The editor's preview: renders unsaved content with sample values. Never refuses for a missing value; it names the
 * placeholders with no value and the ones not declared, so the editor can warn.
 */
export function preview(body: Record<string, unknown>) {
  const i = readInput({ name: "preview", html: body.html, ...(body.subject !== undefined ? { subject: body.subject } : {}), ...(body.text !== undefined ? { text: body.text } : {}), ...(body.variables !== undefined ? { variables: body.variables } : {}) }, false);
  const ds = i.variables ?? [];
  const given = (body.values && typeof body.values === "object" && !Array.isArray(body.values) ? body.values : {}) as Record<string, unknown>;
  const values: Record<string, string | number> = Object.create(null);
  const missing: string[] = [];
  for (const d of ds) {
    const v = Object.hasOwn(given, d.key) ? given[d.key] : undefined;
    if (v !== undefined && v !== null && v !== "") values[d.key] = d.type === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : (v as string | number);
    else if (d.fallback_value !== undefined && d.fallback_value !== null) values[d.key] = d.fallback_value;
    else missing.push(d.key);
  }
  const content: Content = { subject: i.subject ?? null, from_addr: null, reply_to: null, html: i.html!, text: i.text === undefined ? null : i.text, variables_json: "[]" };
  const declared = new Set(ds.map((d) => d.key));
  const undeclared = [...new Set([...placeholders(content.subject), ...placeholders(content.html), ...placeholders(content.text)])].filter((k) => !declared.has(k));
  return { ...render(content, values), missing, undeclared };
}

/** A test send of the saved draft to the owner, through the system app, with the given sample values or the fallbacks. */
export async function testSend(env: Env, idOrAlias: string, values: unknown, host: string | undefined, actor: Actor) {
  const t = await mustFind(env, idOrAlias);
  const s = await env.DB.prepare("SELECT owner_email FROM settings WHERE id = 1").first<{ owner_email: string | null }>();
  if (!s?.owner_email) throw new HttpError(409, "no_owner_email", "Set your email in Settings first: the test goes there.");
  const [authed, sysFrom] = await Promise.all([systemAuthed(env), systemSender(env)]);
  if (!authed || !sysFrom) throw new HttpError(409, "no_sendable_domain", "No verified domain to send the test from yet.");
  const r = render(t, resolveValues(decls(t), values, "values"));
  // From the system app's address: the template's own from may be on a domain only some apps hold.
  const req = new Request(`https://${host ?? "courier.internal"}/api/emails`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: `Ownsend <${sysFrom}>`, to: [s.owner_email], subject: `[Test] ${r.subject ?? t.name}`, html: r.html, ...(r.text ? { text: r.text } : {}), tags: [{ name: "courier", value: "template-test" }] }) });
  const out = await sendEmail(env, authed, req, actor.ip, { ownHost: host });
  await audit(env, actor.sub, "template.test", t.id, { name: t.name, to: s.owner_email, status: out.status }, actor.ip);
  return { ok: out.status < 300, to: s.owner_email, id: (out.body as { id?: string }).id ?? null };
}

// ── Sending ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface TemplateRef { template_id: string; version_id: string }

/**
 * `POST /api/emails` with `template`: the request with the published version rendered into html/text, and the
 * subject, from and reply_to the request leaves out taken from the template. The caller's fields win, as on Resend.
 */
export async function expandTemplate(env: Env, body: Record<string, unknown>): Promise<{ body: Record<string, unknown>; ref: TemplateRef }> {
  const tp = body.template;
  if (!tp || typeof tp !== "object" || Array.isArray(tp)) throw bad("template", "must be {id, variables}");
  const o = tp as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "id" && k !== "variables") throw bad(`template.${k}`, "is not a field of template");
  if (typeof o.id !== "string" || !o.id.trim()) throw bad("template.id", "is required: the template's id or alias");
  for (const k of ["html", "text", "react"]) if (body[k] !== undefined && body[k] !== null) throw bad(k, "cannot be combined with template");
  const t = await findTemplate(env, o.id.trim());
  if (!t) throw bad("template.id", `names no template: ${o.id.slice(0, 80)}`);
  if (!t.current_version_id) throw bad("template.id", `names a template that is not published yet: ${t.name}`);
  const v = await env.DB.prepare("SELECT * FROM template_versions WHERE id = ?1").bind(t.current_version_id).first<VersionRow>();
  if (!v) throw new HttpError(500, "internal_server_error", "The template's published version is missing.");
  const r = render(v, resolveValues(decls(v), o.variables));
  const { template: _t, ...rest } = body;
  const out: Record<string, unknown> = { ...rest, html: r.html };
  if (r.text) out.text = r.text;
  if (rest.subject === undefined || rest.subject === null) { if (r.subject !== null) out.subject = r.subject; }
  if ((rest.from === undefined || rest.from === null) && v.from_addr) out.from = v.from_addr;
  if ((rest.reply_to === undefined || rest.reply_to === null) && v.reply_to) out.reply_to = v.reply_to;
  return { body: out, ref: { template_id: t.id, version_id: v.id } };
}
