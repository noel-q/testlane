/**
 * F1/FU-1: the states a background job puts a test plan in, and the checks every plan action runs against them
 * (testlane-shared.mdc §1: work a job is still doing refuses every action).
 *
 * - Building: a plan created with BULK_JOB_SYNC_THRESHOLD cases or more is written hidden (BUILDING_PLAN) and a
 *   `plan_set_cases` job with `building: true` writes its cases, then shows it. While building it is in no list,
 *   the Archived view or the Recycle Bin, and every read and write answers 409 PLAN_BUILDING. The marker alone
 *   decides (bulk_jobs rows are purged after 14 days, so a building plan whose job row is gone stays hidden).
 * - Held: while a queued or running `plan_set_cases` job changes a plan's cases, or (BUG-473) while a Testiny import
 *   that created the plan, or its rollback, is queued or running, writes to the plan and run or schedule creation from
 *   it answer 409 JOB_IN_PROGRESS; reads stay open. A job passes only its own hold (`exceptJobId`): a plan_set_cases
 *   job on this plan passes the plan-job hold (plan jobs don't refuse each other), and an import or rollback passes the
 *   hold it places itself, never another job's.
 *
 * Imports nothing from the services, so TestPlanService, TestRunService and ScheduledRunService can all use it.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import { bulkJobs } from '../../schema'
import { db } from '../index'
import { ACTIVE_JOB_STATUSES, findImportHolder, JobInProgressError } from '../bulk-jobs/job-guard'
import { jsonText } from '../bulk-jobs/json-fields'

/**
 * A plan while its job builds it: archived and in the recycle bin (written with `recycledAt` set beside this
 * constant) with no one who recycled it. A person's recycle always sets `recycledBy`.
 */
export const BUILDING_PLAN = { status: 'archived' as const, recycledBy: null, statusBeforeRecycle: null }

export function isBuildingPlan(row: { status: string; recycledAt: Date | null; recycledBy: string | null }): boolean {
  return row.status === 'archived' && row.recycledAt !== null && row.recycledBy === null
}

/** The same test in SQL, for lists that must leave building plans out. */
export function buildingPlanSql(table: {
  status: unknown
  recycledAt: unknown
  recycledBy: unknown
}) {
  return sql`(${table.status} = 'archived' AND ${table.recycledAt} IS NOT NULL AND ${table.recycledBy} IS NULL)`
}

export const PLAN_BUILDING_MESSAGE = 'This plan is still being created. Try again when its job finishes.'

export class PlanBuildingError extends Error {
  readonly code = 'PLAN_BUILDING' as const
  constructor(message: string = PLAN_BUILDING_MESSAGE) {
    super(message)
    this.name = 'PlanBuildingError'
  }
}

/**
 * Throws PlanBuildingError when the plan is still being built. `exceptJobId`: the building job's own calls pass
 * (only a plan_set_cases job on this plan qualifies).
 */
export async function assertPlanNotBuilding(
  plan: { id: string; status: string; recycledAt: Date | null; recycledBy: string | null },
  opts: { exceptJobId?: string } = {},
): Promise<void> {
  if (!isBuildingPlan(plan)) return
  if (await isPlanJobOn(plan.id, opts.exceptJobId)) return
  throw new PlanBuildingError()
}

/**
 * Whether `jobId` is a plan_set_cases job on this plan, whatever its status (a failed job's undo still passes): the
 * one test for "a plan job's own call", used by the building check and the plan-job hold.
 */
async function isPlanJobOn(planId: string, jobId: string | undefined): Promise<boolean> {
  if (!jobId) return false
  const [own] = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.id, jobId),
        eq(bulkJobs.jobType, 'plan_set_cases'),
        sql`${jsonText(bulkJobs.payload, '$.planId')} = ${planId}`,
      ),
    )
    .limit(1)
  return Boolean(own)
}

/**
 * The queued or running plan_set_cases job building this plan, or null: an import re-send of a building plan
 * answers with it. Reads the job's light columns and one JSON path only.
 */
export async function findPlanBuildJob(
  planId: string,
): Promise<{ id: string; status: 'queued' | 'running'; actorId: string | null } | null> {
  const [row] = await db
    .select({ id: bulkJobs.id, status: bulkJobs.status, actorId: bulkJobs.actorId })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.jobType, 'plan_set_cases'),
        inArray(bulkJobs.status, ['queued', 'running']),
        sql`${jsonText(bulkJobs.payload, '$.planId')} = ${planId}`,
        sql`${jsonText(bulkJobs.payload, '$.building')} = 'true'`,
      ),
    )
    .limit(1)
  return row ? { id: row.id, status: row.status as 'queued' | 'running', actorId: row.actorId } : null
}

/**
 * Throws JobInProgressError while a job holds this plan, checking two holds in turn:
 * - the plan-job hold: a queued or running plan_set_cases job changes the plan's cases. Skipped only when
 *   `exceptJobId` is a plan_set_cases job on this plan (plan jobs don't refuse each other);
 * - the import hold (BUG-473): a queued or running Testiny import that created the plan, or its rollback
 *   (`findImportHolder`). `exceptJobId` drops only that one job from the holders.
 * Run after assertPlanNotBuilding, so a building plan answers PLAN_BUILDING. Reads one JSON path per job, never a whole
 * payload (a `caseIds` payload carries up to 125,000 ids). Check-then-act isn't atomic (as job-guard.ts says): a job
 * queued between the check and the write is accepted.
 */
export async function assertPlanNotHeld(planId: string, opts: { exceptJobId?: string } = {}): Promise<void> {
  if (!(await isPlanJobOn(planId, opts.exceptJobId))) await assertNoPlanJobOn(planId)
  if (await findImportHolder({ kind: 'plan', entityId: planId, exceptJobId: opts.exceptJobId })) throw new JobInProgressError()
}

async function assertNoPlanJobOn(planId: string): Promise<void> {
  const [row] = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.jobType, 'plan_set_cases'),
        inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
        sql`${jsonText(bulkJobs.payload, '$.planId')} = ${planId}`,
      ),
    )
    .limit(1)
  if (row) throw new JobInProgressError()
}

/**
 * Both checks in their order: building first (PLAN_BUILDING), then held (JOB_IN_PROGRESS), always both. A plan job's
 * own call (`exceptJobId` a plan_set_cases job on this plan) passes the building check and the plan-job hold: that
 * hold keeps people out while jobs work, it doesn't order plan jobs among themselves (a drain marks every job it
 * claims `running` before it runs the first, so two jobs on one plan would otherwise refuse each other until both
 * failed). The import hold drops only `exceptJobId` itself (BUG-473): no job passes another job's hold.
 */
export async function assertPlanWritable(
  plan: { id: string; status: string; recycledAt: Date | null; recycledBy: string | null },
  opts: { exceptJobId?: string } = {},
): Promise<void> {
  await assertPlanNotBuilding(plan, opts)
  await assertPlanNotHeld(plan.id, opts)
}
