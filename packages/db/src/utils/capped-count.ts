/**
 * capped-count.ts — WI-115 (Audit Trail: numbered pages like Test Cases), WI-122 (admin lists page like
 * Test Cases).
 *
 * A paged list's total for "1–25 of N", read beside its keyset page. The audit log is Testlane's largest table
 * (one row per change, never purged), so the count stops at a cap and a time limit instead of scanning it all:
 * past the cap the pager shows "of 10,000+" (the same 10,000 the audit export stops at), and a count that runs
 * out of time gives no total ("of 25+", Test Cases' unknown form) rather than slowing the page.
 */
import { sql, type SQLWrapper } from 'drizzle-orm'
import { db } from '../index'
import { logger } from '../logger'

export const CAPPED_COUNT_DEFAULT_CAP = 10_000
export const CAPPED_COUNT_DEFAULT_TIMEOUT_MS = 1500

/** MySQL ER_QUERY_TIMEOUT: maximum statement execution time exceeded. */
const ER_QUERY_TIMEOUT = 3024

export interface CappedCount {
  /** The count, the cap when `capped`, or null when the count ran out of time. */
  total: number | null
  capped: boolean
}

function isQueryTimeout(err: unknown): boolean {
  const errno = (e: unknown) => (typeof e === 'object' && e !== null && 'errno' in e ? (e as { errno: unknown }).errno : undefined)
  return errno(err) === ER_QUERY_TIMEOUT || errno((err as { cause?: unknown } | null)?.cause) === ER_QUERY_TIMEOUT
}

/**
 * `inner` is a select of a constant over the list's own `from`, joins and `where`, with no cursor, no
 * order, no limit and no JSON columns (BUG-215: never sort or read the JSON). Runs
 * `SELECT /*+ MAX_EXECUTION_TIME(t) *\/ COUNT(*) FROM (<inner> LIMIT cap + 1) AS t`; the hint must sit right
 * after the outer SELECT, so the statement is built with the `sql` template around the builder (its
 * parameters stay bound).
 */
export async function cappedCount(
  inner: SQLWrapper,
  cap: number = CAPPED_COUNT_DEFAULT_CAP,
  timeoutMs: number = CAPPED_COUNT_DEFAULT_TIMEOUT_MS,
): Promise<CappedCount> {
  const limit = Math.max(1, Math.floor(cap)) + 1
  const timeout = Math.max(1, Math.floor(timeoutMs))
  try {
    const [rows] = (await db.execute(
      sql`SELECT ${sql.raw(`/*+ MAX_EXECUTION_TIME(${timeout}) */`)} COUNT(*) AS n FROM (${inner} LIMIT ${sql.raw(String(limit))}) AS t`,
    )) as unknown as [Array<{ n: number | string }>]
    const n = Number(rows[0]?.n ?? 0)
    return n > cap ? { total: cap, capped: true } : { total: n, capped: false }
  } catch (err) {
    if (!isQueryTimeout(err)) throw err
    logger.info('[cappedCount] count ran out of time; no total', { timeoutMs: timeout })
    return { total: null, capped: false }
  }
}
