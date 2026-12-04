import type { BulkJobProgress, BulkJobView } from '@testlane/db/services/bulk-job'

/**
 * BUG-338: the progress keys a job read sends, as an allow-list so a new list field stays on the server by default.
 * Counts, messages and small objects go out at every poll; the created ids (`createdCaseIds`, `createdFolderIds`,
 * `folderIdByPath`, `createdFieldIds`) never do: the rollback and the chunk rebuild read them from the row.
 */
export const BULK_JOB_PROGRESS_KEYS = [
  'phase',
  'processed',
  'total',
  'created',
  'updated',
  'existing',
  'errorCount',
  'warningCount',
  'skippedCount',
  'message',
  'recycledCaseCount',
  'recycledFolderCount',
  'removedFieldCount',
  // BUG-354: the rollback's deleted and only-unassigned custom fields, apart (removedFieldCount is their sum).
  'deletedFieldCount',
  'unassignedFieldCount',
  // BUG-466 part 2: what a Testiny import's rollback removed besides cases, folders and fields (counts only).
  'recycledPlanCount',
  'deletedMilestoneCount',
  'deletedRequirementCount',
  'deletedDefectCount',
  'keptCreatedCount',
  'addedCount',
  'alreadyPresentCount',
  'skippedUnavailable',
  'chunk',
  'projectDelete',
  'fallbackRowCount',
  'totalSteps',
  'stepCount',
  'changedCount',
  'runId',
  'addToRun',
  'skippedMissingRequired',
  'transfer',
  // WI-186: the Testiny import's links phase.
  'requirementsLinked',
  'defectsLinked',
  'commentsImported',
  'usersCreated',
  // WI-187: the Testiny import's plans and milestones phases.
  'plansImported',
  'milestonesImported',
  // WI-174: the Testiny import's history phase.
  'historyVersions',
  // WI-185: the Testiny import's attachments phase (files stored, files left out with a warning).
  'attachmentsDone',
  'attachmentsSkipped',
  'imagesLinked',
  // WI-116: a CSV import builds hidden (the dialog's note) and, failed for good, keeps nothing (its failed screen).
  'hiddenUntilDone',
  'discarded',
] as const

/**
 * Lists the result screens show, sent only once the job has finished (`errors` and `testErrors` cut to
 * {@link BULK_JOB_READ_ERROR_CAP}). BUG-437: an `automation_ingest` job's summary (VF-40, WI-158a), as the request
 * would have answered it: the run, source, format, tests, cases, results and per-test errors.
 */
export const BULK_JOB_FINISHED_PROGRESS_KEYS = [
  'foldersCreated',
  'skipped',
  'errors',
  'run',
  'source',
  'format',
  'tests',
  'cases',
  'results',
  'testErrors',
] as const

/** The finished lists cut to {@link BULK_JOB_READ_ERROR_CAP}. */
const CAPPED_PROGRESS_KEYS = new Set<string>(['errors', 'testErrors'])

/** `errorCount` stays the true total, so the dialog says how many more there are. */
export const BULK_JOB_READ_ERROR_CAP = 1000

type PublicProgressKey = (typeof BULK_JOB_PROGRESS_KEYS)[number] | (typeof BULK_JOB_FINISHED_PROGRESS_KEYS)[number]

export function publicBulkJobProgress(
  progress: BulkJobProgress | null,
  status: BulkJobView['status'],
): Record<string, unknown> | null {
  if (!progress) return null
  const source = progress as Record<string, unknown>
  const finished = status === 'succeeded' || status === 'failed'
  const keys: readonly PublicProgressKey[] = finished
    ? [...BULK_JOB_PROGRESS_KEYS, ...BULK_JOB_FINISHED_PROGRESS_KEYS]
    : BULK_JOB_PROGRESS_KEYS
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (source[key] === undefined) continue
    out[key] = CAPPED_PROGRESS_KEYS.has(key) && Array.isArray(source[key])
      ? (source[key] as unknown[]).slice(0, BULK_JOB_READ_ERROR_CAP)
      : source[key]
  }
  return out
}

export function publicBulkJob(job: BulkJobView) {
  return {
    id: job.id,
    jobType: job.jobType,
    status: job.status,
    ready: job.ready,
    resultEntityId: job.resultEntityId,
    lastError: job.lastError,
    progressPayload: publicBulkJobProgress(job.progressPayload, job.status),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    createdAt: job.createdAt,
    importId: job.importId,
    totalRows: job.totalRows,
    rollbackScope: job.rollbackScope,
    reportId: job.reportId ?? null,
  }
}
