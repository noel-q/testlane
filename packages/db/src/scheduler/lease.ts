/**
 * A scheduler job's lease taken outside the tick (N-WI-12): a Super Admin's "Sync now" claims the same
 * `scheduler_jobs` row the tick claims, so a manual run and a scheduled run of one job never overlap. Unlike the
 * tick's claim it ignores the due window (a manual run is always due) but never a live lease. Kept apart from
 * tick.ts so a service can import it without importing the job registry.
 */
import { sql } from 'drizzle-orm'
import { db } from '../index'

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return (result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0
  if (typeof result === 'object' && result !== null && 'affectedRows' in result) {
    return (result as { affectedRows: number }).affectedRows ?? 0
  }
  return 0
}

/** Claims `key`'s lease for `leaseMinutes` when no live lease holds it; true when claimed. */
export async function claimJobLease(key: string, leaseMinutes: number): Promise<boolean> {
  await db.execute(sql`INSERT IGNORE INTO scheduler_jobs (job_key) VALUES (${key})`)
  const result = await db.execute(sql`
    UPDATE scheduler_jobs
       SET last_started_at = UTC_TIMESTAMP(),
           lease_until = UTC_TIMESTAMP() + INTERVAL ${leaseMinutes} MINUTE
     WHERE job_key = ${key}
       AND (lease_until IS NULL OR lease_until < UTC_TIMESTAMP())
  `)
  return affectedRows(result) === 1
}

/** Pushes a held lease `leaseMinutes` past now (a long run renews as it goes). */
export async function renewJobLease(key: string, leaseMinutes: number): Promise<void> {
  await db.execute(sql`
    UPDATE scheduler_jobs
       SET lease_until = UTC_TIMESTAMP() + INTERVAL ${leaseMinutes} MINUTE
     WHERE job_key = ${key} AND lease_until IS NOT NULL
  `)
}
