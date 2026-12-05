/**
 * Shared wording and result parsing for the Test Cases bulk actions (BUG-166).
 * The server's numbers (sync response or the finished job's progress) are the
 * only numbers shown; the client never counts its loaded rows here.
 */

import type { BulkCasesSkipped, CaseTransferSummary } from '@/lib/testlane/case-client'
import { isQueuedBulkJob, type BulkJobView } from '@/lib/testlane/bulk-job-client'

export interface BulkCasesOutcome {
  count: number
  /** set_fields (WI-136), sync answers: cases already holding the value. A job's message says it. */
  unchanged?: number
  skipped: BulkCasesSkipped[]
  /** Sync results only: the ids the server changed. */
  changedIds?: string[]
}

/** Readable text for a skipped reason, after "N …": "3 are in the case recycle bin". */
export const BULK_SKIP_REASON_TEXT: Record<string, { one: string; many: string }> = {
  recycled: { one: 'is in the case recycle bin', many: 'are in the case recycle bin' },
  already_recycled: { one: 'is already in the case recycle bin', many: 'are already in the case recycle bin' },
  has_run_results: { one: 'has run results', many: 'have run results' },
  archived: { one: 'is archived', many: 'are archived' },
  vanished: { one: 'no longer exists', many: 'no longer exist' },
  already_in_run: { one: 'is already in the run', many: 'are already in the run' },
  missing_required: { one: 'has unfilled required fields', many: 'have unfilled required fields' },
  not_recycled: { one: 'is not in the case recycle bin', many: 'are not in the case recycle bin' },
}

export function skipReasonText(reason: string, count: number): string {
  const text = BULK_SKIP_REASON_TEXT[reason]
  if (!text) return `${count === 1 ? 'was' : 'were'} skipped (${reason})`
  return count === 1 ? text.one : text.many
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}

export function casesNoun(n: number): string {
  return `${formatCount(n)} case${n === 1 ? '' : 's'}`
}

/** The changed count and skips from a sync response or a finished bulk_cases job. */
export function bulkCasesOutcome(data: unknown, job: BulkJobView | null): BulkCasesOutcome {
  if (job) {
    const progress = job.progressPayload
    return {
      count: progress?.changedCount ?? progress?.processed ?? 0,
      skipped: progress?.skipped ?? [],
    }
  }
  if (data && typeof data === 'object' && !isQueuedBulkJob(data)) {
    const sync = data as { count?: number; unchanged?: number; skipped?: BulkCasesSkipped[]; changedIds?: string[] }
    return { count: sync.count ?? 0, unchanged: sync.unchanged, skipped: sync.skipped ?? [], changedIds: sync.changedIds }
  }
  return { count: 0, skipped: [] }
}

export function skippedCount(outcome: { skipped: BulkCasesSkipped[] }, reason: string): number {
  return outcome.skipped.find((s) => s.reason === reason)?.count ?? 0
}

/** "1,240 moved to the case recycle bin, 12 kept: they have run results." */
/**
 * WI-163: the folder delete toast. With the cases kept they moved to No folder; deleted, they went to the Recycle
 * Bin with the folder, and the ones with run results moved to No folder.
 */
export function folderDeletedMessage(
  name: string,
  result: { unfiledCaseCount: number; recycledCaseCount?: number; keptCaseCount?: number } | null,
  cases: 'keep' | 'delete' = 'keep',
): string {
  const plural = (n: number) => `${formatCount(n)} test case${n === 1 ? '' : 's'}`
  if (!result) return `Moved "${name}" to the Recycle Bin.`
  if (cases === 'delete') {
    const recycled = result.recycledCaseCount ?? 0
    const kept = result.keptCaseCount ?? 0
    const head = recycled > 0 ? `Moved "${name}" and ${plural(recycled)} to the Recycle Bin.` : `Moved "${name}" to the Recycle Bin.`
    return kept > 0 ? `${head} ${formatCount(kept)} with run results moved to No folder.` : head
  }
  const unfiled = result.unfiledCaseCount
  return unfiled > 0
    ? `Moved "${name}" to the Recycle Bin; ${plural(unfiled)} moved to No folder.`
    : `Moved "${name}" to the Recycle Bin.`
}

export function bulkDeleteResultMessage(outcome: BulkCasesOutcome): string {
  const kept = skippedCount(outcome, 'has_run_results')
  const already = skippedCount(outcome, 'already_recycled')
  return (
    `${formatCount(outcome.count)} moved to the case recycle bin` +
    (kept > 0 ? `, ${formatCount(kept)} kept: ${kept === 1 ? 'it has' : 'they have'} run results` : '') +
    (already > 0 ? `, ${formatCount(already)} already there` : '') +
    '.'
  )
}

/** "Unarchived 1,240 test cases. 3 are in the case recycle bin and were left alone." */
export function bulkCasesResultMessage(verb: string, outcome: BulkCasesOutcome): string {
  const head = `${verb} ${formatCount(outcome.count)} test case${outcome.count === 1 ? '' : 's'}.`
  const tail = outcome.skipped
    .filter((s) => s.count > 0)
    .map((s) => `${formatCount(s.count)} ${skipReasonText(s.reason, s.count)} and ${s.count === 1 ? 'was' : 'were'} left alone.`)
  return [head, ...tail].join(' ')
}

/** SN-17: the transfer summary from a sync response or a finished bulk_cases job. */
export function transferOutcome(data: unknown, job: BulkJobView | null): CaseTransferSummary | null {
  if (job) return job.progressPayload?.transfer ?? null
  if (data && typeof data === 'object' && !isQueuedBulkJob(data)) {
    return (data as { transfer?: CaseTransferSummary }).transfer ?? null
  }
  return null
}

/**
 * SN-17: "Copied 3 test cases to Web App › Smoke. 2 field values weren't copied: Web App doesn't use
 * their field. 1 assignee was cleared: not a Web App member." Counts are the server's.
 */
export function transferResultMessage(input: {
  verb: 'Copied' | 'Moved'
  outcome: BulkCasesOutcome
  transfer: CaseTransferSummary | null
  targetLabel: string
  targetProjectName?: string
  sourceProjectName?: string
}): string {
  const { verb, outcome, transfer } = input
  const n = outcome.count
  const parts = [`${verb} ${formatCount(n)} test case${n === 1 ? '' : 's'} to ${input.targetLabel}.`]
  const other = input.targetProjectName ?? 'the target project'
  if (transfer && transfer.fieldValuesDropped > 0) {
    const v = transfer.fieldValuesDropped
    parts.push(
      `${formatCount(v)} field value${v === 1 ? " wasn't" : "s weren't"} ${verb === 'Copied' ? 'copied' : 'kept'}: ${other} doesn't use ${transfer.fieldsDropped === 1 ? 'that field' : 'those fields'}.`,
    )
  }
  if (transfer && transfer.assigneesCleared > 0) {
    const a = transfer.assigneesCleared
    parts.push(`${formatCount(a)} assignee${a === 1 ? ' was' : 's were'} cleared: not ${a === 1 ? 'a member' : 'members'} of ${other}.`)
  }
  if (transfer && (transfer.unfiledLeftBehind ?? 0) > 0) {
    const u = transfer.unfiledLeftBehind ?? 0
    parts.push(`${formatCount(u)} case${u === 1 ? '' : 's'} stayed in ${input.sourceProjectName ?? 'this project'}, No folder.`)
  }
  for (const s of outcome.skipped.filter((item) => item.count > 0)) {
    parts.push(`${formatCount(s.count)} ${skipReasonText(s.reason, s.count)} and ${s.count === 1 ? 'was' : 'were'} left alone.`)
  }
  return parts.join(' ')
}
