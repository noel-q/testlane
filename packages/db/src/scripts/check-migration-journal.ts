/**
 * Migration journal check (WI-32). Files only: no database access.
 *
 * drizzle's MySQL migrator reads the newest `created_at` from
 * `__drizzle_migrations` once, then applies only journal entries whose `when`
 * is greater. An entry with a lower `when` than one before it, or a SQL file
 * missing from the journal, is skipped forever on any database that already
 * ran a later migration, with no error (BUG-84; 0043 in BUG-149).
 *
 * Rules, checked in idx order:
 *   1. Every drizzle/*.sql file has exactly one journal entry with the same
 *      tag, and every entry has its file.
 *   2. idx values are unique and increasing, and each tag's four-digit prefix
 *      equals its idx (a gap is fine; 0021 is absent on purpose).
 *   3. Each entry's `when` is greater than the largest `when` before it.
 *   4. No `when` is more than 24 hours in the future.
 *
 * Runs before `pnpm build` and before every `migrate`:
 *   pnpm --filter @testlane/db check:journal
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type JournalEntry = {
  idx: number
  when: number
  tag: string
}

export type Journal = {
  entries: JournalEntry[]
}

export type JournalProblem = {
  tag: string
  rule: 1 | 2 | 3 | 4
  message: string
}

/**
 * BUG-84: these four break rule 3 and never ran on Dev through the migrator.
 * 0037_jira_mail_reconciliation re-applied their changes idempotently. Exactly
 * these tags, by name; never add one to get a build through.
 */
export const HISTORIC_WHEN_EXCEPTIONS: ReadonlySet<string> = new Set([
  '0030_mute_nicolaos',
  '0031_lowly_silver_fox',
  '0033_watery_moondragon',
  '0034_far_iceman',
])

export const MAX_FUTURE_MS = 24 * 60 * 60 * 1000

const REGENERATE_HINT = 'regenerate with `pnpm db:generate`'

export function checkMigrationJournal(
  journal: Journal,
  sqlFiles: string[],
  now: number = Date.now(),
): JournalProblem[] {
  const problems: JournalProblem[] = []
  // The migrator applies entries in file order, so check them in file order;
  // rule 2 makes file order and idx order the same.
  const entries = journal.entries

  // Rule 1: files and entries match one to one.
  const tagCounts = new Map<string, number>()
  for (const e of entries) tagCounts.set(e.tag, (tagCounts.get(e.tag) ?? 0) + 1)
  const fileTags = new Set(
    sqlFiles.filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, -'.sql'.length)),
  )
  for (const tag of [...fileTags].sort()) {
    if (!tagCounts.has(tag)) {
      problems.push({
        tag,
        rule: 1,
        message: `${tag}.sql has no journal entry, so the migrator never applies it; ${REGENERATE_HINT}, or add its entry`,
      })
    }
  }
  for (const [tag, count] of tagCounts) {
    if (count > 1) {
      problems.push({ tag, rule: 1, message: `${tag} has ${count} journal entries; keep one` })
    }
    if (!fileTags.has(tag)) {
      problems.push({
        tag,
        rule: 1,
        message: `journal entry ${tag} has no ${tag}.sql file; restore the file or ${REGENERATE_HINT}`,
      })
    }
  }

  let prevIdx: number | undefined
  let maxWhen: number | undefined
  let maxWhenTag: string | undefined
  for (const e of entries) {
    // Rule 2: idx unique, increasing, matching the tag prefix.
    if (prevIdx !== undefined && e.idx <= prevIdx) {
      problems.push({
        tag: e.tag,
        rule: 2,
        message: `idx ${e.idx} is not above the previous entry's idx ${prevIdx}; entries must be unique and in idx order`,
      })
    }
    prevIdx = prevIdx === undefined ? e.idx : Math.max(prevIdx, e.idx)
    const prefix = /^(\d{4})_/.exec(e.tag)?.[1]
    if (prefix === undefined || Number(prefix) !== e.idx) {
      problems.push({
        tag: e.tag,
        rule: 2,
        message: `idx ${e.idx} does not match the tag's four-digit prefix (${prefix ?? 'none'}); ${REGENERATE_HINT}`,
      })
    }

    // Rule 3: `when` above every earlier entry's.
    if (maxWhen !== undefined && e.when <= maxWhen && !HISTORIC_WHEN_EXCEPTIONS.has(e.tag)) {
      problems.push({
        tag: e.tag,
        rule: 3,
        message: `when ${e.when} is not above ${maxWhen} (${maxWhenTag}), so the migrator skips it on any database that ran ${maxWhenTag}; ${REGENERATE_HINT}, or set when above ${maxWhen} and say why in the commit`,
      })
    }
    if (maxWhen === undefined || e.when > maxWhen) {
      maxWhen = e.when
      maxWhenTag = e.tag
    }

    // Rule 4: not set in the future.
    if (e.when > now + MAX_FUTURE_MS) {
      problems.push({
        tag: e.tag,
        rule: 4,
        message: `when ${e.when} is more than 24 hours in the future (${new Date(e.when).toISOString()}), so the next real migration would fail rule 3; ${REGENERATE_HINT}, or set when to the current time and say why in the commit`,
      })
    }
  }

  return problems
}

export function formatProblems(problems: JournalProblem[]): string[] {
  return problems.map((p) => `migration journal: ${p.tag}: rule ${p.rule}: ${p.message}`)
}

function main(): void {
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle')
  const journal = JSON.parse(
    readFileSync(path.join(drizzleDir, 'meta/_journal.json'), 'utf8'),
  ) as Journal
  const sqlFiles = readdirSync(drizzleDir).filter((f) => f.endsWith('.sql'))

  const problems = checkMigrationJournal(journal, sqlFiles)
  if (problems.length > 0) {
    for (const line of formatProblems(problems)) console.error(line)
    console.error(
      `migration journal FAILED: ${problems.length} problem(s) in packages/db/drizzle (meta/_journal.json and its SQL files). A migration would be skipped silently (BUG-84). Never edit HISTORIC_WHEN_EXCEPTIONS to pass.`,
    )
    process.exit(1)
  }

  const latest = journal.entries.at(-1)
  console.log(
    `migration journal OK: ${journal.entries.length} entries, latest ${latest?.tag ?? 'none'}`,
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
