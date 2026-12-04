/**
 * Recompute last_result / last_executed_at from test_run_cases and report
 * mismatches. Report-only by default; --repair writes through LastResultService.
 *
 * Run: pnpm db:reconcile-last-result [--repair] [--project <projectId>]
 *
 * Exits non-zero when any mismatch is found (including after a no-repair run).
 */
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { closeDb } from '../index'
import {
  findLastResultMismatches,
  repairLastResultMismatches,
} from '../../services/LastResultService'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

function parseArgs(argv: string[]): { repair: boolean; projectId?: string } {
  let repair = false
  let projectId: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--repair') repair = true
    else if (arg === '--project') {
      projectId = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--project=')) {
      projectId = arg.slice('--project='.length)
    }
  }
  return { repair, projectId }
}

async function main(): Promise<void> {
  const { repair, projectId } = parseArgs(process.argv.slice(2))
  const scope = projectId ? `project ${projectId}` : 'all projects'
  const mismatches = await findLastResultMismatches(projectId)
  if (mismatches.length === 0) {
    console.log(`[reconcile-last-result] ${scope}: 0 mismatches`)
    return
  }

  console.log(`[reconcile-last-result] ${scope}: ${mismatches.length} mismatch(es)`)
  for (const row of mismatches) {
    console.log(
      `  ${row.caseId} stored=${row.stored} expected=${row.expected} storedAt=${row.storedExecutedAt?.toISOString() ?? 'null'} expectedAt=${row.expectedExecutedAt?.toISOString() ?? 'null'}`,
    )
  }

  if (repair) {
    const fixed = await repairLastResultMismatches(projectId)
    console.log(`[reconcile-last-result] repaired ${fixed} row(s)`)
    const leftover = await findLastResultMismatches(projectId)
    if (leftover.length > 0) {
      console.error(`[reconcile-last-result] ${leftover.length} mismatch(es) remain after repair`)
      process.exitCode = 1
      return
    }
    return
  }

  process.exitCode = 1
}

main()
  .catch((err) => {
    console.error('[reconcile-last-result] failed', err)
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDb()
  })
