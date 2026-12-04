/**
 * WI-187 task-02: the Testiny import's `milestones` phase, after `plans`. Reads the project's milestones once and writes
 * each with `createMilestone` (title, description, due date, author, creation date, external IDs); a re-run answers
 * `existing` and creates none. Data only until WI-101's milestones screen; WI-77's runs will link to them.
 *
 * A start date has no Testlane field: it is the description's first line ("Starts <date>."). Status and progress have none
 * either: each milestone that has them gets a report row saying so (§3.15), once, from the import that creates the
 * milestone (task-06: a re-run that finds it adds none). Milestones are a Business+ feature in
 * Testiny: a project without them may answer an empty list, a 403 (any body) or a 404, all read as none, without a
 * warning.
 *
 * Task-02 D3 (review fix): an import of chosen folders or cases brings no milestones; when Testiny has some, one report
 * row says so.
 */

import { and, eq, inArray } from 'drizzle-orm'
import { milestones as milestonesTable } from '../../schema'
import { db } from '../../src/index'
import { logger } from '../../src/logger'
import { TESTINY_EXTERNAL_SOURCE } from '../../src/testiny/case-to-import-item'
import type { TestinyClient } from '../../src/testiny/client'
import { TestinyError } from '../../src/testiny/errors'
import { testinyMilestoneToInput, type TestinyMilestone } from '../../src/testiny/milestones'
import { createMilestone } from '../MilestoneService'
import { clearPendingCreates, notePendingCreates, pendingCreatesOf, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'
import { isPlanPhaseUnreadable } from './plans-phase'

async function readMilestones(client: TestinyClient, testinyProjectId: number): Promise<TestinyMilestone[]> {
  const out: TestinyMilestone[] = []
  for await (const page of client.findAll<TestinyMilestone & { progress?: unknown }>('milestone', { filter: { project_id: testinyProjectId } })) {
    out.push(...page.items.filter((m) => typeof m?.id === 'number'))
  }
  return out
}

/** BUG-466 (D4): the Testiny milestone ids the project doesn't hold yet (the match `createMilestone` makes). */
async function milestonesLacking(projectId: string, externalIds: string[]): Promise<string[]> {
  const held = new Set<string>()
  for (let i = 0; i < externalIds.length; i += 1_000) {
    const rows = await db
      .select({ externalId: milestonesTable.externalId })
      .from(milestonesTable)
      .where(
        and(
          eq(milestonesTable.projectId, projectId),
          eq(milestonesTable.externalSource, TESTINY_EXTERNAL_SOURCE),
          inArray(milestonesTable.externalId, externalIds.slice(i, i + 1_000)),
        ),
      )
    for (const r of rows) if (r.externalId) held.add(r.externalId)
  }
  return externalIds.filter((id) => !held.has(id))
}

export async function runMilestonesPhase(ctx: TestinyPhaseContext, testinyProjectId: number): Promise<PhaseOutcome> {
  const { client, row, actorId, progress } = ctx
  if (ctx.spend(0)) return 'yield'
  let milestones: Array<TestinyMilestone & { progress?: unknown }>
  try {
    milestones = await readMilestones(client, testinyProjectId)
  } catch (err) {
    // Task-05: the key has just read every case, so any 403 here (whatever its body) is the feature missing, not a bad
    // key. A 401, a 429 or a 5xx keeps the job-level handling.
    const forbidden = err instanceof TestinyError && err.upstreamStatus === 403
    if (!forbidden && !isPlanPhaseUnreadable(err)) throw err
    // Business+ only: no milestones to read is none, not a problem.
    logger.info('[testiny-import] milestones not readable; none imported', { jobId: row.id, code: err.code, status: err.upstreamStatus })
    return 'done'
  }
  if (milestones.length > 0 && (await ctx.selectedCaseIds())) {
    const n = milestones.length
    ctx.warn({ row: 0, message: `Warning: MILESTONES_SKIPPED: Testiny's ${n} milestone${n === 1 ? " wasn't" : "s weren't"} imported: an import of chosen folders or cases brings none. Import the whole project to bring them.` })
    return 'done'
  }
  // BUG-466 (D4): the milestones the project lacks are noted before any is made, and the note kept until the save at
  // the end, so a slice cut part-way doesn't lose the ones it made: the resumed slice finds them existing and noted.
  const noted = pendingCreatesOf(progress, 'milestones')
  const toNote = [...new Set([...noted, ...(await milestonesLacking(row.projectId, milestones.map((m) => String(m.id))))])]
  if (toNote.length > 0) {
    await notePendingCreates(ctx, 'milestones', toNote)
    await ctx.save()
  }
  for (const milestone of milestones) {
    const input = testinyMilestoneToInput(milestone, { users: ctx.users, richText: progress.richText })
    if (!input) continue
    const label = `Testiny milestone ${milestone.id} "${input.title.slice(0, 120)}"`
    // Made here, or by a cut slice of this job (noted, D4). BUG-466 (D5): one an earlier import made is never recorded.
    let createdHere: boolean
    try {
      const made = await createMilestone({ actorId, projectId: row.projectId, ...input })
      createdHere = !made.existing || noted.has(String(milestone.id))
      if (createdHere) {
        progress.milestonesImported += 1
        await ctx.recordCreated('milestone', made.id)
      }
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'ERROR'
      ctx.warn({ row: 0, message: `Warning: MILESTONE_NOT_IMPORTED: ${label} wasn't imported (${code}: ${err instanceof Error ? err.message : String(err)}).` })
      continue
    }
    // Task-06 (Riley, 2026-11-13: first time only): the status row comes with the milestone's creation, not every run.
    if (!createdHere) continue
    const status = typeof milestone.status === 'string' && milestone.status.trim() ? milestone.status.trim() : null
    const done = typeof milestone.progress === 'number' && Number.isFinite(milestone.progress) ? `${Math.round(milestone.progress)}%` : null
    if (status || done) {
      ctx.warn({
        row: 0,
        message: `Warning: ${label} was ${[status ? `"${status}"` : '', done ? `${done} done` : ''].filter(Boolean).join(', ')} in Testiny; Testlane milestones keep no status or progress.`,
      })
    }
  }
  progress.message = `Importing milestones… ${progress.milestonesImported}`
  await clearPendingCreates(ctx, 'milestones')
  await ctx.save()
  return 'done'
}
