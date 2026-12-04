/**
 * Scheduler tick (WI-08, WI-09, WI-10): claim the jobs that are due, then run
 * each claimed job and record how it finished.
 *
 * POST /api/scheduler/tick calls claimDueJobs(), answers 202, and runs each
 * claimed job in its own after() callback. The claim is one conditional
 * UPDATE per job on the database's UTC clock, so two ticks (or two ECS tasks)
 * can never both claim one job: lease_until is the lock, last_started_at the
 * due test. No transaction is held across a job: claim, run, record finish.
 */
import { sql } from 'drizzle-orm'
import { db } from '../index'
import { logger } from '../logger'
import { parseUtcDateTime } from './db-time'
import { parseDisabledJobs } from './disabled-jobs'
import { SCHEDULER_JOBS, type SchedulerJobDefinition, type SchedulerJobOutcome } from './jobs'

export type { SchedulerJobDefinition, SchedulerJobOutcome } from './jobs'
export { SCHEDULER_JOBS } from './jobs'
export { parseUtcDateTime } from './db-time'
export { parseDisabledJobs } from './disabled-jobs'

/** A tick arriving a little early still finds a one-minute job due. */
export const DUE_GRACE_SECONDS = 10
const LAST_ERROR_MAX = 1000
const LAST_RESULT_MAX_BYTES = 4096

export type JobDueState = 'due' | 'leased' | 'not-due'

export interface JobClock {
  lastStartedAt: Date | null
  leaseUntil: Date | null
}

/**
 * The claim's WHERE clause as a pure function: a job is due when it holds no
 * live lease and last started at least `everyMinutes` (less the grace) ago.
 * Keep in step with the UPDATE in claimJob().
 */
export function jobDueState(
  clock: JobClock | null | undefined,
  job: Pick<SchedulerJobDefinition, 'everyMinutes'>,
  now: Date,
): JobDueState {
  if (clock?.leaseUntil && clock.leaseUntil.getTime() >= now.getTime()) return 'leased'
  if (clock?.lastStartedAt) {
    const windowMs = (job.everyMinutes * 60 - DUE_GRACE_SECONDS) * 1000
    if (clock.lastStartedAt.getTime() > now.getTime() - windowMs) return 'not-due'
  }
  return 'due'
}

/** last_result is the job's return value, or `{ truncated: true }` past 4 KB. */
export function serialiseJobResult(result: unknown): unknown {
  if (result === undefined) return null
  let json: string
  try {
    json = JSON.stringify(result)
  } catch {
    return { truncated: true }
  }
  if (json === undefined) return null
  return Buffer.byteLength(json, 'utf8') > LAST_RESULT_MAX_BYTES ? { truncated: true } : result
}

export interface JobFinish {
  status: 'ok' | 'error' | 'skipped'
  error: string | null
  result: unknown
}

export type RecordJobFinish = (key: string, finish: JobFinish) => Promise<void>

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

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result) && Array.isArray(result[0])) return result[0] as T[]
  return []
}

/** `now` overrides the database clock (tests and manual checks only). */
function clockSql(now?: Date) {
  return now ? sql`${now}` : sql`UTC_TIMESTAMP()`
}

async function ensureJobRows(jobs: readonly SchedulerJobDefinition[]): Promise<void> {
  if (jobs.length === 0) return
  const values = sql.join(
    jobs.map((job) => sql`(${job.key})`),
    sql`, `,
  )
  await db.execute(sql`INSERT IGNORE INTO scheduler_jobs (job_key) VALUES ${values}`)
}

async function claimJob(job: SchedulerJobDefinition, now?: Date): Promise<boolean> {
  const clock = clockSql(now)
  const windowSeconds = job.everyMinutes * 60 - DUE_GRACE_SECONDS
  const result = await db.execute(sql`
    UPDATE scheduler_jobs
       SET last_started_at = ${clock},
           lease_until = ${clock} + INTERVAL ${job.leaseMinutes} MINUTE
     WHERE job_key = ${job.key}
       AND (lease_until IS NULL OR lease_until < ${clock})
       AND (last_started_at IS NULL OR last_started_at <= ${clock} - INTERVAL ${windowSeconds} SECOND)
  `)
  return affectedRows(result) === 1
}

/** For the jobs not claimed: leased (a live claim) or not due yet. */
async function classifyUnclaimed(
  jobs: readonly SchedulerJobDefinition[],
  now?: Date,
): Promise<{ notDue: string[]; leased: string[] }> {
  const notDue: string[] = []
  const leased: string[] = []
  if (jobs.length === 0) return { notDue, leased }
  const keys = sql.join(
    jobs.map((job) => sql`${job.key}`),
    sql`, `,
  )
  const rows = rowsOf<{
    job_key: string
    last_started_at: Date | string | null
    lease_until: Date | string | null
    db_now: Date | string
  }>(
    await db.execute(sql`
      SELECT job_key, last_started_at, lease_until, UTC_TIMESTAMP() AS db_now
        FROM scheduler_jobs
       WHERE job_key IN (${keys})
    `),
  )
  const byKey = new Map(rows.map((row) => [row.job_key, row]))
  for (const job of jobs) {
    const row = byKey.get(job.key)
    const dbNow = now ?? (row ? parseUtcDateTime(row.db_now)! : new Date())
    const state = jobDueState(
      row
        ? {
            lastStartedAt: parseUtcDateTime(row.last_started_at),
            leaseUntil: parseUtcDateTime(row.lease_until),
          }
        : null,
      job,
      dbNow,
    )
    // A job that lost the claim race to a parallel tick reads as leased.
    if (state === 'not-due') notDue.push(job.key)
    else leased.push(job.key)
  }
  return { notDue, leased }
}

export interface ClaimDueJobsResult {
  claimed: string[]
  notDue: string[]
  disabled: string[]
  leased: string[]
  /** One runner per claimed job; each records its own finish and never throws. */
  runners: Array<{ key: string; run: () => Promise<void> }>
}

export async function claimDueJobs(
  now?: Date,
  options: {
    jobs?: readonly SchedulerJobDefinition[]
    disabledJobs?: string | undefined
  } = {},
): Promise<ClaimDueJobsResult> {
  const jobs = options.jobs ?? SCHEDULER_JOBS
  const disabledKeys = parseDisabledJobs(
    'disabledJobs' in options ? options.disabledJobs : process.env.SCHEDULER_DISABLED_JOBS,
  )

  await ensureJobRows(jobs)

  const claimed: string[] = []
  const disabled: string[] = []
  const unclaimed: SchedulerJobDefinition[] = []
  for (const job of jobs) {
    if (disabledKeys.has(job.key)) {
      disabled.push(job.key)
      continue
    }
    if (await claimJob(job, now)) claimed.push(job.key)
    else unclaimed.push(job)
  }

  const { notDue, leased } = await classifyUnclaimed(unclaimed, now)
  return {
    claimed,
    notDue,
    disabled,
    leased,
    runners: claimed.map((key) => ({ key, run: () => runClaimedJob(key, { jobs }) })),
  }
}

export async function recordJobFinish(key: string, finish: JobFinish): Promise<void> {
  const error = finish.error === null ? null : finish.error.slice(0, LAST_ERROR_MAX)
  const result = finish.result === null ? null : JSON.stringify(finish.result)
  await db.execute(sql`
    UPDATE scheduler_jobs
       SET last_finished_at = UTC_TIMESTAMP(),
           last_status = ${finish.status},
           last_error = ${error},
           last_result = ${result},
           lease_until = NULL
     WHERE job_key = ${key}
  `)
}

/**
 * Run one claimed job and record its finish. A job that throws is logged and
 * recorded as `error`; nothing here throws, so one job never stops another.
 */
export async function runClaimedJob(
  key: string,
  deps: {
    jobs?: readonly SchedulerJobDefinition[]
    recordFinish?: RecordJobFinish
  } = {},
): Promise<void> {
  const jobs = deps.jobs ?? SCHEDULER_JOBS
  const recordFinish = deps.recordFinish ?? recordJobFinish
  const job = jobs.find((candidate) => candidate.key === key)

  let finish: JobFinish
  if (!job) {
    finish = { status: 'error', error: `Unknown scheduler job: ${key}`, result: null }
  } else {
    try {
      const outcome: SchedulerJobOutcome = await job.run()
      finish = { status: outcome.status, error: null, result: serialiseJobResult(outcome.result) }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('scheduler: job failed', { job: key, error: message })
      finish = { status: 'error', error: message, result: null }
    }
  }

  try {
    await recordFinish(key, finish)
  } catch (err) {
    logger.error('scheduler: could not record job finish', {
      job: key,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
