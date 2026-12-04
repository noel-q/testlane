/**
 * ProjectDeleteService — a holder of Delete projects deletes an archived project (WI-102, task-03;
 * WI-140: the permission, held only by Super Admin and Administrator roles).
 *
 * Behind `ALLOW_PROJECT_DELETE` (exactly `true`; off by default, so it ships dark). From a
 * browser session only, the actor types the project's key; under the project row's
 * lock the project turns `deleting` and a `project_delete` job is queued in the same
 * transaction. `deleting` is hidden and refused everywhere (`queryActorAccess` grants only
 * `active`), so nothing writes to it while the job runs.
 *
 * The job runs ProjectDeleteEngine in `any` mode, pass after time-boxed pass, with a
 * heartbeat and its progress (and resume point) in `progress_payload`. Its last pass deletes
 * the project row inside phase D's transaction and, in the same transaction, writes the
 * org-level `project.deleted` audit row and the project-less success notification; the job's
 * own row then goes with the project (`bulk_jobs.project_id` cascades). A pass that throws is
 * retried as any job; a refusal a retry can't change ends it at once (TerminalJobError). A job
 * that fails for good puts the project back to `archived` with what is left
 * (`restoreArchivedAfterFailedDeleteOf`, in both of the drain's terminal paths) and writes
 * `project.delete_failed`; starting again resumes from what is left.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { bulkJobs, notifications, projects, type BulkJob } from '../schema'
import { db } from '../src/index'
import { TerminalJobError } from '../src/bulk-jobs/terminal-error'
import { passBudgetMs } from '../src/import/import-delete-rules'
import { logger } from '../src/logger'
import { getActorOrgAccess, getEffectiveOrgPermissions, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { hasPermission } from '../src/rbac/permissions'
import { invalidateProjectAccess } from '../src/rbac/request-scope'
import { createId } from '../src/utils/id'
import { isBulkJobStopping } from '../src/bulk-jobs/stop'
import { recordAudit } from './AuditService'
import { enqueueBulkJob } from './BulkJobService'
import {
  FAILED_KEYS_KEPT,
  ProjectDeleteError,
  addCounts,
  assertDeletable,
  assertNoRunningJobs,
  remainingCounts,
  runProjectDeletePass,
} from './ProjectDeleteEngine'

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
/** The jobs panel's progress line for each engine phase. */
const PHASE_TEXT: Record<string, string> = {
  objects: 'Removing files',
  content: 'Removing test content',
  audit: 'Removing audit history',
}
/** Phase D found new files (none expected while deleting): start phase A again, at most this often. */
const MAX_RESTARTS = 3
/**
 * BUG-318: passes one dispatch runs (restarts included) before the job gives the drain back
 * and requeues itself without using an attempt. A pass works at most 45 s, so about 4½ minutes.
 */
export const PROJECT_DELETE_PASSES_PER_DISPATCH = 6

/**
 * Single source of truth for the delete opt-in (D1), read by the start route and the
 * availability route, so the control and the server never disagree. Keep it absent
 * from any environment without automated database backups (G2).
 */
export function isProjectDeleteAllowed(): boolean {
  return process.env.ALLOW_PROJECT_DELETE === 'true'
}

export type ProjectDeleteServiceErrorCode =
  | 'PROJECT_DELETE_DISABLED'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'PROJECT_NOT_FOUND'
  | 'PROJECT_NOT_ARCHIVED'
  | 'CONFIRM_KEY_MISMATCH'

export class ProjectDeleteServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ProjectDeleteServiceErrorCode,
  ) {
    super(message)
    this.name = 'ProjectDeleteServiceError'
  }
}

/**
 * The job's payload. `cloneJobId` (BUG-563): set when the job removes a large clone that failed (`queueCloneRemoval`,
 * ProjectCloneService); a removal that fails then puts the half-built project back to `building`, never `archived`.
 */
export type ProjectDeletePayload = { projectId: string; name: string; slug: string; actorId: string; cloneJobId?: string }

/** What the job has done so far, in `progress_payload.projectDelete`. */
export type ProjectDeleteProgress = {
  passes: number
  s3Cursor: string
  s3Done: boolean
  counts: Record<string, number>
  s3ObjectsDeleted: number
  s3ObjectsRechecked: number
  s3Failures: number
  s3FailedKeys: string[]
  auditRowsDeleted: number
  restarts: number
}

const disabled = () => new ProjectDeleteServiceError('Not found.', 'PROJECT_DELETE_DISABLED')
const notFound = () => new ProjectDeleteServiceError('Project not found.', 'PROJECT_NOT_FOUND')

/**
 * WI-140: Delete projects (`projects.delete`) on the actor's organisation role, held only by
 * Super Admin and Administrator roles (as `import.write` is). Never a project role: the project
 * is archived and refuses project-scoped access. The flag is checked separately.
 */
export async function hasProjectDelete(actorId: string): Promise<boolean> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) return false
  const permissions = await getEffectiveOrgPermissions(actorId)
  return permissions !== null && hasPermission(permissions, 'projects', 'delete')
}

/** D1: off unless the environment opts in; the same 404 for everyone. */
export function assertProjectDeleteAllowed(): void {
  if (!isProjectDeleteAllowed()) throw disabled()
}

/**
 * `DELETE /api/projects/{projectId}`: flag, Delete projects (WI-140) in the effective org, archived,
 * the typed key, then under the row lock: still archived, no queued or running job, then
 * `deleting`, `project.delete_started` and the job, together. Returns the job id.
 */
export async function startProjectDelete(input: {
  actorId: string
  projectId: string
  confirmKey: string
}): Promise<{ jobId: string }> {
  assertProjectDeleteAllowed()
  const actor = await getActorOrgAccess(input.actorId)
  if (!actor?.isActive || !(await hasProjectDelete(input.actorId))) {
    throw new ProjectDeleteServiceError("You don't have permission to delete projects.", 'INSUFFICIENT_PERMISSIONS')
  }
  if (!ULID_RE.test(input.projectId)) throw notFound()
  const [project] = await db.select().from(projects).where(eq(projects.id, input.projectId)).limit(1)
  // Another org's project (the effective org, WI-109), or one already being deleted: not found.
  if (!project || project.orgId !== actor.orgId || project.status === 'deleting') throw notFound()
  if (project.status !== 'archived') {
    throw new ProjectDeleteServiceError('Archive the project before deleting it.', 'PROJECT_NOT_ARCHIVED')
  }
  if (input.confirmKey.trim().toLowerCase() !== project.slug.toLowerCase()) {
    throw new ProjectDeleteServiceError("The key you typed doesn't match this project's key.", 'CONFIRM_KEY_MISMATCH')
  }
  // D6: BUG-258's held cases and storage for keyed files, before anything changes.
  await assertDeletable(project.id)
  const jobId = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.id, project.id))
      .for('update')
      .limit(1)
    if (!locked || locked.status === 'deleting') throw notFound()
    if (locked.status !== 'archived') {
      throw new ProjectDeleteServiceError('Archive the project before deleting it.', 'PROJECT_NOT_ARCHIVED')
    }
    await assertNoRunningJobs(project.id, tx)
    await tx.update(projects).set({ status: 'deleting' }).where(eq(projects.id, project.id))
    await recordAudit(
      {
        orgId: project.orgId,
        projectId: null,
        entityType: 'project',
        entityId: project.id,
        action: 'project.delete_started',
        actorId: input.actorId,
        metadata: { name: project.name, slug: project.slug },
      },
      tx,
    )
    const payload: ProjectDeletePayload = { projectId: project.id, name: project.name, slug: project.slug, actorId: input.actorId }
    const job = await enqueueBulkJob({ projectId: project.id, actorId: input.actorId, jobType: 'project_delete', payload }, tx)
    return job.id
  })
  // Answers cached while it was archived are already refusals; drop them anyway, as for archive.
  invalidateProjectAccess(project.id)
  logger.info('[project-delete] started', { projectId: project.id, jobId, actorId: input.actorId })
  return { jobId }
}

function readProgress(row: BulkJob): ProjectDeleteProgress {
  const saved = (row.progressPayload as { projectDelete?: ProjectDeleteProgress } | null)?.projectDelete
  return (
    saved ?? {
      passes: 0,
      s3Cursor: '',
      s3Done: false,
      counts: {},
      s3ObjectsDeleted: 0,
      s3ObjectsRechecked: 0,
      s3Failures: 0,
      s3FailedKeys: [],
      auditRowsDeleted: 0,
      restarts: 0,
    }
  )
}

function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((n, v) => n + v, 0)
}

/**
 * The `project_delete` job (dispatchJob). Passes until the engine's phase D commits, which
 * removes this job's row with the project. Refusals end the job at once (TerminalJobError).
 */
export async function runProjectDeleteJob(row: BulkJob, lastBeat: { at: number }) {
  const payload = row.payload as ProjectDeletePayload
  const [project] = await db.select().from(projects).where(eq(projects.id, row.projectId)).limit(1)
  if (!project) throw new TerminalJobError('The project is already gone.')
  if (project.status !== 'deleting') throw new TerminalJobError(`The project is ${project.status}, not being deleted.`)
  const progress = readProgress(row)
  const budget = passBudgetMs(process.env.PROJECT_DELETE_PASS_MS ?? process.env.IMPORT_DELETE_PASS_MS)
  const writeProgress = async (phase: string) => {
    const remaining = await remainingCounts(project.id, progress.s3Cursor, progress.s3Done)
    const processed = sumCounts(progress.counts) + progress.s3ObjectsDeleted + progress.auditRowsDeleted
    lastBeat.at = Date.now()
    await db
      .update(bulkJobs)
      .set({
        progressPayload: {
          phase,
          processed,
          total: processed + remaining.s3Objects + remaining.testCases + remaining.testRunCases + remaining.auditRows,
          message: PHASE_TEXT[phase] ?? phase,
          projectDelete: progress,
        },
        lockedAt: new Date(),
      })
      .where(eq(bulkJobs.id, row.id))
  }
  const refusal = (err: unknown): never => {
    if (err instanceof ProjectDeleteError) throw new TerminalJobError(err.message)
    throw err
  }

  let turns = 0
  for (;;) {
    turns += 1
    // D6 inside the job, before phase A of every pass: held cases, storage.
    await assertDeletable(project.id).catch(refusal)
    const passNo = progress.passes + 1
    let result
    try {
      result = await runProjectDeletePass({
        mode: 'any',
        project,
        deadlineMs: Date.now() + budget,
        pass: passNo,
        resume: { s3Cursor: progress.s3Cursor, s3Done: progress.s3Done },
        logTag: '[project-delete]',
        refuseUnderLock: async (tx) => {
          const [locked] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, project.id)).limit(1)
          if (locked?.status !== 'deleting') {
            throw new ProjectDeleteError('The project is no longer being deleted.', 'PROJECT_CHANGED_DURING_DELETE')
          }
          await assertNoRunningJobs(project.id, tx, { exceptJobId: row.id })
        },
        finish: async (tx, done) => {
          const meta = done.meta
          const counts = { ...progress.counts }
          addCounts(counts, meta.counts)
          await recordAudit(
            {
              orgId: project.orgId,
              projectId: null,
              entityType: 'project',
              entityId: project.id,
              action: 'project.deleted',
              actorId: payload.actorId,
              metadata: {
                name: project.name,
                key: project.slug.toUpperCase(),
                counts,
                auditRowsDeleted: progress.auditRowsDeleted + meta.auditRowsDeleted + done.auditRowsDeletedInD,
                s3ObjectsDeleted: progress.s3ObjectsDeleted + meta.s3Deleted,
                s3ObjectsRechecked: progress.s3ObjectsRechecked + (meta.s3Rechecked ?? 0),
                s3Failures: progress.s3Failures + meta.s3Failures,
                s3FailedKeys: progress.s3FailedKeys.concat(meta.s3FailedKeys).slice(0, FAILED_KEYS_KEPT),
                customFieldDefinitions: done.customFieldDefinitions,
                passes: passNo,
                jobId: row.id,
              },
            },
            tx,
          )
          // Project-less, so it outlives the project's cascade; bulkJobId keeps it the job's one notification.
          await tx.insert(notifications).values({
            id: createId(),
            userId: payload.actorId,
            projectId: null,
            type: 'job_succeeded',
            title: `Project ${project.name} deleted`.slice(0, 255),
            bulkJobId: row.id,
            payload: { jobId: row.id, jobType: 'project_delete', projectKey: project.slug.toUpperCase() },
          })
        },
      })
    } catch (err) {
      // New files appeared before phase D (a pre-signed upload finishing): go round phase A again.
      if (err instanceof ProjectDeleteError && err.code === 'PROJECT_CHANGED_DURING_DELETE' && progress.restarts < MAX_RESTARTS) {
        const [still] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, project.id)).limit(1)
        if (still?.status === 'deleting') {
          progress.restarts += 1
          progress.s3Done = false
          progress.s3Cursor = ''
          continue
        }
      }
      // A storage failure (StorageDeleteFailedError) is not a refusal: it is rethrown for the drain to retry.
      // This pass's cursor was never saved (progress is written only after a pass returns), so the next
      // attempt starts phase A where the last good pass left it and reaches the failed files again.
      return refusal(err)
    }
    const meta = result.meta
    progress.passes = passNo
    progress.s3Cursor = meta.s3Cursor
    progress.s3Done = meta.s3Done
    addCounts(progress.counts, meta.counts)
    progress.s3ObjectsDeleted += meta.s3Deleted
    progress.s3ObjectsRechecked += meta.s3Rechecked ?? 0
    progress.s3Failures += meta.s3Failures
    progress.s3FailedKeys = progress.s3FailedKeys.concat(meta.s3FailedKeys).slice(0, FAILED_KEYS_KEPT)
    progress.auditRowsDeleted += meta.auditRowsDeleted
    if (result.done) {
      logger.info('[project-delete] project deleted', { projectId: project.id, jobId: row.id, passes: passNo })
      return { phase: 'done', processed: sumCounts(progress.counts) + progress.s3ObjectsDeleted + progress.auditRowsDeleted }
    }
    // The heartbeat: every pass writes its progress and renews its lease.
    await writeProgress(meta.phase)
    // BUG-318: give the drain back after a bounded slice, only once this pass's progress is saved.
    // BUG-339: or at once, once the server is stopping.
    if (turns >= PROJECT_DELETE_PASSES_PER_DISPATCH || isBulkJobStopping()) {
      return {
        phase: meta.phase,
        processed: sumCounts(progress.counts) + progress.s3ObjectsDeleted + progress.auditRowsDeleted,
        continueLater: true as const,
      }
    }
  }
}

type FailedDeleteJob = { id: string; payload: unknown; lastError: string | null; progress: unknown }

/**
 * Puts one `deleting` project back to `archived` and writes `project.delete_failed`, in one
 * transaction with the project row locked first. `recovered` (BUG-319): the drain found it
 * `deleting` with no live delete job; then the check that no `project_delete` job is queued or
 * running is re-run under the lock, and the row says `recovered: true`. Returns whether it acted.
 * BUG-563: a failed clone's removal (its payload has `cloneJobId`) puts it back to `building` instead: hidden from
 * every list and held, as while it was built; `retryFailedCloneRemovals` tries the removal again a day later. Its audit
 * row says `reason: 'clone_failed'` with the clone job's id.
 */
async function restoreDeletingProject(projectId: string, job: FailedDeleteJob | null, recovered: boolean): Promise<boolean> {
  const acted = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ orgId: projects.orgId, status: projects.status, name: projects.name, slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update')
      .limit(1)
    if (project?.status !== 'deleting') return false
    if (recovered) {
      const [live] = await tx
        .select({ id: bulkJobs.id })
        .from(bulkJobs)
        .where(
          and(
            eq(bulkJobs.projectId, projectId),
            eq(bulkJobs.jobType, 'project_delete'),
            inArray(bulkJobs.status, ['queued', 'running']),
          ),
        )
        .limit(1)
      // A queued job is a delete between slices (BUG-318), never stuck.
      if (live) return false
    }
    const payload = job?.payload as ProjectDeletePayload | undefined
    const cloneJobId = typeof payload?.cloneJobId === 'string' ? payload.cloneJobId : null
    await tx
      .update(projects)
      .set({ status: cloneJobId ? 'building' : 'archived' })
      .where(eq(projects.id, projectId))
    const done = (job?.progress as { projectDelete?: ProjectDeleteProgress } | null | undefined)?.projectDelete
    await recordAudit(
      {
        orgId: project.orgId,
        projectId: null,
        entityType: 'project',
        entityId: projectId,
        action: 'project.delete_failed',
        actorId: payload?.actorId ?? null,
        metadata: {
          name: payload?.name ?? project.name,
          key: (payload?.slug ?? project.slug).toUpperCase(),
          jobId: job?.id ?? null,
          error: job?.lastError ?? null,
          passes: done?.passes ?? 0,
          counts: done?.counts ?? {},
          s3ObjectsDeleted: done?.s3ObjectsDeleted ?? 0,
          ...(recovered ? { recovered: true } : {}),
          ...(cloneJobId ? { reason: 'clone_failed', cloneJobId } : {}),
        },
      },
      tx,
    )
    return true
  })
  if (acted) invalidateProjectAccess(projectId)
  return acted
}

/**
 * Both terminal paths of the drain (its catch and the lease sweep): a `project_delete` job
 * that failed for good puts its project back to `archived` with what is left (a failed clone's
 * removal: back to `building`, hidden, BUG-563), and writes `project.delete_failed`. A project
 * already gone (its job row went with it) is left alone.
 */
export async function restoreArchivedAfterFailedDeleteOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  const rows = await db
    .select({ id: bulkJobs.id, projectId: bulkJobs.projectId, payload: bulkJobs.payload, lastError: bulkJobs.lastError, progress: bulkJobs.progressPayload })
    .from(bulkJobs)
    .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'project_delete'), eq(bulkJobs.status, 'failed')))
  for (const job of rows) {
    try {
      if (await restoreDeletingProject(job.projectId, job, false)) {
        logger.warn('[project-delete] failed for good; project back to archived (a failed clone: back to building)', {
          projectId: job.projectId,
          jobId: job.id,
        })
      }
    } catch (err) {
      logger.error('[project-delete] restoring archived after a failure failed', {
        jobId: job.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/**
 * BUG-319: every drain, before it claims, puts back to `archived` (a failed clone's removal: to
 * `building`, BUG-563) any project left `deleting` with no `project_delete` job queued or running (a stop between failing its job and restoring
 * it, or a restore that threw). Safe because startProjectDelete sets `deleting` and queues the
 * job in one transaction, and phase D deletes the project with its job row. Same audit row as a
 * failed delete, with `recovered: true`. Never throws: logs and carries on, like the other hooks.
 */
export async function recoverStuckProjectDeletes(): Promise<number> {
  let recovered = 0
  try {
    const stuck = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.status, 'deleting'),
          sql`NOT EXISTS (
            SELECT 1 FROM bulk_jobs bj
             WHERE bj.project_id = ${projects.id}
               AND bj.job_type = 'project_delete'
               AND bj.status IN ('queued', 'running')
          )`,
        ),
      )
    for (const { id } of stuck) {
      try {
        const [job] = await db
          .select({ id: bulkJobs.id, payload: bulkJobs.payload, lastError: bulkJobs.lastError, progress: bulkJobs.progressPayload })
          .from(bulkJobs)
          .where(and(eq(bulkJobs.projectId, id), eq(bulkJobs.jobType, 'project_delete')))
          .orderBy(desc(bulkJobs.id))
          .limit(1)
        if (await restoreDeletingProject(id, job ?? null, true)) {
          recovered += 1
          logger.warn('[project-delete] recovered a project stuck in deleting; back to archived', { projectId: id, jobId: job?.id ?? null })
        }
      } catch (err) {
        logger.error('[project-delete] recovering a project stuck in deleting failed', {
          projectId: id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  } catch (err) {
    logger.error('[project-delete] looking for projects stuck in deleting failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return recovered
}
