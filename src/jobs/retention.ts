import type { Env } from "../env";
import { nowIso, plusMs } from "../ids";
import type { Lease } from "./scheduled";

/**
 * Retention (spec rule 13, §6.5), daily at 03:17 under the `retention` lease. Every table has a sweep with an indexed
 * predicate, run as `DELETE … WHERE rowid IN (SELECT rowid … LIMIT 500)` until a round deletes less than a full batch,
 * the table's 20 s are up, or the lease says stop. R2 objects go before the rows that point at them (bodies, inbound
 * raw/parsed/attachments, oversized webhook payloads); a storage error leaves the row for the next run. Children of
 * an attempt (recipients, events, deliveries) go before the attempt, by id ranges. A failed table is recorded and the
 * next one runs; the cursor (per-table counts and errors) is saved on the job row.
 */
export const DAY_MS = 86_400_000;
export const SWEEP_BATCH = 500;
export const SWEEP_TABLE_MS = 20_000;
export const OBJECT_BATCH = 100;
export const FIXED_DAYS = { rejections: 7, bursts: 1, budgets: 35, dead_letters: 30, alerts_resolved: 90, audit: 365, sandbox: 7 } as const;

export interface TableReport { deleted: number; objects: number; done: boolean; error?: string }
export interface RetentionReport { tables: Record<string, TableReport>; started_at: string; finished_at: string; ok: boolean }

interface Clock { stopAt: number }

export async function retention(env: Env, lease?: Lease): Promise<RetentionReport> {
  const started = nowIso();
  const settings = (await env.DB.prepare("SELECT retention_metadata_days FROM settings WHERE id = 1").first<{ retention_metadata_days: number }>()) ?? { retention_metadata_days: 90 };
  const metaCut = plusMs(started, -Math.max(1, settings.retention_metadata_days) * DAY_MS);
  const cut = (days: number) => plusMs(started, -days * DAY_MS);
  const report: RetentionReport = { tables: {}, started_at: started, finished_at: started, ok: true };
  const clock = (): Clock => ({ stopAt: Math.min(Date.now() + SWEEP_TABLE_MS, lease?.stopAt ?? Infinity) });
  const run = async (name: string, fn: (c: Clock) => Promise<TableReport>) => {
    if (lease && Date.now() > lease.stopAt) { report.tables[name] = { deleted: 0, objects: 0, done: false, error: "lease exhausted" }; report.ok = false; return; }
    try { report.tables[name] = await fn(clock()); if (!report.tables[name].done) report.ok = false; }
    catch (e) { report.tables[name] = { deleted: 0, objects: 0, done: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 512) }; report.ok = false; }
  };

  // Objects first, so a row never outlives a reference to a deleted object for long, nor an object its row.
  await run("bodies", (c) => sweepBodies(env, started, c));
  await run("inbound", (c) => sweepInbound(env, started, c));
  await run("inbound_seen", (c) => sweep(env, "inbound_seen", "expires_at <= ?1", [started], c));
  await run("idem", (c) => sweep(env, "idem", "expires_at <= ?1", [started], c));
  await run("rejections", (c) => sweep(env, "rejections", "created_at < ?1", [cut(FIXED_DAYS.rejections)], c));
  await run("bursts", (c) => sweep(env, "bursts", "minute < ?1", [cut(FIXED_DAYS.bursts).slice(0, 16)], c));
  await run("budgets", (c) => sweep(env, "budgets", "day < ?1", [cut(FIXED_DAYS.budgets).slice(0, 10)], c));
  await run("dead_letters", (c) => sweep(env, "dead_letters", "received_at < ?1", [cut(FIXED_DAYS.dead_letters)], c));
  await run("alerts", (c) => sweep(env, "alerts", "state = 'resolved' AND resolved_at < ?1", [cut(FIXED_DAYS.alerts_resolved)], c));
  await run("audit", (c) => sweep(env, "audit", "created_at < ?1", [cut(FIXED_DAYS.audit)], c));
  // Sandbox emails go after a week, or with the rest when metadata is kept for less.
  await run("attempts", (c) => sweepAttempts(env, metaCut, c, cut(FIXED_DAYS.sandbox) > metaCut ? cut(FIXED_DAYS.sandbox) : metaCut));
  await run("scheduled_attachments", (c) => sweepJobAttachments(env, c));
  // Rows the attempt sweep does not reach: orphan events (no attempt), inbound webhook deliveries (subject is an inbound id).
  await run("events_orphans", (c) => sweep(env, "events", "attempt_id IS NULL AND received_at < ?1", [metaCut], c));
  await run("deliveries", (c) => sweepDeliveries(env, "created_at < ?1", [metaCut], c));
  report.finished_at = nowIso();
  return report;
}

/** The generic sweep: ≤ 500 rows per statement, repeated while a round was full and time remains. */
export async function sweep(env: Env, table: string, predicate: string, binds: unknown[], c: Clock): Promise<TableReport> {
  let deleted = 0;
  for (;;) {
    const r = await env.DB.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${predicate} LIMIT ${SWEEP_BATCH})`).bind(...binds).run();
    deleted += r.meta.changes;
    if (r.meta.changes < SWEEP_BATCH) return { deleted, objects: 0, done: true };
    if (Date.now() > c.stopAt) return { deleted, objects: 0, done: false };
  }
}

async function deleteObjects(env: Env, keys: string[]): Promise<number> {
  if (!keys.length) return 0;
  for (let i = 0; i < keys.length; i += 1000) await env.R2.delete(keys.slice(i, i + 1000));
  return keys.length;
}

/** Bodies: the object goes, the row keeps `body_r2_key` with its past `body_expires_at` (the log shows "expired"). */
async function sweepBodies(env: Env, now: string, c: Clock): Promise<TableReport> {
  let objects = 0;
  for (;;) {
    const rows = await env.DB.prepare("SELECT id, body_r2_key FROM attempts WHERE body_expires_at IS NOT NULL AND body_expires_at <= ?1 AND body_r2_key IS NOT NULL ORDER BY body_expires_at LIMIT ?2").bind(now, OBJECT_BATCH).all<{ id: string; body_r2_key: string }>();
    if (!rows.results.length) return { deleted: 0, objects, done: true };
    objects += await deleteObjects(env, rows.results.map((r) => r.body_r2_key));
    // The key column becomes NULL only after the object is gone; body_expires_at stays as the record of the expiry.
    for (let i = 0; i < rows.results.length; i += 90) {
      const chunk = rows.results.slice(i, i + 90);
      await env.DB.prepare(`UPDATE attempts SET body_r2_key = NULL WHERE id IN (${chunk.map((_, j) => `?${j + 1}`).join(", ")})`).bind(...chunk.map((r) => r.id)).run();
    }
    if (rows.results.length < OBJECT_BATCH) return { deleted: 0, objects, done: true };
    if (Date.now() > c.stopAt) return { deleted: 0, objects, done: false };
  }
}

/** Inbound: every object under `inbound/<id>` (raw, parsed, attachments), then the row. Ids are fixed-length, so the prefix is exact. */
async function sweepInbound(env: Env, now: string, c: Clock): Promise<TableReport> {
  let deleted = 0; let objects = 0;
  for (;;) {
    const rows = await env.DB.prepare("SELECT id, raw_r2_key, parsed_r2_key FROM inbound WHERE expires_at IS NOT NULL AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2").bind(now, OBJECT_BATCH).all<{ id: string; raw_r2_key: string | null; parsed_r2_key: string | null }>();
    if (!rows.results.length) return { deleted, objects, done: true };
    const keys: string[] = [];
    for (const r of rows.results) {
      // Always by prefix: a run that crashed after putting objects but before writing the keys left objects behind.
      const listed = await env.R2.list({ prefix: `inbound/${r.id}`, limit: 1000 });
      keys.push(...listed.objects.map((o) => o.key));
      if (listed.truncated) keys.push(...(await env.R2.list({ prefix: `inbound/${r.id}`, limit: 1000, cursor: listed.cursor })).objects.map((o) => o.key));
      if (r.raw_r2_key) keys.push(r.raw_r2_key); if (r.parsed_r2_key) keys.push(r.parsed_r2_key);
    }
    objects += await deleteObjects(env, [...new Set(keys)]);
    for (let i = 0; i < rows.results.length; i += 90) {
      const chunk = rows.results.slice(i, i + 90);
      const marks = chunk.map((_, j) => `?${j + 1}`).join(", ");
      const ids = chunk.map((x) => x.id);
      // Its webhook deliveries carry the message's text and HTML (inline, or in R2 when large): they go with it, as an
      // email's deliveries go with the email, so the content does not outlive the inbound retention in the outbox.
      const payloads = await env.DB.prepare(`SELECT payload_r2_key FROM deliveries WHERE subject_id IN (${marks}) AND payload_r2_key IS NOT NULL`).bind(...ids).all<{ payload_r2_key: string }>();
      objects += await deleteObjects(env, payloads.results.map((p) => p.payload_r2_key));
      const r = await env.DB.batch([
        env.DB.prepare(`DELETE FROM deliveries WHERE subject_id IN (${marks})`).bind(...ids),
        env.DB.prepare(`DELETE FROM inbound WHERE id IN (${marks})`).bind(...ids),
      ]);
      deleted += r[1].meta.changes;
    }
    if (rows.results.length < OBJECT_BATCH) return { deleted, objects, done: true };
    if (Date.now() > c.stopAt) return { deleted, objects, done: false };
  }
}

/**
 * Deliveries with an R2 payload lose the object first; the rest go in one statement. A replay points at the same object
 * as the delivery it replays: the object goes only when no delivery that stays (one the predicate does not match) still
 * points at it, so a recent replay of an old delivery keeps its body. The last one to go takes the object with it.
 * Object before row, as everywhere here: a run that stops in between leaves a row to find the object by, never an object
 * nothing points at. The price is a replay made in the instant between the look and the delete, which loses its body.
 */
async function sweepDeliveries(env: Env, predicate: string, binds: unknown[], c: Clock): Promise<TableReport> {
  let objects = 0, deleted = 0;
  for (;;) {
    const rows = await env.DB.prepare(`SELECT id, payload_r2_key FROM deliveries WHERE payload_r2_key IS NOT NULL AND ${predicate} LIMIT ${OBJECT_BATCH}`).bind(...binds).all<{ id: string; payload_r2_key: string }>();
    if (!rows.results.length) break;
    const keys = [...new Set(rows.results.map((r) => r.payload_r2_key))];
    const kept = new Set<string>();
    for (let i = 0; i < keys.length; i += 80) {
      const chunk = keys.slice(i, i + 80);
      const still = await env.DB.prepare(`SELECT DISTINCT payload_r2_key AS k FROM deliveries WHERE payload_r2_key IN (${chunk.map((_, j) => `?${binds.length + j + 1}`).join(", ")}) AND NOT (${predicate})`).bind(...binds, ...chunk).all<{ k: string }>();
      for (const x of still.results) kept.add(x.k);
    }
    objects += await deleteObjects(env, keys.filter((k) => !kept.has(k)));
    for (let i = 0; i < rows.results.length; i += 90) {
      const chunk = rows.results.slice(i, i + 90);
      deleted += (await env.DB.prepare(`DELETE FROM deliveries WHERE id IN (${chunk.map((_, j) => `?${j + 1}`).join(", ")})`).bind(...chunk.map((r) => r.id)).run()).meta.changes ?? chunk.length;
    }
    if (rows.results.length < OBJECT_BATCH) break;
    if (Date.now() > c.stopAt) return { deleted, objects, done: false };
  }
  const rest = await sweep(env, "deliveries", `payload_r2_key IS NULL AND ${predicate}`, binds, c);
  return { ...rest, deleted: rest.deleted + deleted, objects };
}

/** Attempts older than the metadata retention: ≤ 100 ids at a time, children first, the attempt last; payload objects of their deliveries first of all. */
async function sweepAttempts(env: Env, cutoff: string, c: Clock, sandboxCutoff = cutoff): Promise<TableReport> {
  let deleted = 0; let objects = 0;
  for (;;) {
    // An email still waiting for the queue (a scheduled send can wait 30 days) is kept whatever its age: it goes once sent.
    const ids = (await env.DB.prepare(`SELECT id FROM attempts WHERE (created_at < ?1 OR (sandbox = 1 AND created_at < ?3)) AND NOT (${WAITING}) ORDER BY created_at LIMIT ?2`).bind(cutoff, OBJECT_BATCH, sandboxCutoff).all<{ id: string }>()).results.map((r) => r.id);
    if (!ids.length) return { deleted, objects, done: true };
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const marks = chunk.map((_, j) => `?${j + 1}`).join(", ");
      const payloads = await env.DB.prepare(`SELECT payload_r2_key FROM deliveries WHERE subject_id IN (${marks}) AND payload_r2_key IS NOT NULL`).bind(...chunk).all<{ payload_r2_key: string }>();
      objects += await deleteObjects(env, payloads.results.map((p) => p.payload_r2_key));
      const bodies = await env.DB.prepare(`SELECT body_r2_key FROM attempts WHERE id IN (${marks}) AND body_r2_key IS NOT NULL`).bind(...chunk).all<{ body_r2_key: string }>();
      objects += await deleteObjects(env, bodies.results.map((b) => b.body_r2_key));
      const r = await env.DB.batch([
        env.DB.prepare(`DELETE FROM deliveries WHERE subject_id IN (${marks})`).bind(...chunk),
        env.DB.prepare(`DELETE FROM events WHERE attempt_id IN (${marks})`).bind(...chunk),
        env.DB.prepare(`DELETE FROM recipients WHERE attempt_id IN (${marks})`).bind(...chunk),
        env.DB.prepare(`DELETE FROM idem WHERE attempt_id IN (${marks})`).bind(...chunk),
        env.DB.prepare(`DELETE FROM attempts WHERE id IN (${marks})`).bind(...chunk),
        env.DB.prepare(`DELETE FROM send_jobs WHERE attempt_id IN (${marks})`).bind(...chunk),
      ]);
      deleted += r[4].meta.changes;
    }
    if (ids.length < OBJECT_BATCH) return { deleted, objects, done: true };
    if (Date.now() > c.stopAt) return { deleted, objects, done: false };
  }
}

/**
 * An attempt that waits for the queue (scheduled sends, batch emails not yet sent), or whose claim has not settled yet: a
 * failure claim is undone when its batch fails, so an accepted queued attempt is kept until its state moves on.
 */
const WAITING = "state = 'accepted' AND queued_at IS NOT NULL";

/**
 * Attachments of scheduled sends whose email no longer waits: sent, canceled, failed or gone. Their job deletes them
 * at once; this catches what that missed (an R2 error then, or a request that died between the upload and the admission).
 * Objects younger than an hour are left: their admission may still be in progress.
 */
export async function sweepJobAttachments(env: Env, c: Clock, pageSize = 500): Promise<TableReport> {
  // Where the last run stopped (R2 lists in key order): a long run of waiting emails does not keep later orphans from the sweep.
  const CURSOR = "retention:send-jobs-cursor";
  let deleted = 0; let cursor: string | undefined = (await env.KV.get(CURSOR)) ?? undefined;
  const young = Date.now() - 60 * 60_000;
  for (;;) {
    const page = await env.R2.list({ prefix: "send-jobs/", cursor, limit: pageSize });
    const old = page.objects.filter((o) => o.uploaded.getTime() < young);
    const ids = [...new Set(old.map((o) => o.key.split("/")[1]).filter(Boolean))];
    const waiting = new Set<string>();
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const rows = await env.DB.prepare(`SELECT id FROM attempts WHERE id IN (${chunk.map((_, j) => `?${j + 1}`).join(", ")}) AND ${WAITING}`).bind(...chunk).all<{ id: string }>();
      for (const r of rows.results) waiting.add(r.id);
    }
    const gone = old.filter((o) => !waiting.has(o.key.split("/")[1])).map((o) => o.key);
    if (gone.length) { await env.R2.delete(gone); deleted += gone.length; }
    if (!page.truncated) { if (cursor) await env.KV.delete(CURSOR); return { deleted, objects: deleted, done: true }; }
    cursor = page.cursor;
    if (Date.now() > c.stopAt) { await env.KV.put(CURSOR, cursor); return { deleted, objects: deleted, done: false }; }
  }
}
