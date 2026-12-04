/**
 * Shared per-id loop for Recycle Bin bulk purge and restore.
 * Reuses the existing single-entity service functions and their permission
 * checks. Permission failures fail the whole request; per-item recycle/not-found
 * errors are collected so the client can report a partial result. Any other
 * error stops the loop with a partial result (WI-45): the items already done
 * stay in `succeeded`, the failing one is UNEXPECTED_ERROR and the rest
 * NOT_ATTEMPTED, so a struggling database isn't hit by the remaining calls.
 */
import { purgeCaseNow, purgeFolderNow, restoreCase, restoreFolder, TestCaseServiceError } from '@testlane/db/services/test-case'
import { PlanBuildingError, purgePlanNow, restorePlan, TestPlanServiceError } from '@testlane/db/services/test-plan'
import { purgeRunNow, restoreRun, RunUpdateError } from '@testlane/db/services/test-run'
import {
  isTruePurgeEnabled,
  RecycleBinServiceError,
  type PurgeResult,
  type RecycleBinEntityType,
} from '@testlane/db/services/recycle-bin'
import { InsufficientPermissionsError } from '@testlane/db/rbac/assert-min-role'
import { JobInProgressError } from '@testlane/db/bulk-jobs/job-guard'

export const RECYCLE_BIN_BULK_MAX_IDS = 1000

export type RecycleBinBulkEntityType = RecycleBinEntityType

export interface RecycleBinBulkItemFailure {
  entityId: string
  code: string
  message: string
}

export interface RecycleBinBulkResult {
  entityType: RecycleBinBulkEntityType
  succeeded: string[]
  failed: RecycleBinBulkItemFailure[]
  /** Purge only: the purged rows are gone (G7; cases and runs only with ALLOW_TRUE_PURGE). */
  deleted: boolean
  /** G7 (D-a): large runs queued as run_purge jobs; their ids are in `succeeded` too. */
  jobs: { entityId: string; jobId: string }[]
  /** Restore only (BUG-495): runs the automation retention job had moved, pinned on restore; in `succeeded` too. */
  pinned: string[]
}

function itemFailure(err: unknown): { code: string; message: string } | null {
  if (err instanceof InsufficientPermissionsError) return null
  if (err instanceof RecycleBinServiceError) return { code: err.code, message: err.message }
  if (err instanceof TestCaseServiceError) return { code: err.code, message: err.message }
  if (err instanceof TestPlanServiceError) return { code: err.code, message: err.message }
  // F1/FU-1: a plan its job is still building (never listed in the bin, but an id can still be sent).
  if (err instanceof PlanBuildingError) return { code: err.code, message: err.message }
  if (err instanceof RunUpdateError) return { code: err.code, message: err.message }
  // BUG-227: a folder a background job still works on is skipped, with the reason.
  if (err instanceof JobInProgressError) return { code: err.code, message: err.message }
  return null
}

async function runOne(
  entityType: RecycleBinBulkEntityType,
  actorId: string,
  projectId: string,
  entityId: string,
  action: 'purge' | 'restore',
): Promise<{ purged: PurgeResult | null; pinned: boolean }> {
  const done = { purged: null, pinned: false }
  switch (entityType) {
    case 'folder':
      if (action === 'purge') return { purged: await purgeFolderNow(actorId, projectId, entityId), pinned: false }
      await restoreFolder({ actorId, projectId, folderId: entityId })
      return done
    case 'test_case':
      if (action === 'purge') return { purged: await purgeCaseNow(actorId, projectId, entityId), pinned: false }
      await restoreCase({ actorId, projectId, caseId: entityId })
      return done
    case 'test_run': {
      if (action === 'purge') return { purged: await purgeRunNow(actorId, projectId, entityId), pinned: false }
      const restored = await restoreRun({ actorId, projectId, runId: entityId })
      return { purged: null, pinned: restored.pinnedOnRestore }
    }
    case 'test_plan':
      if (action === 'purge') return { purged: await purgePlanNow(actorId, projectId, entityId), pinned: false }
      await restorePlan({ actorId, projectId, planId: entityId })
      return done
  }
}

export async function runRecycleBinBulk(input: {
  actorId: string
  projectId: string
  entityType: RecycleBinBulkEntityType
  entityIds: string[]
  action: 'purge' | 'restore'
}): Promise<RecycleBinBulkResult> {
  const succeeded: string[] = []
  const failed: RecycleBinBulkItemFailure[] = []
  const purged: PurgeResult[] = []
  const jobs: { entityId: string; jobId: string }[] = []
  const pinned: string[] = []

  for (const [index, entityId] of input.entityIds.entries()) {
    try {
      const { purged: result, pinned: pinnedOnRestore } = await runOne(
        input.entityType,
        input.actorId,
        input.projectId,
        entityId,
        input.action,
      )
      if (result) purged.push(result)
      if (result?.jobId) jobs.push({ entityId, jobId: result.jobId })
      if (pinnedOnRestore) pinned.push(entityId)
      succeeded.push(entityId)
    } catch (err) {
      if (err instanceof InsufficientPermissionsError) throw err
      const failure = itemFailure(err)
      if (failure) {
        failed.push({ entityId, code: failure.code, message: failure.message })
        continue
      }
      console.error('[testlane] recycle bin bulk item failed', {
        action: input.action,
        entityType: input.entityType,
        entityId,
        error: err instanceof Error ? err.message : String(err),
      })
      failed.push({ entityId, code: 'UNEXPECTED_ERROR', message: 'Something went wrong with this item; it was not changed.' })
      for (const rest of input.entityIds.slice(index + 1)) {
        failed.push({ entityId: rest, code: 'NOT_ATTEMPTED', message: 'Not attempted after an earlier error.' })
      }
      break
    }
  }

  const deleted =
    input.action === 'purge' &&
    (purged.length > 0
      ? purged.every((r) => r.deleted)
      : input.entityType === 'folder' || input.entityType === 'test_plan' || isTruePurgeEnabled())
  return { entityType: input.entityType, succeeded, failed, deleted, jobs, pinned }
}
