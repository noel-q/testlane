/**
 * ScheduledRunService — CRUD and server-side firing for scheduled_runs
 * (mvp-completion task-02; firing WI-39).
 *
 * Firing runs on the server: fireDueScheduledRuns() claims each due slot with
 * one conditional UPDATE (next_fire_at must still hold the value it read), so
 * a second caller finds nothing to fire, then creates the run as the
 * schedule's creator. The scheduler tick (`scheduled-runs.fire`) calls it every
 * minute; POST …/scheduled-runs/fire-due claims in the request and spawns after
 * the response. Setting a schedule needs `testRuns` `create` as well, since a
 * schedule is a run created later (Riley, 2026-10-05).
 */

import { and, asc, eq, getTableColumns, lte, sql } from 'drizzle-orm'
import { projects, scheduledRuns, testPlans, users, type NewScheduledRun } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { assertPermission } from '../src/rbac/assert-min-role'
import { projectOrgUsers } from '../src/rbac/project-org-users'
import {
  nextScheduleSlot,
  slotDateLabel,
  type ScheduleCadence,
} from '../src/scheduler/schedule-slots'
import { parseUtcDateTime } from '../src/scheduler/db-time'
import { assertPlanWritable } from '../src/plans/plan-guard'
import { createId } from '../src/utils/id'
import { appendSpawnedRunRef, recordScheduleFireFailed, type ScheduleFireTrigger } from '../src/scheduler/spawn-bookkeeping'
import { recordAudit } from './AuditService'
import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob, kickDrainBulkJobs } from './BulkJobService'
import { persistResolvedPlanCases } from './TestPlanService'
import { countCreateRunCases, createRun } from './TestRunService'

export type { ScheduleCadence } from '../src/scheduler/schedule-slots'

export interface ScheduledRunIO {
  id: string
  projectId: string
  testPlanId: string | null
  name: string
  cadence: ScheduleCadence
  nextFireAt: Date
  lastFiredAt: Date | null
  defaultAssignee: string | null
  defaultAssigneeName: string | null
  active: boolean
  spawnedRunIds: string[]
  createdBy: string | null
  createdAt: Date
}

export type ScheduledRunServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'PLAN_NOT_FOUND'
  | 'SCHEDULE_NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_ASSIGNEES'
  | 'TRANSACTION_FAILED'

export class ScheduledRunServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ScheduledRunServiceErrorCode,
  ) {
    super(message)
    this.name = 'ScheduledRunServiceError'
  }
}

function toIO(
  row: typeof scheduledRuns.$inferSelect,
  defaultAssigneeName: string | null = null,
): ScheduledRunIO {
  return {
    id: row.id,
    projectId: row.projectId,
    testPlanId: row.testPlanId,
    name: row.name,
    cadence: row.cadence as ScheduleCadence,
    nextFireAt: row.nextFireAt,
    lastFiredAt: row.lastFiredAt,
    defaultAssignee: row.defaultAssignee,
    defaultAssigneeName,
    active: row.active,
    spawnedRunIds: (row.spawnedRunIds as string[]) ?? [],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
}

async function scheduleRowToIO(row: typeof scheduledRuns.$inferSelect): Promise<ScheduledRunIO> {
  if (!row.defaultAssignee) return toIO(row, null)
  const [userRow] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, row.defaultAssignee))
    .limit(1)
  return toIO(row, userRow?.name ?? null)
}

async function assertProjectExists(projectId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new ScheduledRunServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

export async function listScheduledRuns(
  actorId: string,
  projectId: string,
): Promise<ScheduledRunIO[]> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'scheduledRuns', 'view')

  const rows = await db
    .select({
      schedule: scheduledRuns,
      defaultAssigneeName: users.name,
    })
    .from(scheduledRuns)
    .leftJoin(users, eq(users.id, scheduledRuns.defaultAssignee))
    .where(eq(scheduledRuns.projectId, projectId))
    .orderBy(asc(scheduledRuns.nextFireAt))

  return rows.map(({ schedule, defaultAssigneeName }) => toIO(schedule, defaultAssigneeName))
}

export async function createScheduledRun(input: {
  actorId: string
  projectId: string
  testPlanId?: string | null
  name: string
  cadence: ScheduleCadence
  nextFireAt: Date
  defaultAssignee?: string | null
  active?: boolean
}): Promise<ScheduledRunIO> {
  const { actorId, projectId, testPlanId, name, cadence, nextFireAt, defaultAssignee } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'scheduledRuns', 'edit')
  // The server later creates the run as this actor (WI-39).
  await assertPermission(actorId, projectId, 'testRuns', 'create')
  if (defaultAssignee) await assertScheduleAssigneeInOrg(projectId, defaultAssignee)

  if (testPlanId) {
    const [plan] = await db
      .select({ id: testPlans.id, status: testPlans.status, recycledAt: testPlans.recycledAt, recycledBy: testPlans.recycledBy })
      .from(testPlans)
      .where(and(eq(testPlans.id, testPlanId), eq(testPlans.projectId, projectId)))
      .limit(1)
    if (!plan) {
      throw new ScheduledRunServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
    }
    // F1/FU-1: no schedule on a plan still being built or held by a plan job.
    await assertPlanWritable(plan)
  }

  const id = createId()
  const row: NewScheduledRun = {
    id,
    projectId,
    testPlanId: testPlanId ?? null,
    name,
    cadence,
    nextFireAt,
    defaultAssignee: defaultAssignee ?? null,
    active: input.active ?? true,
    spawnedRunIds: [],
    createdBy: actorId,
  }

  try {
    await db.transaction(async (tx) => {
      await tx.insert(scheduledRuns).values(row)
      await recordAudit(
        {
          projectId,
          entityType: 'scheduled_run',
          entityId: id,
          action: 'schedule.created',
          actorId,
          newValue: { name, cadence, testPlanId: testPlanId ?? null },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[ScheduledRunService] create failed', { projectId, error: message })
    throw new ScheduledRunServiceError(`Schedule create failed: ${message}`, 'TRANSACTION_FAILED')
  }

  const [created] = await db
    .select()
    .from(scheduledRuns)
    .where(eq(scheduledRuns.id, id))
    .limit(1)
  return scheduleRowToIO(created!)
}

/**
 * BUG-552: a schedule's default assignee becomes its runs' assignee, so it follows the run rule
 * (WI-109): an active user of the project's organisation, or a Super Admin. Else 400
 * INVALID_ASSIGNEES, before anything is written.
 */
async function assertScheduleAssigneeInOrg(projectId: string, userId: string): Promise<void> {
  const valid = await projectOrgUsers(projectId, [userId], { activeOnly: true })
  if (valid.length === 0) {
    throw new ScheduledRunServiceError(`Invalid or inactive assignees: ${userId}`, 'INVALID_ASSIGNEES')
  }
}

/** F1/FU-1: a schedule's plan, when it has one, must not be still being built or held by a plan job. */
async function assertSchedulePlanFree(projectId: string, testPlanId: string | null): Promise<void> {
  if (!testPlanId) return
  const [plan] = await db
    .select({ id: testPlans.id, status: testPlans.status, recycledAt: testPlans.recycledAt, recycledBy: testPlans.recycledBy })
    .from(testPlans)
    .where(and(eq(testPlans.id, testPlanId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (plan) await assertPlanWritable(plan)
}

export async function updateScheduledRun(input: {
  actorId: string
  projectId: string
  scheduleId: string
  patch: Partial<{
    name: string
    cadence: ScheduleCadence
    nextFireAt: Date
    defaultAssignee: string | null
    active: boolean
  }>
}): Promise<ScheduledRunIO> {
  const { actorId, projectId, scheduleId, patch } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'scheduledRuns', 'edit')
  await assertPermission(actorId, projectId, 'testRuns', 'create')

  const [existing] = await db
    .select()
    .from(scheduledRuns)
    .where(and(eq(scheduledRuns.id, scheduleId), eq(scheduledRuns.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new ScheduledRunServiceError('Schedule not found.', 'SCHEDULE_NOT_FOUND')
  }
  await assertSchedulePlanFree(projectId, existing.testPlanId)
  // BUG-552: only a newly chosen assignee is checked, so a schedule whose assignee has since left
  // still saves its other fields; `null` clears without a lookup.
  if ('defaultAssignee' in patch && patch.defaultAssignee != null && patch.defaultAssignee !== existing.defaultAssignee) {
    await assertScheduleAssigneeInOrg(projectId, patch.defaultAssignee)
  }

  await db
    .update(scheduledRuns)
    .set(patch)
    .where(eq(scheduledRuns.id, scheduleId))

  await recordAudit({
    projectId,
    entityType: 'scheduled_run',
    entityId: scheduleId,
    action: 'schedule.updated',
    actorId,
    newValue: patch,
  })

  const [updated] = await db
    .select()
    .from(scheduledRuns)
    .where(eq(scheduledRuns.id, scheduleId))
    .limit(1)
  return scheduleRowToIO(updated!)
}

export async function deleteScheduledRun(input: {
  actorId: string
  projectId: string
  scheduleId: string
}): Promise<void> {
  const { actorId, projectId, scheduleId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'scheduledRuns', 'edit')

  const [existing] = await db
    .select({ id: scheduledRuns.id })
    .from(scheduledRuns)
    .where(and(eq(scheduledRuns.id, scheduleId), eq(scheduledRuns.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new ScheduledRunServiceError('Schedule not found.', 'SCHEDULE_NOT_FOUND')
  }

  await db.delete(scheduledRuns).where(eq(scheduledRuns.id, scheduleId))

  await recordAudit({
    projectId,
    entityType: 'scheduled_run',
    entityId: scheduleId,
    action: 'schedule.deleted',
    actorId,
  })
}


// ---------------------------------------------------------------------------
// Server-side firing (WI-39)
// ---------------------------------------------------------------------------

export type { ScheduleFireTrigger }

/** A due slot this caller claimed; spawn it with spawnClaimedScheduledRun(). */
export interface ClaimedScheduledRun {
  scheduleId: string
  projectId: string
  testPlanId: string | null
  createdBy: string | null
  name: string
  defaultAssignee: string | null
  /** The due time that was claimed (names the run). */
  slot: Date
  /** next_fire_at after the claim; null when a `once` schedule deactivated. */
  nextFireAt: Date | null
}

export interface FireDueScheduledRunsResult {
  claimed: number
  fired: number
  failed: number
}

async function databaseNow(): Promise<Date> {
  const result = (await db.execute(sql`SELECT UTC_TIMESTAMP() AS now`)) as unknown as [
    Array<{ now: Date | string }>,
  ]
  return parseUtcDateTime(result[0][0]!.now)!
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

/**
 * Claim every due slot (active, next_fire_at <= now), oldest first, up to
 * `limit`. Each claim is one conditional UPDATE that moves next_fire_at on
 * only if it still holds the value read, so of two callers only one claims a
 * slot. A schedule with no plan or no creator can never fire: its claim also
 * deactivates it. Uses the database's UTC clock unless `now` is given. A
 * schedule of a project that isn't active (archived or being deleted, WI-102)
 * is skipped and keeps its next_fire_at, so it fires again once restored.
 */
export async function claimDueScheduledRuns(input: {
  projectId?: string
  now?: Date
  limit?: number
} = {}): Promise<ClaimedScheduledRun[]> {
  const now = input.now ?? (await databaseNow())
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)

  const due = await db
    .select(getTableColumns(scheduledRuns))
    .from(scheduledRuns)
    .innerJoin(projects, eq(projects.id, scheduledRuns.projectId))
    .where(
      and(
        eq(scheduledRuns.active, true),
        eq(projects.status, 'active'),
        lte(scheduledRuns.nextFireAt, now),
        ...(input.projectId ? [eq(scheduledRuns.projectId, input.projectId)] : []),
      ),
    )
    .orderBy(asc(scheduledRuns.nextFireAt))
    .limit(limit)

  const claimed: ClaimedScheduledRun[] = []
  for (const row of due) {
    const cadence = row.cadence as ScheduleCadence
    const next = nextScheduleSlot(row.nextFireAt, cadence, now)
    const canNeverFire = !row.testPlanId || !row.createdBy
    const result = await db
      .update(scheduledRuns)
      .set({
        nextFireAt: next ?? row.nextFireAt,
        lastFiredAt: now,
        active: next !== null && !canNeverFire,
      })
      .where(
        and(
          eq(scheduledRuns.id, row.id),
          eq(scheduledRuns.active, true),
          // The exact Date read above, so precision can't break the match.
          eq(scheduledRuns.nextFireAt, row.nextFireAt),
        ),
      )
    if (affectedRows(result) !== 1) continue
    claimed.push({
      scheduleId: row.id,
      projectId: row.projectId,
      testPlanId: row.testPlanId,
      createdBy: row.createdBy,
      name: row.name,
      defaultAssignee: row.defaultAssignee,
      slot: row.nextFireAt,
      nextFireAt: next,
    })
  }
  return claimed
}

async function recordFireFailed(
  claim: ClaimedScheduledRun,
  trigger: ScheduleFireTrigger,
  reason: string,
): Promise<void> {
  await recordScheduleFireFailed({
    projectId: claim.projectId,
    scheduleId: claim.scheduleId,
    actorId: claim.createdBy,
    reason,
    slot: claim.slot,
    nextFireAt: claim.nextFireAt,
    trigger,
  })
}

/** The default assignee only while that user is active; otherwise none. */
async function activeAssigneeIds(claim: ClaimedScheduledRun): Promise<string[]> {
  if (!claim.defaultAssignee) return []
  const [user] = await db
    .select({ isActive: users.isActive })
    .from(users)
    .where(eq(users.id, claim.defaultAssignee))
    .limit(1)
  if (user?.isActive) return [claim.defaultAssignee]
  logger.warn('[ScheduledRunService] default assignee inactive; creating the run unassigned', {
    scheduleId: claim.scheduleId,
  })
  return []
}

/**
 * Create the run for one claimed slot, as the schedule's creator (their
 * permissions apply). A failure is logged and audited as
 * `schedule.fire_failed`; the claim stays, so the slot is not retried until
 * its next one. Never throws.
 */
export async function spawnClaimedScheduledRun(
  claim: ClaimedScheduledRun,
  trigger: ScheduleFireTrigger,
): Promise<boolean> {
  try {
    if (!claim.testPlanId) {
      await recordFireFailed(claim, trigger, 'The schedule has no test plan (it was deleted).')
      return false
    }
    if (!claim.createdBy) {
      await recordFireFailed(claim, trigger, 'The schedule has no creator to create the run as.')
      return false
    }

    await persistResolvedPlanCases(claim.createdBy, claim.projectId, claim.testPlanId)
    const runInput = {
      projectId: claim.projectId,
      testPlanId: claim.testPlanId,
      name: `${claim.name} — ${slotDateLabel(claim.slot)}`,
      description: `Created by scheduled run "${claim.name}".`,
      assigneeIds: await activeAssigneeIds(claim),
    }

    // F1/FU-1: a plan of BULK_JOB_SYNC_THRESHOLD cases or more is built the way Create run builds a large run: hidden,
    // by a run_create job owned by the schedule's creator, which a crash retries and a final failure discards. The
    // drain finishes the bookkeeping (spawned_run_ids on success, schedule.fire_failed on a final failure).
    const caseCount = await countCreateRunCases(runInput)
    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      const job = await enqueueBulkJob({
        projectId: claim.projectId,
        actorId: claim.createdBy,
        jobType: 'run_create',
        payload: {
          ...runInput,
          scheduledRun: { scheduleId: claim.scheduleId, slot: claim.slot, nextFireAt: claim.nextFireAt, trigger },
        },
      })
      await recordAudit({
        projectId: claim.projectId,
        entityType: 'scheduled_run',
        entityId: claim.scheduleId,
        action: 'schedule.fired',
        actorId: claim.createdBy,
        newValue: { jobId: job.id, nextFireAt: claim.nextFireAt, trigger },
      })
      // As the scheduler's own drain job does; the tick's drain picks it up within a minute otherwise.
      void kickDrainBulkJobs()
      return true
    }

    const run = await createRun({ ...runInput, createdBy: claim.createdBy })

    await appendSpawnedRunRef(claim.scheduleId, run.runRef)
    await recordAudit({
      projectId: claim.projectId,
      entityType: 'scheduled_run',
      entityId: claim.scheduleId,
      action: 'schedule.fired',
      actorId: claim.createdBy,
      newValue: { spawnedRunRef: run.runRef, nextFireAt: claim.nextFireAt, trigger },
    })
    return true
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    try {
      await recordFireFailed(claim, trigger, message.slice(0, 500))
    } catch (auditErr) {
      logger.error('[ScheduledRunService] could not record fire failure', {
        scheduleId: claim.scheduleId,
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      })
    }
    return false
  }
}

/** Claim and fire every due schedule (one project, or all). The scheduler tick's job. */
export async function fireDueScheduledRuns(input: {
  projectId?: string
  now?: Date
  limit?: number
  trigger?: ScheduleFireTrigger
} = {}): Promise<FireDueScheduledRunsResult> {
  const claims = await claimDueScheduledRuns(input)
  let fired = 0
  for (const claim of claims) {
    if (await spawnClaimedScheduledRun(claim, input.trigger ?? 'scheduler')) fired += 1
  }
  return { claimed: claims.length, fired, failed: claims.length - fired }
}

/** Browser path: claim one project's due slots as a session actor. */
export async function claimDueScheduledRunsForActor(input: {
  actorId: string
  projectId: string
}): Promise<ClaimedScheduledRun[]> {
  await assertProjectExists(input.projectId)
  await assertPermission(input.actorId, input.projectId, 'scheduledRuns', 'edit')
  return claimDueScheduledRuns({ projectId: input.projectId })
}
