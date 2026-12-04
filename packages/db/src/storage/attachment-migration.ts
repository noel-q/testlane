/**
 * The pure parts of `attachments:to-s3` (WI-92, R3): argument parsing, the
 * per-row decision and the run summary. The script itself does the I/O.
 */

export type MigrationArgs = { dryRun: boolean; limit: number | null; batch: number }

export const DEFAULT_MIGRATION_BATCH = 50

/** `--dry-run`, `--limit N` (rows scanned this run), `--batch N` (ids per keyset page, default 50). */
export function parseMigrationArgs(argv: string[]): MigrationArgs {
  const args: MigrationArgs = { dryRun: false, limit: null, batch: DEFAULT_MIGRATION_BATCH }
  const positive = (flag: string, raw: string | undefined): number => {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a positive whole number (got "${raw ?? ''}")`)
    return n
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') continue
    if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--limit') args.limit = positive('--limit', argv[++i])
    else if (arg.startsWith('--limit=')) args.limit = positive('--limit', arg.slice('--limit='.length))
    else if (arg === '--batch') args.batch = positive('--batch', argv[++i])
    else if (arg.startsWith('--batch=')) args.batch = positive('--batch', arg.slice('--batch='.length))
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return args
}

/**
 * A legacy row needs an org and a project for its key
 * (`org/{orgId}/project/{projectId}/attachment/{id}`); a row whose org or project
 * was deleted (SET NULL) is skipped and counted, never uploaded under `null`.
 */
export function migrationDecision(row: { orgId: string | null; projectId: string | null }): 'migrate' | 'skip' {
  return row.orgId && row.projectId ? 'migrate' : 'skip'
}

export type MigrationSummary = {
  scanned: number
  migrated: number
  skipped: number
  failed: number
  bytes: number
  elapsedMs: number
}

export function emptyMigrationSummary(): MigrationSummary {
  return { scanned: 0, migrated: 0, skipped: 0, failed: 0, bytes: 0, elapsedMs: 0 }
}

/** How many more rows this run may scan (`--limit` caps rows scanned, not rows migrated). */
export function nextBatchSize(args: MigrationArgs, scanned: number): number {
  if (args.limit === null) return args.batch
  return Math.max(0, Math.min(args.batch, args.limit - scanned))
}
