/**
 * AutomationRetentionService — the `automation.retention` scheduler job (WI-158b part 1, B4).
 *
 * Once a day, automated runs older than their effective retention period go to the Recycle Bin, as the system. The
 * effective period of a run is its source's override (`automation_sources.retention_days`, `off` keeps that source's
 * runs) or else its org's `organisations.settings.automationRetentionDays` (absent = `off`). Off by default, so nothing
 * moves until an admin picks a period.
 *
 * A run is moved only when it is automated, not in the Recycle Bin (which also leaves out runs still being built),
 * in an active project of an active organisation (an archived project or a deactivated organisation is kept as it
 * was, BUG-494), not pinned, older than the period by the database's clock, and no job is still working on it (a
 * results post filling it, an Add cases job). Those are left out of the batch in the query and counted as `busy`, as
 * is one whose recycle is refused meanwhile: never retried in the same pass. The recycle re-checks the pin and a
 * results job under the row lock (BUG-496); a pin set since the read is counted as `pinned`. Oldest first, at most `limit` (500) a pass, so a first pass over a big backlog doesn't hold the lease long.
 */
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import { automationSources, bulkJobs, milestones, organisations, projects, testRuns } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { AUTOMATION_RETENTION_SETTING } from './AutomationSettingsService'
import { RecycleBinServiceError } from './RecycleBinService'
import { recycleRunAsSystem } from './TestRunService'

/** The periods that move runs; `off` and anything unknown keep them. */
const RETENTION_PERIODS = ['7', '30', '90', '365'] as const

export interface AutomationRetentionResult {
  recycled: number
  kept: { pinned: number; busy: number }
  /** Orgs with a period set or a source overriding one. */
  orgsChecked: number
}

export type AutomationRetentionOutcome =
  | { status: 'ok'; result: AutomationRetentionResult }
  | { status: 'skipped'; result: { reason: 'no_retention_set' } }

/** The org's period from its settings JSON, as SQL (NULL when absent). */
const orgRetention = sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${organisations.settings}, ${`$.${AUTOMATION_RETENTION_SETTING}`}))`

/** The run's effective period: its source's override, else its org's. */
const effectiveRetention = sql<string | null>`COALESCE(${automationSources.retentionDays}, ${orgRetention})`

/** Automated, not in the bin, in an active project of an active org (BUG-494), and older than a period that moves runs. */
function expiredConditions() {
  return [
    eq(testRuns.isAutomated, true),
    isNull(testRuns.recycledAt),
    eq(projects.status, 'active'),
    eq(organisations.isActive, true),
    sql`${effectiveRetention} IN (${sql.join(
      RETENTION_PERIODS.map((p) => sql`${p}`),
      sql`, `,
    )})`,
    // The database's clock, as the other scheduler jobs use (db-time.ts), never the app server's.
    sql`${testRuns.createdAt} < NOW() - INTERVAL CAST(${effectiveRetention} AS UNSIGNED) DAY`,
  ]
}

/**
 * A job still working on the run: a results post filling it (`automation_ingest`, by `result_entity_id`) or an Add
 * cases job (`bulk_add_to_run`, by its payload's `runId`, as `findLiveAddToRunJob` reads it). Such a run is left out
 * of the batch in the query itself, so stuck jobs on the oldest runs never fill the 500 and block the rest (review
 * review of !224); they are counted apart as `busy`.
 */
const liveJobOnRun = sql`EXISTS (
  SELECT 1 FROM ${bulkJobs}
   WHERE ${bulkJobs.status} IN ('queued', 'running')
     AND (
       (${bulkJobs.jobType} = 'automation_ingest' AND ${bulkJobs.resultEntityId} = ${testRuns.id})
       OR (${bulkJobs.jobType} = 'bulk_add_to_run' AND ${bulkJobs.projectId} = ${testRuns.projectId}
           AND JSON_UNQUOTE(JSON_EXTRACT(${bulkJobs.payload}, '$.runId')) = ${testRuns.id})
     )
)`

/**
 * N-WI-21 task-02: a run whose milestone is closed is locked (Delete refuses it), so retention leaves it out of the
 * batch in the query and counts it with `pinned` (kept on purpose), never as `busy` to be retried every pass.
 */
const inClosedMilestone = sql`EXISTS (
  SELECT 1 FROM ${milestones} WHERE ${milestones.id} = ${testRuns.milestoneId} AND ${milestones.closedAt} IS NOT NULL
)`

/** Kept on purpose: pinned, or locked by a closed milestone. */
const keptOnPurpose = sql`(${testRuns.pinnedAt} IS NOT NULL OR ${inClosedMilestone})`

/** A run's own source settings row, for its override. */
const sourceSettingsJoin = and(
  eq(automationSources.projectId, testRuns.projectId),
  eq(automationSources.name, testRuns.automationSource),
)

/** How many expired runs in `scope` also match `condition` (the pinned and busy counts). */
async function countExpired(scope: SQL, condition: SQL): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testRuns)
    .innerJoin(projects, eq(projects.id, testRuns.projectId))
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .leftJoin(automationSources, sourceSettingsJoin)
    .where(and(scope, condition, ...expiredConditions()))
  return Number(row?.n) || 0
}

/** Orgs where a period could apply: one set on the org, or on one of its sources. */
async function orgsWithRetention(): Promise<string[]> {
  const periods = RETENTION_PERIODS as readonly string[]
  const byOrg = await db
    .select({ id: organisations.id })
    .from(organisations)
    .where(sql`${orgRetention} IN (${sql.join(periods.map((p) => sql`${p}`), sql`, `)})`)
  const bySource = await db
    .selectDistinct({ id: projects.orgId })
    .from(automationSources)
    .innerJoin(projects, eq(projects.id, automationSources.projectId))
    .where(and(isNotNull(automationSources.retentionDays), inArray(automationSources.retentionDays, [...periods])))
  return [...new Set([...byOrg.map((r) => r.id), ...bySource.map((r) => r.id)])]
}

export async function runAutomationRetention(
  input: {
    limit?: number
    /** Only these orgs (a spec's own org on a shared lane database); the job itself checks every org. */
    orgIds?: string[]
  } = {},
): Promise<AutomationRetentionOutcome> {
  const limit = input.limit ?? 500
  const orgIds = (await orgsWithRetention()).filter((id) => !input.orgIds || input.orgIds.includes(id))
  if (orgIds.length === 0) return { status: 'skipped', result: { reason: 'no_retention_set' } }

  const scope = inArray(projects.orgId, orgIds) as SQL
  const candidates = await db
    .select({ id: testRuns.id, projectId: testRuns.projectId, source: testRuns.automationSource, days: effectiveRetention })
    .from(testRuns)
    .innerJoin(projects, eq(projects.id, testRuns.projectId))
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .leftJoin(automationSources, sourceSettingsJoin)
    .where(and(scope, sql`NOT ${keptOnPurpose}`, sql`NOT ${liveJobOnRun}`, ...expiredConditions()))
    .orderBy(asc(testRuns.createdAt), asc(testRuns.id))
    .limit(limit)

  let pinned = await countExpired(scope, keptOnPurpose)
  // Expired, not pinned or locked, but a job is still working on it: kept, whatever the batch size.
  let busy = await countExpired(scope, and(sql`NOT ${keptOnPurpose}`, liveJobOnRun) as SQL)

  let recycled = 0
  for (const run of candidates) {
    try {
      await recycleRunAsSystem({
        projectId: run.projectId,
        runId: run.id,
        reason: { reason: 'automation_retention', days: Number(run.days), source: run.source },
      })
      recycled += 1
    } catch (err) {
      // Pinned since the read (BUG-496): kept, and counted as pinned. A job started on it since the read, or someone
      // binned it first: kept for now as busy, never retried this pass.
      // Its milestone closed since the read (N-WI-21 task-02): kept on purpose too.
      if (err instanceof RecycleBinServiceError && (err.code === 'RUN_PINNED' || err.code === 'MILESTONE_CLOSED')) pinned += 1
      else busy += 1
      logger.warn('[automation.retention] run kept', {
        runId: run.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    status: 'ok',
    result: { recycled, kept: { pinned, busy }, orgsChecked: orgIds.length },
  }
}
