/**
 * The schema version the app was built for, and the one the database has applied (WI-15). `/api/health` compares
 * them so an app rolled without its migration (`SKIP_MIGRATE=true`, or by hand) reports unhealthy.
 *
 * The journal is bundled at build time: the runner image has no `drizzle/` folder.
 */

import { sql } from 'drizzle-orm'
import journal from '../drizzle/meta/_journal.json'
import { db } from './index'

interface JournalEntry {
  tag: string
  when: number
}

/**
 * The journal entry with the largest `when`, not the last one: four historic entries (0030, 0031, 0033, 0034) are
 * out of order (BUG-84), and drizzle's migrator compares `when`, not position.
 */
export const EXPECTED_MIGRATION: Readonly<JournalEntry> = (journal.entries as JournalEntry[]).reduce(
  (newest, entry) => (entry.when > newest.when ? entry : newest),
  { tag: '', when: 0 },
)

/**
 * The newest `when` the database has applied: drizzle's own record, the value its migrator compares. Throws when the
 * table can't be read (missing, permissions) or holds no rows.
 */
export async function readAppliedMigrationWhen(): Promise<number> {
  const result = (await db.execute(sql`SELECT MAX(created_at) AS applied FROM __drizzle_migrations`)) as unknown as [
    Array<{ applied: number | string | null }>,
  ]
  // `created_at` is a bigint: mysql2 may return it as a string.
  const applied = Number(result[0][0]?.applied)
  if (!Number.isFinite(applied) || applied <= 0) throw new Error('__drizzle_migrations has no applied migration')
  return applied
}
