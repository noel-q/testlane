import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

export type BulkJobStatus = 'queued' | 'running' | 'succeeded' | 'failed'

export type BulkJobProgress = {
  phase?: string
  processed?: number
  total?: number
  created?: number
  errorCount?: number
  recycledCaseCount?: number
  recycledFolderCount?: number
  /** import_rollback: custom fields the import created, removed (WI-03); deleted + unassigned. */
  removedFieldCount?: number
  /** import_rollback (BUG-354): fields this import created whose definition was deleted. */
  deletedFieldCount?: number
  /** import_rollback (BUG-354): fields only taken off the project; kept, as other projects or cases use them. */
  unassignedFieldCount?: number
  /** import_rollback (BUG-466 part 2): the Testiny import's created test plans sent to the Recycle Bin. */
  recycledPlanCount?: number
  /** import_rollback (BUG-466 part 2): the import's created milestones, requirements and defects deleted. */
  deletedMilestoneCount?: number
  deletedRequirementCount?: number
  deletedDefectCount?: number
  /** import_rollback (BUG-466 part 2): created plans, milestones, requirements and defects kept as still in use. */
  keptCreatedCount?: number
  message?: string
  errors?: Array<{
    row: number
    message: string
    title?: string
    folder?: string
    externalId?: string
  }>
  /** Sent once the job has finished, like `errors` (cut to 1,000; `errorCount` is the true total) and `skipped` (BUG-338). */
  foldersCreated?: string[]
  /** BUG-338: created ids stay on the server; a failed import with `created > 0` offers rollback (WI-41). */
  createdCaseIds?: never
  createdFolderIds?: never
  /** import_run from Testiny (WI-141): cases an earlier import of the same project had, rewritten. */
  updated?: number
  /** import_run from Testiny (WI-141): warnings, also rows in `errors`; the result screen counts them apart. */
  warningCount?: number
  /** import_run from Testiny (WI-174): case versions written from Testiny's edit history. */
  historyVersions?: number
  /** import_run from Testiny (WI-187): test plans the import brought; the result screen counts them (BUG-566). */
  plansImported?: number
  /** import_run from Testiny (WI-187): milestones the import brought; the result screen counts them (BUG-566). */
  milestonesImported?: number
  fallbackRowCount?: number
  totalSteps?: number
  /** bulk_cases: cases the action changed, and what it left alone (BUG-166). */
  changedCount?: number
  skipped?: Array<{ reason: string; count: number; sampleCaseRefs: string[] }>
  /** bulk_add_to_run (large-project-pickers task-02): what the add did, across retries. */
  addedCount?: number
  alreadyPresentCount?: number
  skippedMissingRequired?: { count: number; refs: string[] }
  skippedUnavailable?: number
  /** SN-17 transfers: fields dropped, assignees cleared, attachments, folders, cases left Unfiled. */
  transfer?: import('./case-client').CaseTransferSummary
  /** WI-116: a CSV import_run builds its cases hidden and shows them when it completes (never a Testiny import). */
  hiddenUntilDone?: boolean
  /** WI-116: a CSV import_run that failed for good kept nothing (`created` is 0); no rollback is offered. */
  discarded?: boolean
}

export type BulkJobView = {
  id: string
  jobType: string
  status: BulkJobStatus
  ready: boolean
  resultEntityId: string | null
  lastError: string | null
  progressPayload: BulkJobProgress | null
  startedAt: string | null
  finishedAt: string | null
  createdAt: string
  importId?: string | null
  totalRows?: number | null
  rollbackScope?: 'cases' | 'cases_and_folders' | null
  /** BUG-338: a finished import's Import history report, when this reader may download it (org admin). */
  reportId?: string | null
}

export type QueuedBulkJob = {
  jobId: string
  status: 'queued'
  caseCount?: number
}

export function isQueuedBulkJob(value: unknown): value is QueuedBulkJob {
  return (
    typeof value === 'object' &&
    value !== null &&
    'jobId' in value &&
    'status' in value &&
    (value as QueuedBulkJob).status === 'queued' &&
    typeof (value as QueuedBulkJob).jobId === 'string'
  )
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export async function fetchBulkJob(jobId: string): Promise<BulkJobView> {
  return parseResponse<BulkJobView>(
    await testlaneFetch(`/api/bulk-jobs/${jobId}`, { credentials: 'same-origin' }),
  )
}

export async function fetchActiveImportJob(): Promise<BulkJobView | null> {
  return parseResponse<BulkJobView | null>(
    await testlaneFetch('/api/bulk-jobs/active?jobType=import', { credentials: 'same-origin' }),
  )
}

export async function awaitQueuedBulkJob(
  data: unknown,
  options?: {
    intervalMs?: number
    onProgress?: (job: BulkJobView) => void
    signal?: AbortSignal
  },
): Promise<BulkJobView | null> {
  if (!isQueuedBulkJob(data)) return null
  const job = await pollBulkJob(data.jobId, options)
  if (job.status !== 'succeeded') {
    throw new TestlaneApiError('JOB_FAILED', job.lastError ?? 'Bulk job failed.')
  }
  return job
}

export async function pollBulkJob(
  jobId: string,
  options?: {
    intervalMs?: number
    onProgress?: (job: BulkJobView) => void
    signal?: AbortSignal
  },
): Promise<BulkJobView> {
  const intervalMs = options?.intervalMs ?? 2500
  for (;;) {
    if (options?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const job = await fetchBulkJob(jobId)
    options?.onProgress?.(job)
    if (job.status === 'succeeded' || job.status === 'failed') return job
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, intervalMs)
      options?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(new DOMException('Aborted', 'AbortError'))
        },
        { once: true },
      )
    })
  }
}

/** One row of a job list (F8, F12): light columns only, never the payload. */
export type BulkJobListItem = {
  id: string
  projectId: string
  projectKey: string
  projectName: string
  /** BUG-255: the project's org slug. */
  orgSlug: string
  jobType: string
  action: string | null
  label: string
  status: BulkJobStatus
  processed: number | null
  total: number | null
  errorCount: number | null
  message: string | null
  lastError: string | null
  attempts: number
  entityKey: string | null
  /** BUG-231: copy, move and rollback jobs: the project and folder their Open link goes to. */
  resultProjectKey: string | null
  resultFolderId: string | null
  resultEntityId: string | null
  actorId: string | null
  actorName: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export type BulkJobList = {
  items: BulkJobListItem[]
  activeCount: number
  /** WI-122: with `includeTotal`, the filtered total (null when the count ran out of time) and whether it is the cap. */
  total?: number | null
  totalCapped?: boolean
}

export type BulkJobListState = 'active' | 'finished' | 'all'

function listQuery(params: Record<string, string | number | null | undefined>): string {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') qs.set(key, String(value))
  }
  const s = qs.toString()
  return s ? `?${s}` : ''
}

export async function fetchMyBulkJobs(
  opts: { state?: BulkJobListState; limit?: number; before?: string | null } = {},
): Promise<BulkJobList> {
  return parseResponse<BulkJobList>(
    await testlaneFetch(`/api/bulk-jobs${listQuery(opts)}`, { credentials: 'same-origin' }),
  )
}

/** F12: Admin → Background Jobs, every job in the organisation (org admins only). */
export async function fetchAdminBulkJobs(
  opts: {
    projectId?: string | null
    state?: BulkJobListState
    status?: BulkJobStatus | null
    jobType?: string | null
    limit?: number
    before?: string | null
    /** WI-122: page 1 asks for the filtered total. */
    includeTotal?: boolean
  } = {},
): Promise<BulkJobList> {
  const { includeTotal, ...rest } = opts
  return parseResponse<BulkJobList>(
    await testlaneFetch(`/api/admin/bulk-jobs${listQuery({ ...rest, includeTotal: includeTotal ? '1' : undefined })}`, {
      credentials: 'same-origin',
    }),
  )
}
