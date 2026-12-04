/**
 * WI-186 task-01: the Testiny import's `workItems` phase. After the cases, it walks the cases this job wrote, a case page
 * at a time from the job's order rows (cursor `workItemsPage`; never the rest of the project), and per page: one read of the `wi_tc_values` mapping for those cases, one read of the work items
 * the project doesn't have yet, then `importWorkItemsBulk` (requirement and defect records from Testiny's cached Jira
 * fields, WI-151) and `importCaseWorkItemLinksBulk` with this job's id (D4: the job still holds its folders). Never
 * calls Jira. Both writes are idempotent, so a page re-sent after a crash creates nothing.
 *
 * Testiny's route and body for the mapping are from its CLI names, not yet seen on a self-hosted Testiny: if Testiny refuses
 * the read (anything but a refused key, a block, a rate limit or an outage, which the job handles), the phase ends with
 * one warning and the cases stay imported.
 */

import { and, eq, inArray } from 'drizzle-orm'
import { defects, requirements } from '../../schema'
import { db } from '../../src/index'
import { logger } from '../../src/logger'
import { TESTINY_EXTERNAL_SOURCE } from '../../src/testiny/case-to-import-item'
import type { TestinyClient } from '../../src/testiny/client'
import { TestinyError } from '../../src/testiny/errors'
import type { TestinyFindBody } from '../../src/testiny/types'
import {
  testinyIntegrationRefs,
  testinyWorkItemLinks,
  testinyWorkItemToImportItem,
  type TestinyIntegration,
  type TestinyIntegrationRef,
  type TestinyWorkItem,
} from '../../src/testiny/work-items'
import {
  importCaseWorkItemLinksBulk,
  importWorkItemsBulk,
  type ImportCaseWorkItemLink,
  type ImportWorkItem,
  type WorkItemKind,
} from '../ImportWorkItemService'
import { clearPendingCreates, jobCasePage, notePendingCreates, pendingCreatesOf, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'

/** The bulk services' cap per call. */
const BULK_MAX = 500

/** Errors the job itself handles (stop, wait for Testiny, or end the import); anything else ends only this phase. */
const JOB_LEVEL = new Set(['TESTINY_AUTH_FAILED', 'TESTINY_ACCESS_BLOCKED', 'TESTINY_RATE_LIMITED', 'TESTINY_UNAVAILABLE'])

export function isPhaseUnreadable(err: unknown): err is TestinyError {
  return err instanceof TestinyError && !JOB_LEVEL.has(err.code)
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

async function readAll<T>(client: TestinyClient, entity: string, body: TestinyFindBody): Promise<T[]> {
  const out: T[] = []
  for await (const page of client.findAll<T>(entity, body)) out.push(...page.items)
  return out
}

/** `GET integration/all?activeOnly=false`, once per slice; a Testiny that won't list them gives links without URLs. */
async function readIntegrations(client: TestinyClient): Promise<Map<number, TestinyIntegrationRef>> {
  try {
    const answer = await client.get<unknown>('integration/all?activeOnly=false')
    const list = Array.isArray(answer)
      ? answer
      : ((answer as Record<string, unknown> | null)?.integrations ?? (answer as Record<string, unknown> | null)?.data ?? [])
    return testinyIntegrationRefs(Array.isArray(list) ? (list as TestinyIntegration[]) : [])
  } catch (err) {
    if (!isPhaseUnreadable(err)) throw err
    logger.warn('[testiny-import] integrations not readable; links imported without Jira URLs', { code: err.code, status: err.upstreamStatus })
    return new Map()
  }
}

/**
 * A work item read filtered to the Testiny project (a key limited to one project must send `project_id` in every
 * find, `testiny-api-notes.md`); if Testiny rejects the filter (400), once more without it.
 */
async function readWorkItems(client: TestinyClient, testinyProjectId: number, body: TestinyFindBody): Promise<TestinyWorkItem[]> {
  try {
    return await readAll<TestinyWorkItem>(client, 'workitem', { ...body, filter: { ...(body.filter ?? {}), project_id: testinyProjectId } })
  } catch (err) {
    if (!(err instanceof TestinyError && err.code === 'TESTINY_REQUEST_FAILED' && err.upstreamStatus === 400)) throw err
    return readAll<TestinyWorkItem>(client, 'workitem', body)
  }
}

/** Testiny work item id → its Testlane row, for the ones this project already imported (by the external pair). */
async function importedWorkItems(projectId: string, testinyIds: string[]): Promise<Map<string, { id: string; kind: WorkItemKind }>> {
  const out = new Map<string, { id: string; kind: WorkItemKind }>()
  if (testinyIds.length === 0) return out
  for (const [kind, table] of [['requirement', requirements], ['defect', defects]] as const) {
    const rows = await db
      .select({ id: table.id, externalId: table.externalId })
      .from(table)
      .where(and(eq(table.projectId, projectId), eq(table.externalSource, TESTINY_EXTERNAL_SOURCE), inArray(table.externalId, testinyIds)))
    for (const r of rows) if (r.externalId) out.set(r.externalId, { id: r.id, kind })
  }
  return out
}

export async function runWorkItemsPhase(ctx: TestinyPhaseContext, testinyProjectId: number): Promise<PhaseOutcome> {
  const { client, row, actorId, progress } = ctx
  const integrations = await readIntegrations(client)

  for (;;) {
    if (ctx.spend(0)) return 'yield'
    if (progress.workItemsPage >= progress.orderPages) return 'done'
    const page = await jobCasePage(row.id, row.projectId, progress.workItemsPage)
    if (page.length === 0) {
      progress.workItemsPage += 1
      continue
    }
    const caseByTestinyId = new Map(page.map((c) => [c.externalId, c]))
    const testinyCaseIds = page.map((c) => Number(c.externalId)).filter((id) => Number.isSafeInteger(id) && id > 0)

    // 1. Which work items each case of the page links to: one mapping read for the page (a large instance can hold hundreds of thousands of links).
    let mapped: TestinyWorkItem[]
    try {
      mapped = testinyCaseIds.length
        ? await readWorkItems(client, testinyProjectId, { map: { entities: ['workitem', 'testcase'], ids: testinyCaseIds.map((id) => ({ testcase_id: id })) } })
        : []
    } catch (err) {
      if (!isPhaseUnreadable(err)) throw err
      ctx.warn({ row: 0, message: `Warning: Requirement and defect links weren't imported: Testiny didn't answer the read of its work items (${err.code}${err.upstreamStatus ? `, HTTP ${err.upstreamStatus}` : ''}).` })
      logger.warn('[testiny-import] work items not readable; links not imported', { jobId: row.id, code: err.code, status: err.upstreamStatus })
      return 'done'
    }
    const links = testinyWorkItemLinks(mapped).filter((l) => caseByTestinyId.has(String(l.testCaseId)))
    const workItemIds = [...new Set(links.map((l) => String(l.workItemId)))]

    // 2. The work items the project doesn't have yet: read once, created through WI-151's service.
    const known = await importedWorkItems(row.projectId, workItemIds)
    const missing = workItemIds.filter((id) => !known.has(id)).map(Number)
    // BUG-466 (D4): a work item noted by a cut attempt at this page and now held was made by this job: it counts as
    // created. Then this page's missing ones are noted before any is made; the save at the page's end clears the note.
    for (const id of pendingCreatesOf(progress, 'workItems')) {
      const held = known.get(id)
      if (held) await ctx.recordCreated(held.kind, held.id)
    }
    if (missing.length > 0) {
      await notePendingCreates(ctx, 'workItems', missing.map(String))
      await ctx.save()
    }
    const fetched: TestinyWorkItem[] = []
    for (const part of chunks(missing, BULK_MAX)) {
      fetched.push(...(await readWorkItems(client, testinyProjectId, { filter: { id: { op: 'in', value: part } } })))
    }
    const items: ImportWorkItem[] = []
    const firstCaseOf = new Map<string, string>()
    for (const l of links) if (!firstCaseOf.has(String(l.workItemId))) firstCaseOf.set(String(l.workItemId), String(l.testCaseId))
    const warnFor = (testinyWorkItemId: string, why: string) => {
      const testCase = caseByTestinyId.get(firstCaseOf.get(testinyWorkItemId) ?? '')
      ctx.warn({ row: 0, message: `Warning: LINK_NOT_IMPORTED: Testiny work item ${testinyWorkItemId} wasn't linked: ${why}`, title: testCase?.title, externalId: testCase?.externalId })
    }
    for (const workItem of fetched) {
      const conversion = testinyWorkItemToImportItem(workItem, { integrations, users: ctx.users })
      if (conversion.item) items.push(conversion.item)
      else if (typeof workItem.id === 'number') warnFor(String(workItem.id), conversion.reason)
    }
    for (const part of chunks(items, BULK_MAX)) {
      const summary = await importWorkItemsBulk({ actorId, projectId: row.projectId, items: part })
      for (const result of summary.items) {
        const item = part[result.index]
        if (result.status === 'error' || !result.id) warnFor(item.externalId, `${result.code ?? 'ERROR'}: ${result.message ?? 'not written'}`)
        else {
          // BUG-466 (D5): only a work item made here; one matched by its Testiny id or reused by its Jira key is not.
          if (result.status === 'created') await ctx.recordCreated(item.kind, result.id)
          known.set(item.externalId, { id: result.id, kind: item.kind })
        }
      }
    }
    for (const id of missing) if (!known.has(String(id)) && !fetched.some((w) => w.id === id)) warnFor(String(id), 'Testiny didn\'t return it')

    // 3. The links, while this job still holds its folders (D4).
    const linkItems: ImportCaseWorkItemLink[] = []
    for (const l of links) {
      const target = known.get(String(l.workItemId))
      const testCase = caseByTestinyId.get(String(l.testCaseId))
      if (!target || !testCase) continue
      linkItems.push({ testCaseId: testCase.id, workItemId: target.id, kind: target.kind, ...(l.createdAt ? { createdAt: l.createdAt } : {}) })
    }
    for (const part of chunks(linkItems, BULK_MAX)) {
      const summary = await importCaseWorkItemLinksBulk({ actorId, projectId: row.projectId, items: part, exceptJobId: row.id })
      for (const result of summary.items) {
        const link = part[result.index]
        if (result.status === 'created') {
          if (link.kind === 'requirement') progress.requirementsLinked += 1
          else progress.defectsLinked += 1
        } else if (result.status === 'error') {
          const testCase = page.find((c) => c.id === link.testCaseId)
          ctx.warn({ row: 0, message: `Warning: LINK_NOT_IMPORTED: a ${link.kind} link wasn't written: ${result.code ?? 'ERROR'}: ${result.message ?? ''}`.trim(), title: testCase?.title, externalId: testCase?.externalId })
        }
      }
    }

    progress.workItemsPage += 1
    progress.message = `Linking requirements and defects… ${progress.requirementsLinked + progress.defectsLinked}`
    await clearPendingCreates(ctx, 'workItems')
    await ctx.save()
    ctx.spend(page.length)
  }
}
