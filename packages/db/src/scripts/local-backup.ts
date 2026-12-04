/**
 * Local database backups (G2, local part). From the repo root:
 *   pnpm db:backup                    a manual backup (never pruned); needs RESTORE_TARGET (BUG-329)
 *   pnpm db:restore -- <file> --yes   restore a backup over the DATABASE_URL database (takes a pre-restore backup
 *                                     first); needs RESTORE_TARGET=<@@hostname>/<database>, which a refusal prints
 * From packages/db, `backup:pre-migrate` runs before root `pnpm db:migrate`: it backs up only a local database with a
 * migration pending, and otherwise prints one line and exits 0 (CI's remote migrator needs no Docker or mysqldump).
 */
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import {
  backupLocalDatabase,
  currentCounts,
  hasPendingMigrations,
  localTarget,
  restoreLocalDatabase,
  restoreTargetValue,
} from '../backup/local-backup'
import { isLocalDatabaseUrl } from '../database-url'
import { closeDb } from '../index'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

async function restore(args: string[]): Promise<void> {
  const file = args.find((arg) => !arg.startsWith('--'))
  if (!file) throw new Error('Usage: pnpm db:restore -- <backup file> --yes')
  const resolved = path.resolve(monorepoRoot, file)
  const target = localTarget()
  const counts = await currentCounts()
  console.log(
    `[backup] Restoring ${resolved} overwrites the database ${target.database} on ${target.host}:${target.port}, which holds ` +
      (counts ? `${counts.projects} project(s) and ${counts.cases} test case(s).` : 'no Testlane tables.'),
  )
  if (!args.includes('--yes')) {
    console.log(
      `[backup] Nothing changed. Re-run with RESTORE_TARGET=${await restoreTargetValue()} and --yes to restore ` +
        '(a pre-restore backup is taken first).',
    )
    process.exitCode = 1
    return
  }
  await restoreLocalDatabase(resolved)
}

async function preMigrate(): Promise<void> {
  // Before anything that needs Docker or mysqldump: CI's migrator runs against a remote database.
  if (!isLocalDatabaseUrl(process.env.DATABASE_URL ?? '')) {
    console.log('[backup] Skipping the pre-migrate backup: DATABASE_URL is not a local database.')
    return
  }
  if (!(await hasPendingMigrations())) {
    console.log('[backup] No pending migration: no pre-migrate backup needed.')
    return
  }
  if (process.env.SKIP_BACKUP === 'true') {
    console.warn('[backup] !!! SKIP_BACKUP=true: migrating WITHOUT a pre-migrate backup. !!!')
    return
  }
  await backupLocalDatabase('pre-migrate')
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2).filter((arg) => arg !== '--')
  try {
    if (command === 'backup') await backupLocalDatabase('manual')
    else if (command === 'restore') await restore(args)
    else if (command === 'pre-migrate') await preMigrate()
    else throw new Error(`Unknown command ${command ?? '(none)'}: use backup, restore or pre-migrate`)
  } catch (err) {
    console.error('[backup] Failed:', err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await closeDb()
  }
}

void main()
