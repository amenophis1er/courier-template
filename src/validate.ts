import { HttpError } from "./http";

/** Field validation helpers; every failure is 422 `validation_error` naming the field (spec §5). */
export const invalid = (field: string, why: string) => new HttpError(422, "validation_error", `${field} ${why}.`);

export type Body = Record<string, unknown>;

export async function readJson(req: Request): Promise<Body> {
  let v: unknown;
  try { v = await req.json(); } catch { throw new HttpError(400, "invalid_parameter", "The request body is not valid JSON."); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "invalid_parameter", "The request body must be a JSON object.");
  return v as Body;
}

export function str(b: Body, field: string, o: { required?: boolean; max?: number; min?: number } = {}): string | undefined {
  const v = b[field];
  if (v === undefined || v === null) { if (o.required) throw invalid(field, "is required"); return undefined; }
  if (typeof v !== "string") throw invalid(field, "must be a string");
  const s = v.trim();
  if (o.required && !s) throw invalid(field, "is required");
  if (o.min !== undefined && s.length < o.min) throw invalid(field, `must be at least ${o.min} characters`);
  if (o.max !== undefined && s.length > o.max) throw invalid(field, `must be at most ${o.max} characters`);
  return s;
}

/** Present → value or null (explicit null clears). Absent → undefined. */
export function intOrNull(b: Body, field: string, o: { min?: number; max?: number } = {}): number | null | undefined {
  if (!(field in b)) return undefined;
  const v = b[field];
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v)) throw invalid(field, "must be an integer or null");
  if (o.min !== undefined && v < o.min) throw invalid(field, `must be at least ${o.min}`);
  if (o.max !== undefined && v > o.max) throw invalid(field, `must be at most ${o.max}`);
  return v;
}

export function bool(b: Body, field: string): boolean | undefined {
  if (!(field in b)) return undefined;
  if (typeof b[field] !== "boolean") throw invalid(field, "must be true or false");
  return b[field] as boolean;
}

export function strList(b: Body, field: string, o: { max?: number; itemMax?: number } = {}): string[] | undefined {
  if (!(field in b)) return undefined;
  const v = b[field];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw invalid(field, "must be a list of strings");
  if (o.max !== undefined && v.length > o.max) throw invalid(field, `must have at most ${o.max} entries`);
  return (v as string[]).map((x) => x.trim()).filter(Boolean).map((x) => { if (o.itemMax && x.length > o.itemMax) throw invalid(field, `has an entry longer than ${o.itemMax} characters`); return x; });
}

const ADDR = /^[^\s@<>",]+@([^\s@<>",]+\.[^\s@<>",]+)$/;

/** `"Name <local@domain>"` or `"local@domain"` → parts; domain lowercased. */
export function parseAddress(s: string): { name: string | null; address: string; domain: string } | null {
  const t = s.trim();
  // No control characters anywhere (header injection, spec §4.6); no quote/comma/semicolon in a display name.
  if (/[\u0000-\u001f\u007f]/.test(t)) return null;
  const m = /^(?:"?([^"<>]*?)"?\s*)?<([^<>\s]+)>$/.exec(t);
  const address = m ? m[2] : t;
  const d = ADDR.exec(address);
  if (!d) return null;
  const local = address.slice(0, address.lastIndexOf("@"));
  const domain = d[1].toLowerCase();
  const name = m && m[1]?.trim() ? m[1].trim() : null;
  // A display name with '@' would confuse every "domain of the address" reading, SQL included.
  if (name && /[",;:\\@]/.test(name)) return null;
  return { name, address: `${local}@${domain}`, domain };
}

/** Recipient restriction entries: a full address or `@domain`. */
export function parseAllowEntry(s: string): string | null {
  const t = s.trim().toLowerCase().replace(/\.$/, "");
  if (/^@[^\s@.][^\s@]*\.[^\s@.]+$/.test(t)) return t;
  return parseAddress(t)?.address ?? null;
}
