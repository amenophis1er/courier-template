import type { Env } from "./env";
import { nowIso } from "./ids";

/**
 * Update check: once a day Courier asks courier.amenophis.dev which release is the latest, and the dashboard says
 * when a newer one exists. The request is a plain GET of a public file: nothing about this Courier is sent (no
 * identifier, no counts; the only header is the runtime's own). The answer is cached in KV; a failed or slow fetch keeps
 * the last good answer and shows nothing new. Settings › About turns the check off; the switch is in KV, so every location
 * sees it within about a minute, after which Courier makes no request outside Cloudflare for it.
 */

export const VERSION_URL = "https://courier.amenophis.dev/version.json";
export const CHANGELOG_URL = "https://courier.amenophis.dev/changelog/";
const LATEST_KEY = "update:latest:v1";
const OFF_KEY = "update:check:v1";
const TIMEOUT_MS = 5_000;

export interface Latest { version: string; released_at: string | null; changelog_url: string; checked_at: string }
export interface UpdateView { check: boolean; latest: Latest | null; available: boolean }

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,32}))?$/;

/**
 * Semver order on X.Y.Z with an optional pre-release: -1, 0 or 1; null when either is not a version. A pre-release sorts
 * before its release (0.1.18-dev < 0.1.18) and after the release before it (0.1.18-dev > 0.1.17), which is what a
 * development build between two releases is.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = VERSION.exec(a); const y = VERSION.exec(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) { const d = Number(x[i]) - Number(y[i]); if (d) return d < 0 ? -1 : 1; }
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1;
  if (y[4] === undefined) return -1;
  // Pre-release identifiers, dot by dot: numbers numerically and below words (rc.2 < rc.10 < rc.beta).
  const p = x[4].split("."); const q = y[4].split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    if (p[i] === q[i]) continue;
    const pn = /^\d+$/.test(p[i]); const qn = /^\d+$/.test(q[i]);
    if (pn && qn) return Number(p[i]) < Number(q[i]) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p[i] < q[i] ? -1 : 1;
  }
  return 0;
}

/** The body as text, refused past `max` bytes without reading the rest. */
async function boundedText(r: Response, max: number): Promise<string> {
  if (!r.body) return "";
  const reader = r.body.getReader(); const parts: Uint8Array[] = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); throw new Error("too large"); }
    parts.push(value);
  }
  const all = new Uint8Array(n); let o = 0;
  for (const part of parts) { all.set(part, o); o += part.byteLength; }
  return new TextDecoder().decode(all);
}

export async function checkEnabled(env: Env): Promise<boolean> {
  return (await env.KV.get(OFF_KEY)) !== "off";
}

export async function setCheckEnabled(env: Env, on: boolean): Promise<void> {
  if (on) await env.KV.delete(OFF_KEY); else await env.KV.put(OFF_KEY, "off");
}

async function cached(env: Env): Promise<Latest | null> {
  try { return (await env.KV.get<Latest>(LATEST_KEY, "json")) ?? null; } catch { return null; }
}

/**
 * Fetches the latest release and caches it. Returns the cached answer (or null) when the check is off, and on any failure:
 * the caller never sees an error, only "nothing new". A release must be a plain X.Y.Z; the changelog link always points
 * at courier.amenophis.dev, whatever the file says.
 */
export async function checkForUpdate(env: Env, fetcher: typeof fetch = fetch): Promise<{ latest: Latest | null; ok: boolean }> {
  if (!(await checkEnabled(env))) return { latest: await cached(env), ok: false };
  try {
    const r = await fetcher(VERSION_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
    // Redirects are not followed: a 3xx is not ok, so it fails like any other answer. ("error" needs a compatibility flag
    // on Workers, without which every check failed.)
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await boundedText(r, 4096);
    const j = JSON.parse(text) as { version?: unknown; released_at?: unknown };
    if (typeof j.version !== "string" || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(j.version)) throw new Error("no release version");
    const released = typeof j.released_at === "string" && !Number.isNaN(Date.parse(j.released_at)) ? new Date(j.released_at).toISOString() : null;
    const latest: Latest = { version: j.version, released_at: released, changelog_url: `${CHANGELOG_URL}#v${j.version.replaceAll(".", "-")}`, checked_at: nowIso() };
    await env.KV.put(LATEST_KEY, JSON.stringify(latest));
    return { latest, ok: true };
  } catch (e) {
    console.log("update check: no answer", e instanceof Error ? e.message : String(e));
    return { latest: await cached(env), ok: false };
  }
}

export async function updateView(env: Env): Promise<UpdateView> {
  const [check, latest] = await Promise.all([checkEnabled(env), cached(env)]);
  const cmp = latest ? compareVersions(env.COURIER_VERSION ?? "", latest.version) : null;
  return { check, latest: check ? latest : null, available: check && cmp === -1 };
}
