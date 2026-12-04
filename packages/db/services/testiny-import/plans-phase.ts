/**
 * WI-187 task-01: the Testiny import's `plans` phase, after the cases (after WI-186's `order` once that branch is in).
 * Reads the project's `testplan` rows after `plansAfterId`, and per plan its cases through the case mapping; then
 * `createPlan` with the Testlane ids of the plan's imported cases, in Testiny's order, its author and dates (WI-94). A
 * re-run finds the plan by its external ID and adds the cases it lacks, never removing one (`setPlanCases` with the
 * plan's own cases first, so they keep their positions). `createPlan` writes more than 1,000 cases a chunk at a time,
 * so a 12,000-case plan is one call.
 *
 * A query plan (Out 1) keeps the cases Testiny lists for it now; with none, it is made empty with its query under
 * "Testiny query" in the description and a `PLAN_QUERY_NOT_IMPORTED` warning. Testlane's `queryDefinition` is never sent
 * (§3.14). Shapes are from Testiny's CLI names: a Testiny that refuses the plan read ends the phase with one warning.
 *
 * D4 (review fix): an import of chosen folders or cases brings only whole plans: a plan comes over only when it lists
 * at least one case and every case it lists is in the selection; any other plan is a `PLAN_PARTIAL_SKIPPED` warning.
 */

import { and, asc, eq } from 'drizzle-orm'
import { testPlanCases, testPlans } from '../../schema'
import { db } from '../../src/index'
import { logger } from '../../src/logger'
import { TESTINY_EXTERNAL_SOURCE } from '../../src/testiny/case-to-import-item'
import type { TestinyClient } from '../../src/testiny/client'
import { TestinyError } from '../../src/testiny/errors'
import { testinyPlanCaseIds, testinyPlanQuery, testinyPlanToInput, type TestinyPlanCaseRow, type TestinyTestPlan } from '../../src/testiny/plans'
import { createPlan, setPlanCases } from '../TestPlanService'
import { clearPendingCreates, notePendingCreates, pendingCreatesOf, testlaneCasesOf, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'

/** Errors the job itself handles (stop, wait for Testiny, or end the import); anything else ends only this phase. */
const JOB_LEVEL = new Set(['TESTINY_AUTH_FAILED', 'TESTINY_ACCESS_BLOCKED', 'TESTINY_RATE_LIMITED', 'TESTINY_UNAVAILABLE'])

export function isPlanPhaseUnreadable(err: unknown): err is TestinyError {
  return err instanceof TestinyError && !JOB_LEVEL.has(err.code)
}

/** Plans read per round. */
const PLAN_PAGE = 50
const TESTLANE_IDS_CHUNK = 1_000

/** The next plans of the Testiny project after `afterId`, in id order. */
async function readPlans(client: TestinyClient, testinyProjectId: number, afterId: number): Promise<TestinyTestPlan[]> {
  const filter: Record<string, unknown> = { project_id: testinyProjectId }
  if (afterId > 0) filter.id = { op: 'gt', value: afterId }
  const page = await client.find<TestinyTestPlan>('testplan', { filter, pagination: { offset: 0, limit: PLAN_PAGE }, order: [{ column: 'id', order: 'asc' }] })
  return (page.data ?? []).filter((p) => typeof p?.id === 'number')
}

/**
 * The plan's Testiny case ids in its order, through the case ↔ plan mapping (as the folder map reads a folder's cases).
 * Null when the slice's budget ran out between two pages (review fix: a large plan's read stops for a deploy); the next
 * slice reads that plan again.
 */
async function readPlanCaseIds(ctx: TestinyPhaseContext, testinyProjectId: number, planId: number): Promise<number[] | null> {
  const rows: TestinyPlanCaseRow[] = []
  for await (const page of ctx.client.findAll<TestinyPlanCaseRow>('testcase', {
    filter: { project_id: testinyProjectId },
    map: { entities: ['testcase', 'testplan'], ids: [{ testplan_id: planId }] },
  })) {
    rows.push(...page.items)
    if (ctx.spend(0)) return null
  }
  return testinyPlanCaseIds(planId, rows)
}

/** Testiny case ids → Testlane case ids of this project, in the same order; the ones the project lacks are dropped. */
async function testlaneIdsInOrder(projectId: string, testinyIds: number[]): Promise<{ ids: string[]; missing: number }> {
  const external = testinyIds.map(String)
  const found = new Map<string, string>()
  for (let i = 0; i < external.length; i += TESTLANE_IDS_CHUNK) {
    for (const [ext, id] of await testlaneCasesOf(projectId, external.slice(i, i + TESTLANE_IDS_CHUNK))) found.set(ext, id)
  }
  const ids = external.flatMap((ext) => (found.has(ext) ? [found.get(ext)!] : []))
  return { ids, missing: external.length - ids.length }
}

/** BUG-466 (D4): whether the project already holds a plan with this Testiny id (the match `createPlan` makes). */
async function projectHasPlan(projectId: string, externalId: string): Promise<boolean> {
  const [found] = await db
    .select({ id: testPlans.id })
    .from(testPlans)
    .where(and(eq(testPlans.projectId, projectId), eq(testPlans.externalSource, TESTINY_EXTERNAL_SOURCE), eq(testPlans.externalId, externalId)))
    .limit(1)
  return Boolean(found)
}

export async function runPlansPhase(ctx: TestinyPhaseContext, testinyProjectId: number): Promise<PhaseOutcome> {
  const { client, row, actorId, progress } = ctx
  const selected = await ctx.selectedCaseIds()
  for (;;) {
    if (ctx.spend(0)) return 'yield'
    let plans: TestinyTestPlan[]
    try {
      plans = await readPlans(client, testinyProjectId, progress.plansAfterId)
    } catch (err) {
      if (!isPlanPhaseUnreadable(err)) throw err
      ctx.warn({ row: 0, message: `Warning: Test plans weren't imported: Testiny didn't answer the read of its plans (${err.code}${err.upstreamStatus ? `, HTTP ${err.upstreamStatus}` : ''}).` })
      logger.warn('[testiny-import] plans not readable; none imported', { jobId: row.id, code: err.code, status: err.upstreamStatus })
      return 'done'
    }
    if (plans.length === 0) return 'done'

    for (const plan of plans) {
      if (ctx.spend(0)) return 'yield'
      const planId = plan.id as number
      const label = `Testiny plan ${planId}${plan.title ? ` "${String(plan.title).slice(0, 120)}"` : ''}`
      try {
        let testinyCaseIds: number[] = []
        let read = true
        try {
          const ids = await readPlanCaseIds(ctx, testinyProjectId, planId)
          if (ids === null) return 'yield'
          testinyCaseIds = ids
        } catch (err) {
          if (!isPlanPhaseUnreadable(err)) throw err
          read = false
          if (!selected) {
            ctx.warn({ row: 0, message: `Warning: PLAN_CASES_NOT_READ: ${label} was imported without cases: Testiny didn't answer the read of its cases (${err.code}).` })
          }
        }
        // D4: with a selection, only a plan whose cases were all chosen (and that lists some).
        const outside = selected ? testinyCaseIds.filter((id) => !selected.has(id)).length : 0
        if (selected && (!read || testinyCaseIds.length === 0 || outside > 0)) {
          const why = !read
            ? "Testiny didn't answer the read of its cases"
            : testinyCaseIds.length === 0
              ? 'it lists no cases'
              : `${outside} of its ${testinyCaseIds.length} cases ${outside === 1 ? "wasn't" : "weren't"} chosen`
          ctx.warn({ row: 0, message: `Warning: PLAN_PARTIAL_SKIPPED: ${label} wasn't imported: an import of chosen folders or cases brings only whole plans, and ${why}.` })
          progress.plansAfterId = planId
          await ctx.save()
          continue
        }
        const query = testinyPlanQuery(plan)
        // D3: a query plan Testiny lists no cases for keeps its query as text.
        const queryOnly = query !== null && testinyCaseIds.length === 0
        const input = testinyPlanToInput(plan, { users: ctx.users, richText: progress.richText, query: queryOnly ? query : null })
        if (!input) continue
        const { ids: caseIds, missing } = await testlaneIdsInOrder(row.projectId, testinyCaseIds)
        // BUG-466 (D4): a plan the project lacks is noted before it is made, so a slice cut before the save below
        // doesn't lose it: the resumed slice finds the plan existing and still counts it as this job's.
        const externalId = String(planId)
        const noted = pendingCreatesOf(progress, 'plans').has(externalId)
        if (!noted && !(await projectHasPlan(row.projectId, externalId))) {
          await notePendingCreates(ctx, 'plans', [externalId])
          await ctx.save()
        }
        const made = await createPlan({ actorId, projectId: row.projectId, ...input, caseIds })
        // BUG-466 (D5): only a plan this job made is recorded, never one an earlier import made.
        if (!made.existing || noted) {
          progress.plansImported += 1
          await ctx.recordCreated('plan', made.id)
        }
        if (made.existing) {
          // A re-run: add the cases the plan lacks after its own, never removing one.
          const current = await db
            .select({ testCaseId: testPlanCases.testCaseId })
            .from(testPlanCases)
            .where(eq(testPlanCases.testPlanId, made.id))
            .orderBy(asc(testPlanCases.position))
          const have = new Set(current.map((c) => c.testCaseId))
          const lacking = caseIds.filter((id) => !have.has(id))
          if (lacking.length > 0) {
            // BUG-473: a plan this job made before a crash is held by this job; it passes that hold only, never another job's.
            await setPlanCases({ actorId, projectId: row.projectId, planId: made.id, caseIds: [...current.map((c) => c.testCaseId), ...lacking], exceptJobId: row.id })
          }
        }
        if (queryOnly) {
          ctx.warn({ row: 0, message: `Warning: PLAN_QUERY_NOT_IMPORTED: ${label} is defined by a Testiny query; it was imported with no cases and its query in the description.` })
        }
        if (missing > 0) {
          ctx.warn({ row: 0, message: `Warning: PLAN_CASES_MISSING: ${label} lists ${missing} case${missing === 1 ? '' : 's'} this project doesn't have; the plan has the other ${caseIds.length}.` })
        }
        ctx.spend(Math.max(1, Math.ceil(caseIds.length / 10)))
      } catch (err) {
        if (err instanceof TestinyError) throw err
        const code = (err as { code?: string }).code ?? 'ERROR'
        ctx.warn({ row: 0, message: `Warning: PLAN_NOT_IMPORTED: ${label} wasn't imported (${code}: ${err instanceof Error ? err.message : String(err)}).` })
        logger.warn('[testiny-import] plan not imported', { jobId: row.id, planId, code })
      }
      progress.plansAfterId = planId
      progress.message = `Importing test plans… ${progress.plansImported}`
      await clearPendingCreates(ctx, 'plans')
      await ctx.save()
    }
    if (plans.length < PLAN_PAGE) return 'done'
  }
}
