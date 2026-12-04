/**
 * WI-186 task-03 D2: the Testiny import's last phase, `order`, before `done`. The cases phase notes each written case's
 * Testiny `sort_index` in the job's chunk rows (kind `testiny-case-order`, one row per page). Here, folder by folder, the
 * cases this import wrote take the positions those same cases already hold, in Testiny's order (`sort_index`, then
 * Testiny id), so cases Testlane already had keep their places (`position` is one order across the project, §3.3). One
 * `UPDATE … CASE` per folder per 1,000 cases. Testiny's raw `sort_index` is never written (D3: it can be far outside an
 * int). Resumable: `orderAfterFolder` is the last folder done (in folder-key order); redoing a folder is harmless.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import { bulkJobChunks, testCases } from '../../schema'
import { db } from '../../src/index'
import { createId } from '../../src/utils/id'
import { CASE_ORDER_CHUNK_BASE, CASE_ORDER_KIND, type CaseOrderEntry, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'

export { CASE_ORDER_KIND, type CaseOrderEntry }

const UPDATE_BATCH = 1_000
/** The folder key of Unfiled cases. */
export const ORDER_UNFILED_KEY = '-'


/**
 * Notes one page's written cases (task-03 D2). `pageNo` is the page's place in the import (`progress.orderPages`), so a
 * page re-sent after a crash overwrites its own row.
 */
export async function recordCaseOrderPage(jobId: string, pageNo: number, entries: CaseOrderEntry[]): Promise<void> {
  if (entries.length === 0) return
  const payload = { kind: CASE_ORDER_KIND, entries }
  await db
    .insert(bulkJobChunks)
    .values({ id: createId(), jobId, chunkIndex: CASE_ORDER_CHUNK_BASE + pageNo, payload, status: 'done' })
    .onDuplicateKeyUpdate({ set: { payload, status: 'done' } })
}

/** Every case this import wrote, per folder key, the last note of a case winning. */
async function loadCaseOrder(jobId: string): Promise<Map<string, Map<string, { testinyId: number; sortIndex: number }>>> {
  const rows = await db
    .select({ payload: bulkJobChunks.payload })
    .from(bulkJobChunks)
    .where(and(eq(bulkJobChunks.jobId, jobId), sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobChunks.payload}, '$.kind')) = ${CASE_ORDER_KIND}`))
    .orderBy(bulkJobChunks.chunkIndex)
  const byFolder = new Map<string, Map<string, { testinyId: number; sortIndex: number }>>()
  for (const { payload } of rows) {
    const entries = (payload as { entries?: unknown }).entries
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 4) continue
      const [folderKey, caseId, testinyId, sortIndex] = entry as CaseOrderEntry
      if (typeof caseId !== 'string' || typeof folderKey !== 'string') continue
      const folder = byFolder.get(folderKey) ?? new Map()
      folder.set(caseId, { testinyId: Number(testinyId) || 0, sortIndex: Number.isFinite(Number(sortIndex)) ? Number(sortIndex) : 0 })
      byFolder.set(folderKey, folder)
    }
  }
  return byFolder
}

/** One folder: its imported cases take their own positions, sorted ascending, in Testiny's order. */
async function orderFolder(projectId: string, cases: Map<string, { testinyId: number; sortIndex: number }>): Promise<number> {
  const ids = [...cases.keys()]
  const slots: Array<{ id: string; position: number }> = []
  for (let i = 0; i < ids.length; i += UPDATE_BATCH) {
    slots.push(
      ...(await db
        .select({ id: testCases.id, position: testCases.position })
        .from(testCases)
        .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, ids.slice(i, i + UPDATE_BATCH))))),
    )
  }
  if (slots.length < 2) return 0
  const positions = slots.map((s) => s.position).sort((a, b) => a - b)
  const wanted = slots
    .map((s) => ({ id: s.id, ...cases.get(s.id)! }))
    .sort((a, b) => a.sortIndex - b.sortIndex || a.testinyId - b.testinyId)
  const current = new Map(slots.map((s) => [s.id, s.position]))
  const changes = wanted.map((c, i) => ({ id: c.id, position: positions[i]! })).filter((c) => current.get(c.id) !== c.position)
  for (let i = 0; i < changes.length; i += UPDATE_BATCH) {
    const part = changes.slice(i, i + UPDATE_BATCH)
    const cases = sql.join(
      part.map((c) => sql`WHEN ${c.id} THEN ${c.position}`),
      sql` `,
    )
    await db
      .update(testCases)
      .set({ position: sql`CASE ${testCases.id} ${cases} ELSE ${testCases.position} END` })
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, part.map((c) => c.id))))
  }
  return changes.length
}

export async function runOrderPhase(ctx: TestinyPhaseContext): Promise<PhaseOutcome> {
  const { row, progress } = ctx
  const byFolder = await loadCaseOrder(row.id)
  const folderKeys = [...byFolder.keys()].sort()
  for (const key of folderKeys) {
    if (progress.orderAfterFolder && key <= progress.orderAfterFolder) continue
    if (ctx.spend(0)) return 'yield'
    const cases = byFolder.get(key)!
    await orderFolder(row.projectId, cases)
    progress.orderAfterFolder = key
    progress.message = 'Putting cases in Testiny\'s order…'
    await ctx.save()
    ctx.spend(Math.ceil(cases.size / 10))
  }
  return 'done'
}
