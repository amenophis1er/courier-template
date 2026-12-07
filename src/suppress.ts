import type { Env } from "./env";
import { nowIso } from "./ids";

/** Suppression pre-check against the cache (spec §3.8, rule 5): account scope plus the sending domain's scope. */
export async function suppressedAmong(env: Env, norms: string[], domain: string): Promise<Set<string>> {
  const out = new Set<string>();
  const now = nowIso();
  for (let i = 0; i < norms.length; i += 40) {
    const chunk = norms.slice(i, i + 40);
    const marks = chunk.map((_, j) => `?${j + 3}`).join(", ");
    const r = await env.DB.prepare(`SELECT address_norm FROM suppressions WHERE scope IN ('account', ?1) AND (expires_at IS NULL OR expires_at > ?2) AND misses < 2 AND address_norm IN (${marks})`)
      .bind(domain, now, ...chunk).all<{ address_norm: string }>();
    for (const row of r.results) out.add(row.address_norm);
  }
  return out;
}
