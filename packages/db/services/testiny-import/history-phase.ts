/**
 * The Testiny import's `history` phase (WI-174, task-02): each case this import created gets one Testlane case version
 * per earlier Testiny state, with the Testiny editor and date, so its History shows what changed in Testiny before
 * the move. Runs last, before `done`, unless the start left it out (`options.include.history: false`; on by default,
 * D-F).
 *
 * Testlane's versions hold the state *before* each change (`captureCaseVersion`: `snapshot` = before, `changes` = the
 * diff). For Testiny states e1..en (oldest first) the phase writes the versions e1→e2 … e(n-1)→en: version i's
 * snapshot is state e_i converted as the cases phase converts a case, its changes the diff to e_(i+1), its author
 * the Testlane user matched to e_(i+1)'s editor (else none) and its time e_(i+1)'s. A step with no change Testlane tracks
 * (a custom field, an expected result alone) writes nothing, as an edit in Testlane wouldn't. At most Testlane's version cap
 * is kept, newest first. A version the import itself wrote earlier (an image relink, `testiny-import-attachments`)
 * moves up past them, in the same transaction.
 *
 * Only cases this import created (`import_created_cases`), so a re-run never adds history twice. Each batch's
 * versions, its warnings and the cursor past it (`historyAfterId`) commit with the job's progress in one transaction,
 * so a crash re-reads at most one batch and writes it once (the other phases' writes can be repeated; versions can't).
 * An editor is the Testlane user with their email; a Testiny editor who isn't in the organisation is made a deactivated
 * user first (task-03, Riley 2026-11-13), as a case's owner or author and a comment's author are (WI-186).
 */

import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import { bulkJobs, caseVersions, importCreatedCases, testCases, type CaseVersionChange, type CaseVersionSnapshot, type NewCaseVersion } from '../../schema'
import { db } from '../../src/index'
import { isImportWarningMessage, type ImportErrorRow } from '../../src/import/error-csv'
import { testinyCaseToImportItem, type TestinyCaseContext } from '../../src/testiny/case-to-import-item'
import type { RichTextMode } from '../../src/testiny/document-to-markdown'
import { TESTINY_HISTORY_MAX_STEPS, type TestinyHistoryEntry } from '../../src/testiny/history'
import type { ImportCaseItem } from '../ImportBulkService'
import { buildCaseVersionChanges, buildCaseVersionSnapshot, CASE_VERSION_CAP, type UpdateCaseInput } from '../TestCaseService'
import { createId } from '../../src/utils/id'
import type { TestinyImportProgress } from '../TestinyImportService'
import type { PhaseOutcome, TestinyPhaseContext } from './phase-context'

/** Cases read from Testiny per transaction. */
const HISTORY_BATCH = 25

/** Mutable so the db spec can make the phase yield; nothing else changes them. */
export const testinyHistoryLimits = { sliceVersions: 20_000 }

/** One version the phase writes, before its number is known. */
export interface TestinyHistoryVersion {
  snapshot: CaseVersionSnapshot
  changes: CaseVersionChange[]
  createdBy: string | null
  createdAt: Date
}

/** What the converted case needs from the Testlane case it became: the fields the import never sets. */
export interface HistoryCaseBase {
  type: string
  tags: string[]
}

type CaseRow = typeof testCases.$inferSelect

/** A converted Testiny state as the Testlane row `buildCaseVersionSnapshot` reads. */
function asCaseRow(item: ImportCaseItem, base: HistoryCaseBase): CaseRow {
  return {
    title: item.title,
    description: item.description ?? null,
    preconditions: item.preconditions ?? null,
    priority: item.priority ?? 'medium',
    type: base.type,
    assignedTo: item.assignedTo ?? null,
    tags: base.tags,
    template: item.template ?? 'steps',
    stepsText: item.stepsText ?? null,
    expectedResultText: item.expectedResultText ?? null,
  } as unknown as CaseRow
}

function stepsOf(item: ImportCaseItem) {
  return (item.steps ?? []).map((step) => ({ id: '', action: step.action, expectedResult: step.expectedResult ?? null }))
}

/** The next state as the patch `buildCaseVersionChanges` compares against. */
function asPatch(item: ImportCaseItem, base: HistoryCaseBase): UpdateCaseInput['patch'] {
  const template = item.template ?? 'steps'
  return {
    title: item.title,
    description: item.description ?? null,
    preconditions: item.preconditions ?? null,
    priority: item.priority ?? 'medium',
    type: base.type as UpdateCaseInput['patch']['type'],
    assignedTo: item.assignedTo ?? null,
    tags: base.tags,
    template,
    steps: (item.steps ?? []).map((step) => ({ action: step.action, expectedResult: step.expectedResult ?? null })),
    stepsText: item.stepsText ?? null,
    expectedResultText: item.expectedResultText ?? null,
  }
}

/**
 * D2: a case's Testiny states (oldest first) as the Testlane versions to write, oldest first; at most `maxVersions`, the
 * newest kept. Null when a state can't be converted (the case gets the HISTORY_NOT_IMPORTED warning instead).
 * Task-04 D1: the phase asks Testiny for one state more than it keeps (`TESTINY_HISTORY_REQUEST_STEPS`), so states past
 * `TESTINY_HISTORY_MAX_STEPS` are older edits left behind: the oldest are dropped before converting, never written.
 * `trimmed` counts what was left out (dropped states and versions over the cap); above 0 the case gets HISTORY_TRIMMED.
 */
export function testinyHistoryVersions(
  entries: readonly TestinyHistoryEntry[],
  ctx: TestinyCaseContext,
  base: HistoryCaseBase,
  maxVersions: number = CASE_VERSION_CAP,
): { versions: TestinyHistoryVersion[]; trimmed: number } | null {
  const dropped = Math.max(0, entries.length - TESTINY_HISTORY_MAX_STEPS)
  const kept = dropped > 0 ? entries.slice(dropped) : entries
  const items: ImportCaseItem[] = []
  for (const entry of kept) {
    const item = testinyCaseToImportItem(entry.values, ctx).item
    if (!item) return null
    items.push(item)
  }
  const versions: TestinyHistoryVersion[] = []
  for (let i = 0; i + 1 < items.length; i++) {
    const before = asCaseRow(items[i]!, base)
    const beforeSteps = stepsOf(items[i]!)
    const changes = buildCaseVersionChanges(before, beforeSteps, asPatch(items[i + 1]!, base))
    if (changes.length === 0) continue
    const snapshot = buildCaseVersionSnapshot(before, beforeSteps)
    // A historic step has no Testlane id: restoring the version writes it as a new step.
    snapshot.steps = (snapshot.steps ?? []).map(({ id: _id, ...step }) => step)
    const next = kept[i + 1]!
    const editor = next.userId === null ? undefined : ctx.users.get(next.userId)
    versions.push({ snapshot, changes, createdBy: editor?.testlaneUserId ?? null, createdAt: new Date(next.at) })
  }
  const keep = Math.max(0, maxVersions)
  const overCap = Math.max(0, versions.length - keep)
  return { versions: overCap > 0 ? versions.slice(overCap) : versions, trimmed: dropped + overCap }
}

/** What the history phase needs besides the job's phase context. */
export interface HistoryPhaseOptions {
  /** The job's rich-text setting, as the cases phase converted the cases. */
  richText: RichTextMode
  /** The phase's warnings in words (`describeTestinyWarning`; passed in, so this file never imports the job). */
  describeWarning: (code: string) => string
  /** Warning rows kept in the report, as the cases phase keeps them (1,000). */
  warningRowsCap: number
}

/** What a state is converted with: the job's users (editors and owners), no folders or fields (neither is versioned). */
function historyCaseContext(ctx: TestinyPhaseContext, richText: RichTextMode): TestinyCaseContext {
  return {
    folderIdByTestinyId: new Map(),
    testinyFolderIdByCaseId: new Map(),
    users: ctx.users,
    fieldPlan: { fields: [], automationSource: null, warnings: [], notes: [] },
    richText,
  }
}

/**
 * Runs the phase until every created case has its history, or the slice's budget is spent (20,000 versions, or the
 * job's shared budget: its time or a stopping server): returns `'yield'` then, with the cursor saved. Testiny
 * not answering, a refused key or a block is thrown, for the job's own handling. A Testiny without the history route
 * (every read of the first answered batch is 404, and none answered before) ends the phase with one warning; a 404
 * for one case once the route is known (a case deleted in Testiny since) is that case's warning, like any unreadable
 * history.
 */
export async function runHistoryPhase(ctx: TestinyPhaseContext, testinyProjectId: number, options: HistoryPhaseOptions): Promise<PhaseOutcome> {
  const { client, row, progress } = ctx
  const caseCtx = historyCaseContext(ctx, options.richText)
  let sliceVersions = 0
  let warningRowsKept = progress.errors.filter((e) => isImportWarningMessage(e.message)).length

  for (;;) {
    const batch = await db
      .select({ id: testCases.id, externalId: testCases.externalId, externalSource: testCases.externalSource, title: testCases.title, type: testCases.type, tags: testCases.tags })
      .from(importCreatedCases)
      .innerJoin(testCases, eq(testCases.id, importCreatedCases.caseId))
      .where(and(eq(importCreatedCases.jobId, row.id), progress.historyAfterId ? gt(importCreatedCases.caseId, progress.historyAfterId) : undefined))
      .orderBy(asc(importCreatedCases.caseId))
      .limit(HISTORY_BATCH)
    if (batch.length === 0) return 'done'

    const testinyIdOf = new Map<string, number>()
    for (const c of batch) {
      const id = c.externalSource === 'testiny' ? Number(c.externalId) : NaN
      if (Number.isInteger(id) && id > 0) testinyIdOf.set(c.id, id)
    }
    const read = await client.caseHistory([...testinyIdOf.values()], testinyProjectId)
    const history = read.history
    if (!progress.historyRouteSeen && read.answered === 0 && read.notFound.length > 0) {
      // Testiny has never answered a history read and 404s this whole batch: no history route. One warning, and done.
      const warning: ImportErrorRow = { row: 0, message: `Warning: ${options.describeWarning('HISTORY_UNAVAILABLE')}` }
      progress.warningCount += 1
      if (warningRowsKept < options.warningRowsCap) progress.errors.push(warning)
      progress.historyAfterId = batch[batch.length - 1]!.id
      return 'done'
    }

    // Task-03: the batch's editors who aren't in the organisation become deactivated users, once per batch, as the
    // cases' owners and the comments' authors do; `ensureUsers` sets each on `ctx.users`, which the conversion reads.
    // Its warnings land in the progress this batch's transaction writes. A state with no editor (null) stays unnamed.
    await ctx.ensureUsers([...history.values()].flatMap((entries) => entries.map((entry) => entry.userId)))
    warningRowsKept = progress.errors.filter((e) => isImportWarningMessage(e.message)).length

    const existing = await db
      .select({ caseId: caseVersions.caseId, n: sql<number>`COUNT(*)` })
      .from(caseVersions)
      .where(inArray(caseVersions.caseId, batch.map((c) => c.id)))
      .groupBy(caseVersions.caseId)
    const existingCount = new Map(existing.map((r) => [r.caseId, Number(r.n)]))

    const writes: Array<{ caseId: string; shift: number; rows: NewCaseVersion[] }> = []
    const warnings: ImportErrorRow[] = []
    let batchVersions = 0
    for (const c of batch) {
      const testinyId = testinyIdOf.get(c.id)
      const entries = testinyId === undefined ? undefined : history.get(testinyId)
      const warn = (code: string) => warnings.push({ row: 0, message: `Warning: ${options.describeWarning(code)}`, title: c.title.slice(0, 200), externalId: c.externalId ?? undefined })
      if (!entries) {
        warn('HISTORY_NOT_IMPORTED')
        continue
      }
      const held = existingCount.get(c.id) ?? 0
      const converted = testinyHistoryVersions(entries, caseCtx, { type: c.type, tags: (c.tags as string[] | null) ?? [] }, CASE_VERSION_CAP - held)
      if (!converted) {
        warn('HISTORY_NOT_IMPORTED')
        continue
      }
      if (converted.trimmed > 0) warn(`HISTORY_TRIMMED:${converted.versions.length}`)
      if (converted.versions.length === 0) continue
      const rows: NewCaseVersion[] = converted.versions.map((v, i) => ({
        id: createId(),
        caseId: c.id,
        versionNo: i + 1,
        snapshot: v.snapshot,
        changes: v.changes,
        createdBy: v.createdBy,
        createdAt: v.createdAt,
      }))
      writes.push({ caseId: c.id, shift: held > 0 ? rows.length : 0, rows })
      batchVersions += rows.length
    }

    // The batch's versions, its warnings and the cursor past it, together (a crash re-reads the batch and writes it
    // once). Not through `ctx.warn` and `ctx.save`, which write the progress apart from the versions.
    const next: TestinyImportProgress = {
      ...progress,
      historyAfterId: batch[batch.length - 1]!.id,
      historyVersions: (progress.historyVersions ?? 0) + batchVersions,
      historyCases: (progress.historyCases ?? 0) + batch.length,
      historyRouteSeen: progress.historyRouteSeen || read.answered > 0,
      warningCount: progress.warningCount + warnings.length,
      errors: [...progress.errors],
    }
    // BUG-347: Testiny answered this batch, so an outage it met is over.
    delete next.outageSince
    for (const warning of warnings) {
      if (warningRowsKept >= options.warningRowsCap) break
      next.errors.push(warning)
      warningRowsKept += 1
    }
    next.message = `Bringing each case's edit history from Testiny… ${next.historyCases!.toLocaleString('en-US')} cases`
    await db.transaction(async (tx) => {
      for (const write of writes) {
        // cv_case_version_unique: move the import's own versions up first, highest first, so no number is held twice.
        if (write.shift > 0) {
          await tx.execute(sql`UPDATE case_versions SET version_no = version_no + ${write.shift} WHERE case_id = ${write.caseId} ORDER BY version_no DESC`)
        }
        await tx.insert(caseVersions).values(write.rows)
      }
      await tx.update(bulkJobs).set({ progressPayload: next as unknown as Record<string, unknown>, lockedAt: new Date() }).where(eq(bulkJobs.id, row.id))
    })
    delete progress.outageSince
    Object.assign(progress, next)
    sliceVersions += batchVersions

    // The job's shared budget stops the slice on its time or a stopping server; the cases it counts are the cases
    // phase's pages, so a history read isn't one (or a small import would take a second slice, and read Testiny's users
    // again). This phase's own cap counts the versions written.
    if (sliceVersions >= testinyHistoryLimits.sliceVersions || ctx.spend(0)) {
      // A short batch was the last: nothing left to read, so no need to come back.
      if (batch.length < HISTORY_BATCH) return 'done'
      return 'yield'
    }
  }
}
