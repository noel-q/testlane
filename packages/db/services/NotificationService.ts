/**
 * NotificationService.ts (F8)
 *
 * Server-kept notifications with read state per row. The server writes one
 * when a background job finishes for good (succeeded, or failed with no retry
 * left) and when a server export is ready. A write must never fail the work it
 * reports on: callers use the *Safe / notify* functions, which log and carry on,
 * the way recordImportReportSafe does for import reports.
 */

import { and, count, desc, eq, isNotNull, isNull, lt, sql, type SQL } from 'drizzle-orm'
import {
  bulkJobs,
  notifications,
  organisations,
  projects,
  testPlans,
  testRuns,
  type NotificationPayload,
  type NotificationType,
} from '../schema'
import { jsonNumber, jsonText } from '../src/bulk-jobs/json-fields'
import { bulkActionWord } from '../src/bulk-jobs/labels'
import { jobResultTarget } from '../src/bulk-jobs/result-link'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { createId } from '../src/utils/id'

export type { NotificationPayload, NotificationType } from '../schema'

export const NOTIFICATION_RETENTION_DAYS = 90
const ERROR_SNIPPET_CHARS = 300

export type NotificationServiceErrorCode = 'NOTIFICATION_NOT_FOUND'

export class NotificationServiceError extends Error {
  constructor(
    message: string,
    public readonly code: NotificationServiceErrorCode,
  ) {
    super(message)
    this.name = 'NotificationServiceError'
  }
}

export type CreateNotificationInput = {
  userId: string
  projectId?: string | null
  type: NotificationType
  title: string
  bulkJobId?: string | null
  payload?: NotificationPayload
}

export type NotificationListState = 'unread' | 'read' | 'all'

export type NotificationView = {
  id: string
  type: NotificationType
  title: string
  projectId: string | null
  projectKey: string | null
  /** BUG-255: the slug of the project's org (null when the project is gone), so a Super Admin's link can switch org. */
  orgSlug: string | null
  /** BUG-256: that org's name, for "Open in <org>" on another org's export. */
  orgName: string | null
  bulkJobId: string | null
  payload: NotificationPayload
  readAt: Date | null
  createdAt: Date
}

export type NotificationList = {
  items: NotificationView[]
  unreadCount: number
  readCount: number
}

/**
 * Insert one notification, then drop that user's rows older than the
 * retention window. A second row for the same bulk_job_id is ignored by the
 * unique index (no-op upsert), so a drain retry or a race can't duplicate it.
 */
export async function createNotification(input: CreateNotificationInput): Promise<void> {
  await db
    .insert(notifications)
    .values({
      id: createId(),
      userId: input.userId,
      projectId: input.projectId ?? null,
      type: input.type,
      title: input.title.slice(0, 255),
      bulkJobId: input.bulkJobId ?? null,
      payload: input.payload ?? {},
    })
    .onDuplicateKeyUpdate({ set: { id: sql`id` } })

  await db
    .delete(notifications)
    .where(
      and(
        eq(notifications.userId, input.userId),
        lt(notifications.createdAt, sql`(NOW() - INTERVAL ${sql.raw(String(NOTIFICATION_RETENTION_DAYS))} DAY)`),
      ),
    )
}

export async function createNotificationSafe(input: CreateNotificationInput): Promise<void> {
  try {
    await createNotification(input)
  } catch (err) {
    logger.error('notifications: write failed', {
      userId: input.userId,
      projectId: input.projectId ?? null,
      type: input.type,
      bulkJobId: input.bulkJobId ?? null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Light columns of one job: never payload or progress_payload whole. */
async function loadFinishedJob(jobId: string) {
  const [job] = await db
    .select({
      id: bulkJobs.id,
      projectId: bulkJobs.projectId,
      actorId: bulkJobs.actorId,
      jobType: bulkJobs.jobType,
      status: bulkJobs.status,
      resultEntityId: bulkJobs.resultEntityId,
      lastError: sql<string | null>`LEFT(${bulkJobs.lastError}, ${ERROR_SNIPPET_CHARS})`,
      action: jsonText(bulkJobs.payload, '$.action'),
      payloadRunId: jsonText(bulkJobs.payload, '$.runId'),
      payloadPlanId: jsonText(bulkJobs.payload, '$.planId'),
      planBuilding: jsonText(bulkJobs.payload, '$.building'),
      payloadRunRef: jsonText(bulkJobs.payload, '$.runRef'),
      payloadName: jsonText(bulkJobs.payload, '$.name'),
      payloadSourceName: jsonText(bulkJobs.payload, '$.sourceName'),
      processed: jsonNumber(bulkJobs.progressPayload, '$.processed'),
      changed: jsonNumber(bulkJobs.progressPayload, '$.changedCount'),
      total: jsonNumber(bulkJobs.progressPayload, '$.total'),
      errorCount: jsonNumber(bulkJobs.progressPayload, '$.errorCount'),
      created: jsonNumber(bulkJobs.progressPayload, '$.created'),
      message: jsonText(bulkJobs.progressPayload, '$.message'),
      targetProjectId: jsonText(bulkJobs.payload, '$.targetProjectId'),
      payloadFolderId: jsonText(bulkJobs.payload, '$.folderId'),
      topFolderId: jsonText(bulkJobs.progressPayload, '$.transfer.topFolderId'),
      projectKey: projects.slug,
    })
    .from(bulkJobs)
    .innerJoin(projects, eq(projects.id, bulkJobs.projectId))
    .where(eq(bulkJobs.id, jobId))
    .limit(1)
  return job ?? null
}

type FinishedJob = NonNullable<Awaited<ReturnType<typeof loadFinishedJob>>>

/** Run ref for run_create / run_duplicate (the new run), bulk_add_to_run and automation_ingest (its run). */
function jobRunId(job: Pick<FinishedJob, 'jobType' | 'resultEntityId' | 'payloadRunId'>): string | null {
  if (job.jobType === 'run_create' || job.jobType === 'run_duplicate' || job.jobType === 'automation_ingest') return job.resultEntityId
  if (job.jobType === 'bulk_add_to_run') return job.payloadRunId
  return null
}

/** BUG-231: a copy, move or rollback job's Open link: the result project's key and folder. */
async function resolveResultLink(job: FinishedJob): Promise<{ resultProjectKey: string; resultFolderId?: string } | null> {
  const target = jobResultTarget(job)
  if (!target) return null
  let key = job.projectKey
  if (target.projectId !== job.projectId) {
    const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, target.projectId)).limit(1)
    if (!project) return null
    key = project.slug
  }
  return { resultProjectKey: key.toUpperCase(), ...(target.folderId ? { resultFolderId: target.folderId } : {}) }
}

async function resolveEntityKey(job: FinishedJob): Promise<string | null> {
  // G7: a purged run is gone, so its ref comes from the job payload, never a lookup.
  if (job.jobType === 'run_purge') return job.payloadRunRef
  const runId = jobRunId(job)
  if (runId) {
    const [run] = await db.select({ ref: testRuns.runRef }).from(testRuns).where(eq(testRuns.id, runId)).limit(1)
    return run?.ref ?? null
  }
  if (job.jobType === 'plan_set_cases' && job.payloadPlanId) {
    const [plan] = await db
      .select({ ref: testPlans.planRef })
      .from(testPlans)
      .where(eq(testPlans.id, job.payloadPlanId))
      .limit(1)
    return plan?.ref ?? null
  }
  return null
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`
}

export function bulkJobNotificationTitle(job: {
  jobType: string
  status: 'succeeded' | 'failed'
  action?: string | null
  entityKey?: string | null
  processed?: number | null
  created?: number | null
  errorCount?: number | null
  /** project_delete (WI-102): the project's name, from the job payload. */
  projectName?: string | null
  /** F1/FU-1: a plan_set_cases job that built a new plan. */
  building?: boolean
  /** project_clone (BUG-274): the source project's name, from the job payload. */
  sourceName?: string | null
}): string {
  const ok = job.status === 'succeeded'
  const ref = job.entityKey ?? null
  switch (job.jobType) {
    case 'import_run': {
      if (!ok) return 'Import failed'
      const errors = job.errorCount ?? 0
      if (errors > 0) return `Import finished: ${plural(errors, 'row needs', 'rows need')} attention`
      return `Import complete: ${plural(job.created ?? job.processed ?? 0, 'case', 'cases')}`
    }
    case 'import_rollback':
      return ok ? 'Import rolled back' : 'Import rollback failed'
    case 'run_create':
    case 'run_duplicate':
      if (!ok) return 'Test run creation failed'
      return ref ? `Test run ${ref} created` : 'Test run created'
    case 'plan_set_cases':
      if (job.building) {
        if (!ok) return 'Plan creation failed'
        return ref ? `Plan ${ref} created` : 'Plan created'
      }
      if (!ok) return 'Plan update failed'
      return ref ? `Plan ${ref} cases updated` : 'Plan cases updated'
    case 'bulk_cases': {
      const word = bulkActionWord(job.action) ?? 'update'
      return ok
        ? `Bulk ${word} finished: ${plural(job.processed ?? 0, 'case', 'cases')}`
        : `Bulk ${word} failed`
    }
    case 'bulk_add_to_run':
      return ok ? `Cases added to ${ref ?? 'the run'}` : `Adding cases to ${ref ?? 'the run'} failed`
    case 'automation_ingest': {
      // VF-40: processed is the results written; a failed job keeps its run with what it wrote (D6).
      if (!ok) return ref ? `Recording automated results in ${ref} failed` : 'Recording automated results failed'
      const errors = job.errorCount ?? 0
      const recorded = `${plural(job.processed ?? 0, 'automated result', 'automated results')} recorded${ref ? ` in ${ref}` : ''}`
      return errors > 0 ? `${recorded}; ${plural(errors, 'test', 'tests')} not recorded` : recorded
    }
    case 'run_purge':
      if (!ok) return ref ? `Purging test run ${ref} failed` : 'Purging test run failed'
      return ref ? `Test run ${ref} permanently deleted` : 'Test run permanently deleted'
    case 'project_clone':
      // BUG-274: projectName is the new project's (payload.name).
      return ok ? `Project ${job.projectName ?? 'copy'} cloned` : `Clone of ${job.sourceName ?? 'the project'} failed`
    case 'project_delete': {
      // The success notification is written by the job itself (the job row goes with the project).
      const name = job.projectName ?? 'the project'
      return ok ? `Project ${name} deleted` : `Deleting project ${name} failed`
    }
    default:
      return ok ? 'Background job finished' : 'Background job failed'
  }
}

/**
 * Write the one notification for a job that just finished for good. Never
 * throws: the drain loop calls it between jobs.
 */
export async function notifyBulkJobFinished(jobId: string): Promise<void> {
  try {
    const job = await loadFinishedJob(jobId)
    if (!job || !job.actorId) return
    if (job.status !== 'succeeded' && job.status !== 'failed') return
    // PRJA-4345: a milestone report's runner writes its own notification (ready, failed; none for a Stop).
    if (job.jobType === 'milestone_report') return
    const entityKey = await resolveEntityKey(job)
    const succeeded = job.status === 'succeeded'
    const resultLink = succeeded ? await resolveResultLink(job) : null
    const payload: NotificationPayload = {
      jobId: job.id,
      jobType: job.jobType,
      projectKey: job.projectKey.toUpperCase(),
      ...(job.action ? { action: job.action } : {}),
      ...(entityKey ? { entityKey } : {}),
      ...(resultLink ?? {}),
      ...(job.processed !== null ? { processed: job.processed } : {}),
      ...(job.total !== null ? { total: job.total } : {}),
      ...(job.errorCount !== null ? { errorCount: job.errorCount } : {}),
      ...(!succeeded && job.lastError ? { error: job.lastError } : {}),
    }
    await createNotificationSafe({
      userId: job.actorId,
      projectId: job.projectId,
      type: succeeded ? 'job_succeeded' : 'job_failed',
      title: bulkJobNotificationTitle({
        jobType: job.jobType,
        status: job.status,
        action: job.action,
        entityKey,
        // A bulk_cases job's changedCount is what the action changed (a Delete keeps cases with run results).
        processed: job.changed ?? job.processed,
        created: job.created,
        errorCount: job.errorCount,
        projectName: job.payloadName,
        building: job.planBuilding === 'true',
        sourceName: job.payloadSourceName,
      }),
      bulkJobId: job.id,
      payload,
    })
  } catch (err) {
    logger.error('notifications: job notification failed', {
      jobId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Record a ready server export. Never throws. */
export async function notifyExportReady(input: {
  actorId: string
  projectId: string
  fileName: string
  artifactId: string
}): Promise<void> {
  try {
    const [project] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1)
    await createNotificationSafe({
      userId: input.actorId,
      projectId: input.projectId,
      type: 'export_ready',
      title: `Export ready: ${input.fileName}`,
      payload: {
        fileName: input.fileName,
        artifactId: input.artifactId,
        ...(project ? { projectKey: project.slug.toUpperCase() } : {}),
      },
    })
  } catch (err) {
    logger.error('notifications: export notification failed', {
      projectId: input.projectId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

function stateCondition(state: NotificationListState): SQL | undefined {
  if (state === 'unread') return isNull(notifications.readAt)
  if (state === 'read') return isNotNull(notifications.readAt)
  return undefined
}

async function countFor(actorId: string, state: 'unread' | 'read'): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(notifications)
    .where(and(eq(notifications.userId, actorId), stateCondition(state)))
  return Number(row?.n ?? 0)
}

/** The actor's own notifications, newest first, keyset-paged on id. */
export async function listNotifications(input: {
  actorId: string
  state?: NotificationListState
  limit?: number
  before?: string | null
}): Promise<NotificationList> {
  const state = input.state ?? 'all'
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
  const rows = await db
    .select({
      id: notifications.id,
      type: notifications.type,
      title: notifications.title,
      projectId: notifications.projectId,
      projectSlug: projects.slug,
      orgSlug: organisations.slug,
      orgName: organisations.name,
      bulkJobId: notifications.bulkJobId,
      payload: notifications.payload,
      readAt: notifications.readAt,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .leftJoin(projects, eq(projects.id, notifications.projectId))
    .leftJoin(organisations, eq(organisations.id, projects.orgId))
    .where(
      and(
        eq(notifications.userId, input.actorId),
        stateCondition(state),
        input.before ? lt(notifications.id, input.before) : undefined,
      ),
    )
    .orderBy(desc(notifications.id))
    .limit(limit)

  const [unreadCount, readCount] = await Promise.all([
    countFor(input.actorId, 'unread'),
    countFor(input.actorId, 'read'),
  ])

  return {
    items: rows.map(({ projectSlug, ...row }) => ({
      ...row,
      projectKey: projectSlug ? projectSlug.toUpperCase() : (row.payload?.projectKey ?? null),
      payload: row.payload ?? {},
    })),
    unreadCount,
    readCount,
  }
}

export async function markNotificationRead(actorId: string, notificationId: string): Promise<void> {
  const [row] = await db
    .select({ id: notifications.id, readAt: notifications.readAt })
    .from(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, actorId)))
    .limit(1)
  if (!row) {
    throw new NotificationServiceError('Notification not found.', 'NOTIFICATION_NOT_FOUND')
  }
  if (row.readAt) return
  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.id, notificationId), isNull(notifications.readAt)))
}

/** Mark every unread notification of the actor's read; returns how many changed. */
export async function markAllNotificationsRead(actorId: string): Promise<number> {
  const result = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, actorId), isNull(notifications.readAt)))
  return affectedRows(result)
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) {
    const header = result[0] as { affectedRows?: number } | undefined
    return header?.affectedRows ?? 0
  }
  if (typeof result === 'object' && result !== null && 'affectedRows' in result) {
    return (result as { affectedRows: number }).affectedRows ?? 0
  }
  return 0
}

/** For the drain sweeps: notify each job a set-based UPDATE just failed. Never throws. */
export async function notifyBulkJobsFinished(jobIds: string[]): Promise<void> {
  for (const id of jobIds) await notifyBulkJobFinished(id)
}
