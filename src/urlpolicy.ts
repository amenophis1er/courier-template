import { HttpError } from "./http";

/**
 * SSRF policy (spec §8) for webhook URLs and attachment `path` fetches: https only, a DNS name (no IP literal), not
 * localhost or a reserved suffix, not Ownsend's own hostname, no credentials. Name-based: Workers cannot see the resolved IP.
 */
export function checkOutboundUrl(raw: string, field: string, ownHost?: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw bad(field, "must be an absolute URL"); }
  if (u.protocol !== "https:") throw bad(field, "must use https");
  if (u.username || u.password) throw bad(field, "must not carry credentials");
  // A trailing dot is the absolute spelling of the same name: strip it before every comparison.
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.includes("..") || host === "localhost" || host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) throw bad(field, "must be a DNS name, not an IP address or localhost");
  if (/\.(internal|local|localhost|arpa)$/.test(host)) throw bad(field, "points at a reserved name");
  // Cloudflare refuses Worker-to-Worker requests on workers.dev (error 1042): a webhook there would fail on every attempt.
  if (/\.workers\.dev$/.test(host)) throw bad(field, "is a workers.dev address, which a Worker cannot call (Cloudflare error 1042). Give that Worker a custom domain and use it.");
  const own = ownHost?.toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
  if (own && host === own) throw bad(field, "must not point at Ownsend itself");
  return u;
}

const bad = (field: string, why: string) => new HttpError(422, "validation_error", `${field} ${why}.`);
