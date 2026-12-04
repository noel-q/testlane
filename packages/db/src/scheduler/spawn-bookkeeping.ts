/**
 * F1/FU-1: a schedule's bookkeeping for the run it fired, shared by ScheduledRunService (a small fire, built in the
 * request or tick) and the bulk-job drain (a large fire, built by a `run_create` job). It imports only the database,
 * the schema and the audit writer, so the drain never imports ScheduledRunService (which imports the drain).
 */

import { sql } from 'drizzle-orm'
import { db } from '../index'
import { logger } from '../logger'
import { recordAudit } from '../../services/AuditService'

export type ScheduleFireTrigger = 'scheduler' | 'browser'

/**
 * What a `run_create` job fired by a schedule carries (`payload.scheduledRun`), so the drain can finish the
 * schedule's bookkeeping. Stripped from the payload before it reaches `createRun`.
 */
export interface ScheduledRunJobRef {
  scheduleId: string
  /** The claimed slot (ISO string once stored in the payload). */
  slot: Date | string
  /** next_fire_at after the claim; null when a `once` schedule deactivated. */
  nextFireAt: Date | string | null
  trigger: ScheduleFireTrigger
}

/**
 * Add the fired run's ref to the schedule's `spawned_run_ids`. Idempotent: a ref already there is not added again,
 * so a job retried after its run finished doesn't list it twice.
 */
export async function appendSpawnedRunRef(scheduleId: string, runRef: string): Promise<void> {
  await db.execute(sql`
    UPDATE scheduled_runs
       SET spawned_run_ids = JSON_ARRAY_APPEND(COALESCE(spawned_run_ids, JSON_ARRAY()), '$', ${runRef})
     WHERE id = ${scheduleId}
       AND NOT JSON_CONTAINS(COALESCE(spawned_run_ids, JSON_ARRAY()), JSON_QUOTE(${runRef}))
  `)
}

/** The `schedule.fire_failed` audit row (and its log line) for one claimed slot. */
export async function recordScheduleFireFailed(input: {
  projectId: string
  scheduleId: string
  actorId: string | null
  reason: string
  slot: Date | string
  nextFireAt: Date | string | null
  trigger: ScheduleFireTrigger
}): Promise<void> {
  logger.error('[ScheduledRunService] scheduled run did not fire', {
    scheduleId: input.scheduleId,
    projectId: input.projectId,
    trigger: input.trigger,
    reason: input.reason,
  })
  await recordAudit({
    projectId: input.projectId,
    entityType: 'scheduled_run',
    entityId: input.scheduleId,
    action: 'schedule.fire_failed',
    actorId: input.actorId,
    newValue: { reason: input.reason, slot: input.slot, nextFireAt: input.nextFireAt, trigger: input.trigger },
  })
}
