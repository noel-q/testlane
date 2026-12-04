/**
 * Chunking helpers for `IN (…)` lists (F1).
 *
 * Drizzle 0.30 merges bound parameters with `params.push(...list)`, so one
 * `inArray(col, ids)` with roughly 100,000 ids throws "Maximum call stack size
 * exceeded" before any SQL is sent, and MySQL refuses more than 65,535
 * placeholders anyway. Every query that binds an id list of unbounded length
 * goes through these helpers, so no statement binds more than `MAX_IN_LIST`
 * ids. Where a query only needs "every row of parent P", prefer a join or a
 * subquery on the parent key and skip the id list altogether.
 */

import type { InferInsertModel } from 'drizzle-orm'
import type { MySqlTable } from 'drizzle-orm/mysql-core'

/** Most ids one `IN (…)` list may bind. */
export const MAX_IN_LIST = 1000

/** Rows per multi-column `INSERT … VALUES` statement (`max_allowed_packet`). */
export const INSERT_CHUNK = 100

/** Split `items` into consecutive slices of at most `size` (default `MAX_IN_LIST`). */
export function chunk<T>(items: readonly T[], size: number = MAX_IN_LIST): T[][] {
  if (size < 1) throw new Error(`chunk size must be at least 1, got ${size}`)
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

/**
 * Run `query` once per chunk of `ids` and concatenate the rows in chunk order.
 * Rows are appended one at a time, never spread into a single call.
 */
export async function selectInChunks<TId, TRow>(
  ids: readonly TId[],
  query: (part: TId[]) => Promise<TRow[]>,
  size: number = MAX_IN_LIST,
): Promise<TRow[]> {
  const rows: TRow[] = []
  for (const part of chunk(ids, size)) {
    const partRows = await query(part)
    for (const row of partRows) rows.push(row)
  }
  return rows
}

/** The database or a transaction: anything with drizzle's `insert`. */
interface Inserter {
  insert<TTable extends MySqlTable>(table: TTable): {
    values(rows: InferInsertModel<TTable>[]): PromiseLike<unknown>
  }
}

/**
 * Insert `rows` into `table` in statements of at most `size` rows (`INSERT_CHUNK`), in order, on
 * `tx`, so one call never binds every row's columns at once (BUG-250: 8,000 cases is about 200,000
 * placeholders). Inside a transaction a failure on any chunk rolls back the whole insert.
 */
export async function insertInChunks<TTable extends MySqlTable>(
  tx: Inserter,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  size: number = INSERT_CHUNK,
): Promise<void> {
  for (const part of chunk(rows, size)) {
    await tx.insert(table).values(part)
  }
}

/** Run a delete (or any statement without a result) once per chunk of `ids`. */
export async function deleteInChunks<TId>(
  ids: readonly TId[],
  remove: (part: TId[]) => Promise<unknown>,
  size: number = MAX_IN_LIST,
): Promise<void> {
  for (const part of chunk(ids, size)) {
    await remove(part)
  }
}

/**
 * Run `work` once per chunk of `items`, in order, with the chunk index and the
 * chunk count, for writes that need per-chunk side effects (a transaction per
 * chunk, progress, audit).
 */
export async function forEachChunk<T>(
  items: readonly T[],
  work: (part: T[], index: number, total: number) => Promise<void>,
  size: number = MAX_IN_LIST,
): Promise<void> {
  const parts = chunk(items, size)
  for (let i = 0; i < parts.length; i++) {
    await work(parts[i]!, i, parts.length)
  }
}

/**
 * Drain a set of rows page by page: `loadPage` returns up to `size` ids that
 * still match, `handle` removes (or otherwise moves out of the set) exactly
 * those ids, and the loop ends on an empty page. Used where the ids can't be
 * held at once or a subquery on the target table is refused (MySQL 1093).
 * Returns how many ids were handled.
 */
export async function drainInPages<TId>(
  loadPage: (size: number) => Promise<TId[]>,
  handle: (page: TId[]) => Promise<void>,
  size: number = MAX_IN_LIST,
): Promise<number> {
  let handled = 0
  for (;;) {
    const page = await loadPage(size)
    if (page.length === 0) return handled
    await handle(page)
    handled += page.length
  }
}
