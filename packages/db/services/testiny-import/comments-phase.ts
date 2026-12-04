/**
 * WI-186 task-02: the Testiny import's `comments` phase, after `workItems`. Walks the cases this job wrote, a case page at a time
 * (cursor `commentsPage`, as `workItems`); per page one `comment/find` through the case mapping, then `importCaseCommentsBulk` (a comment
 * already imported answers `existing`, so a re-run adds none). Comments on runs and results are WI-77's and skipped.
 *
 * a self-hosted Testiny (v1.31) shows no Comments tab on cases: a Testiny without the route (404) records 0 and moves on, with
 * no warning; one that refuses the read otherwise ends the phase with one warning. The route and body are from
 * Testiny's CLI names, not yet seen on a real answer.
 */

import { logger } from '../../src/logger'
import type { TestinyClient } from '../../src/testiny/client'
import { TestinyError } from '../../src/testiny/errors'
import { isRunComment, isTextlessAttachmentComment, testinyCommentCaseIds, testinyCommentToImportItem, type TestinyComment } from '../../src/testiny/comments'
import type { TestinyFindBody } from '../../src/testiny/types'
import { importCaseCommentsBulk, type ImportCaseCommentItem } from '../ImportBulkService'
import { jobCasePage, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'
import { isPhaseUnreadable } from './work-items-phase'

const BULK_MAX = 500

async function readComments(client: TestinyClient, testinyProjectId: number, body: TestinyFindBody): Promise<TestinyComment[]> {
  const readAll = async (b: TestinyFindBody) => {
    const out: TestinyComment[] = []
    for await (const page of client.findAll<TestinyComment>('comment', b)) out.push(...page.items)
    return out
  }
  try {
    return await readAll({ ...body, filter: { ...(body.filter ?? {}), project_id: testinyProjectId } })
  } catch (err) {
    if (!(err instanceof TestinyError && err.code === 'TESTINY_REQUEST_FAILED' && err.upstreamStatus === 400)) throw err
    return readAll(body)
  }
}

/**
 * The comments of these Testiny cases (the case mapping, filtered to the project where Testiny takes that), every page.
 * WI-185: the attachments phase reads the same rows for its `ATTACHMENT` comments.
 */
export function readTestinyCaseComments(client: TestinyClient, testinyProjectId: number, testinyCaseIds: number[]): Promise<TestinyComment[]> {
  return readComments(client, testinyProjectId, { map: { entities: ['comment', 'testcase'], ids: testinyCaseIds.map((id) => ({ testcase_id: id })) } })
}

export async function runCommentsPhase(ctx: TestinyPhaseContext, testinyProjectId: number): Promise<PhaseOutcome> {
  const { client, row, actorId, progress } = ctx
  for (;;) {
    if (ctx.spend(0)) return 'yield'
    if (progress.commentsPage >= progress.orderPages) return 'done'
    const page = await jobCasePage(row.id, row.projectId, progress.commentsPage)
    if (page.length === 0) {
      progress.commentsPage += 1
      continue
    }
    const caseByTestinyId = new Map(page.map((c) => [c.externalId, c]))
    const testinyCaseIds = page.map((c) => Number(c.externalId)).filter((id) => Number.isSafeInteger(id) && id > 0)

    let rows: TestinyComment[]
    try {
      rows = testinyCaseIds.length ? await readTestinyCaseComments(client, testinyProjectId, testinyCaseIds) : []
    } catch (err) {
      if (!isPhaseUnreadable(err)) throw err
      if (err.code === 'TESTINY_UNEXPECTED_RESPONSE' && err.upstreamStatus === 404) {
        logger.info('[testiny-import] this Testiny has no case comments route; none imported', { jobId: row.id })
      } else {
        ctx.warn({ row: 0, message: `Warning: Case comments weren't imported: Testiny didn't answer the read of its comments (${err.code}${err.upstreamStatus ? `, HTTP ${err.upstreamStatus}` : ''}).` })
        logger.warn('[testiny-import] comments not readable; none imported', { jobId: row.id, code: err.code, status: err.upstreamStatus })
      }
      return 'done'
    }

    // BUG-464 (R4): an attachment's comment with no text is its files alone (the attachments phase): no comment, no
    // warning, and no user made for it here.
    rows = rows.filter((c) => !isRunComment(c) && !isTextlessAttachmentComment(c))
    // Comment authors who aren't in the org yet are made first, as the cases' owners are (task-04).
    await ctx.ensureUsers(rows.map((c) => c.created_by))
    const items: ImportCaseCommentItem[] = []
    const caseOfItem: Array<{ title: string; externalId: string }> = []
    const seen = new Set<string>()
    for (const comment of rows) {
      for (const testinyCaseId of testinyCommentCaseIds(comment)) {
        const testCase = caseByTestinyId.get(String(testinyCaseId))
        if (!testCase) continue
        const key = `${comment.id}|${testCase.id}`
        if (seen.has(key)) continue
        seen.add(key)
        const conversion = testinyCommentToImportItem(comment, { caseId: testCase.id, users: ctx.users, richText: progress.richText })
        if (!conversion.item) {
          ctx.warn({ row: 0, message: `Warning: COMMENT_NOT_IMPORTED: Testiny comment ${comment.id ?? '(no id)'} wasn't imported: ${conversion.reason}.`, title: testCase.title, externalId: testCase.externalId })
          continue
        }
        items.push(conversion.item)
        caseOfItem.push(testCase)
      }
    }
    for (let start = 0; start < items.length; start += BULK_MAX) {
      const part = items.slice(start, start + BULK_MAX)
      const summary = await importCaseCommentsBulk({ actorId, projectId: row.projectId, items: part })
      for (const result of summary.items) {
        if (result.status === 'created') progress.commentsImported += 1
        else if (result.status === 'error') {
          const testCase = caseOfItem[start + result.index]
          ctx.warn({
            row: 0,
            message: `Warning: COMMENT_NOT_IMPORTED: Testiny comment ${part[result.index].externalId} wasn't imported: ${result.code ?? 'ERROR'}: ${result.message ?? ''}`.trim(),
            title: testCase?.title,
            externalId: testCase?.externalId,
          })
        }
      }
    }

    progress.commentsPage += 1
    progress.message = `Importing case comments… ${progress.commentsImported}`
    await ctx.save()
    ctx.spend(page.length)
  }
}
