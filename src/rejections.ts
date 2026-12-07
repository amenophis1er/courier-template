import type { Env } from "./env";
import { newId, nowIso, plusMs } from "./ids";

export const REJECTIONS_PER_IP_PER_MINUTE = 60;
/** Growth guard (spec §4.15): at 8 GB rejections stop being written. */
export const STOP_REJECTIONS_BYTES = 8 * 1024 ** 3;

/**
 * Pre-admission rejections (spec §3.4) are body-free rows bounded per IP: at most 60 per sliding minute.
 * The bound is enforced by the INSERT itself (one statement, so D1 serialises it: a concurrent flood cannot overshoot),
 * counting rows in D1 (indexed on request_ip, created_at). The spec's "counted in KV" is amended: KV read-then-write
 * counters bound nothing under concurrency and hit the 1 write/s per key limit. Never throws: the request is answered
 * whether or not the row lands. Returns true when the row was written.
 */
export async function recordRejection(env: Env, r: { app_id?: string | null; key_prefix?: string | null; reason: string; detail?: string | null; ip: string }): Promise<boolean> {
  try {
    const now = nowIso();
    const res = await env.DB.prepare(
      `INSERT INTO rejections (id, app_id, key_prefix, reason, detail, request_ip, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE (SELECT count(*) FROM rejections WHERE request_ip IS ?6 AND created_at >= ?8) < ?9
         AND (SELECT coalesce(db_size_bytes_last, 0) FROM settings WHERE id = 1) < ?10`,
    ).bind(newId("rj"), r.app_id ?? null, r.key_prefix ?? null, r.reason, r.detail ? bytes(r.detail, 256) : null, r.ip || null, now, plusMs(now, -60_000), REJECTIONS_PER_IP_PER_MINUTE, STOP_REJECTIONS_BYTES).run();
    return res.meta.changes > 0;
  } catch (e) {
    console.warn("rejection_not_recorded", e instanceof Error ? e.message : String(e));
    return false;
  }
}

/** Truncate to a byte budget without splitting a code point. */
export function bytes(s: string, max: number): string {
  const b = new TextEncoder().encode(s);
  if (b.length <= max) return s;
  return new TextDecoder().decode(b.slice(0, max)).replace(/�$/, "");
}
