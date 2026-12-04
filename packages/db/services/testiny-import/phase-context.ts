/**
 * WI-186: what the Testiny import job hands each phase that runs after the cases (work items, comments, order; WI-187:
 * plans, milestones). The job (`TestinyImportService.ts`) owns the progress and its save; a phase reads and writes
 * through this, so the phase files never import the job (no import cycle).
 */

import { and, eq, inArray } from 'drizzle-orm'
import type { BulkJob } from '../../schema'
import { bulkJobChunks, testCases } from '../../schema'
import { db } from '../../src/index'
import { resolvePendingCreates, type CreatedEntityKind } from '../../src/import/created-entities'
import type { TestinyUserRef } from '../../src/testiny/case-to-import-item'
import { TESTINY_EXTERNAL_SOURCE } from '../../src/testiny/case-to-import-item'
import type { TestinyClient } from '../../src/testiny/client'
import type { TestinyImportProgress } from '../TestinyImportService'

export interface TestinyPhaseContext {
  client: TestinyClient
  row: BulkJob
  actorId: string
  progress: TestinyImportProgress
  /** Testiny user id → the user, matched to Testlane by email (the same map the cases phase uses). */
  users: Map<number, TestinyUserRef>
  /** Writes the progress (and renews the job's lease). */
  save(): Promise<void>
  /** Adds a warning row once (a re-run page answers the same row again), counted in `warningCount`. */
  warn(row: { row: number; message: string; title?: string; externalId?: string }): void
  /**
   * BUG-466 (part 2, D2): records a plan, milestone, requirement or defect this job created (never one it matched or
   * reused) as a row of `import_created_entities`, once. Called right after the create; the `pendingCreates` note
   * covers a crash between the two.
   */
  recordCreated(kind: CreatedEntityKind, id: string): Promise<void>
  /** WI-186 task-04: makes the Testiny users these ids name who aren't in the org (deactivated Viewers), once each. */
  ensureUsers(testinyUserIds: Array<number | null | undefined>): Promise<void>
  /** Counts `cases` against the slice's budget; true once the slice should hand the job back. */
  spend(cases: number): boolean
  /**
   * WI-187 review fix: a selected import's Testiny case ids (the chosen folders' cases and the chosen case IDs, the set
   * the cases phase pages), or null for a whole-project import. Read once per slice.
   */
  selectedCaseIds(): Promise<ReadonlySet<number> | null>
}

/** What a phase returns: finished, or the slice's budget ran out and the next slice carries on from its cursor. */
export type PhaseOutcome = 'done' | 'yield'

/** BUG-466 (D4): the Testiny ids a phase noted before creating them (`TestinyImportProgress.pendingCreates`). */
export interface PendingCreates {
  kind: 'plans' | 'milestones' | 'workItems'
  externalIds: string[]
}

/**
 * BUG-466 part 2 (the second review note on !218): writes this phase's `pendingCreates` note (the caller saves). A note
 * of another kind still there (a crash, then a Testiny refusal that ended that phase before it read its note) is
 * settled first: its Testiny ids found in the project are recorded as created, so overwriting it loses nothing. A note
 * of this phase's own kind is the phase's own business (`pendingCreatesOf`), as before.
 */
export async function notePendingCreates(ctx: TestinyPhaseContext, kind: PendingCreates['kind'], externalIds: string[]): Promise<void> {
  await settleOtherNote(ctx, kind)
  ctx.progress.pendingCreates = { kind, externalIds }
}

/** BUG-466 part 2: clears the note where a phase's save follows its creates; another kind's note is settled first. */
export async function clearPendingCreates(ctx: TestinyPhaseContext, kind: PendingCreates['kind']): Promise<void> {
  await settleOtherNote(ctx, kind)
  delete ctx.progress.pendingCreates
}

async function settleOtherNote(ctx: TestinyPhaseContext, kind: PendingCreates['kind']): Promise<void> {
  const left = ctx.progress.pendingCreates
  if (!left || left.kind === kind) return
  for (const made of await resolvePendingCreates(ctx.row.projectId, left)) await ctx.recordCreated(made.kind, made.id)
  delete ctx.progress.pendingCreates
}

/**
 * BUG-466 (D4): the Testiny ids this phase noted as about to be created by a slice that may have been cut before its
 * next save. One of them found already in the project was made by this job, so it counts as created.
 */
export function pendingCreatesOf(progress: TestinyImportProgress, kind: PendingCreates['kind']): ReadonlySet<string> {
  const pending = progress.pendingCreates
  return new Set(pending && pending.kind === kind ? pending.externalIds : [])
}

/** WI-186 task-03 D2: a `bulk_job_chunks` row of the cases one case page of this job wrote (kept until the job ends). */
export const CASE_ORDER_KIND = 'testiny-case-order'
/** Order rows sit above the case-folder map's chunk indexes (one per Testiny folder). */
export const CASE_ORDER_CHUNK_BASE = 1_000_000_000

/** One written case: its Testlane folder (or Unfiled), Testlane id, Testiny id and Testiny sort index. */
export type CaseOrderEntry = [folderKey: string, caseId: string, testinyId: number, sortIndex: number]

/**
 * Review fix (review, 2026-11-13): the cases this job wrote or matched on its case page `pageNo` (the page's order row),
 * with their Testiny ids and titles. The phases after the cases walk these pages, so a selected import touches only its
 * own cases, never the rest of the project. A page that wrote nothing gives [].
 */
export async function jobCasePage(jobId: string, projectId: string, pageNo: number): Promise<Array<{ id: string; externalId: string; title: string }>> {
  const [chunk] = await db
    .select({ payload: bulkJobChunks.payload })
    .from(bulkJobChunks)
    .where(and(eq(bulkJobChunks.jobId, jobId), eq(bulkJobChunks.chunkIndex, CASE_ORDER_CHUNK_BASE + pageNo)))
    .limit(1)
  const entries = (chunk?.payload as { kind?: unknown; entries?: unknown } | undefined)
  if (!entries || entries.kind !== CASE_ORDER_KIND || !Array.isArray(entries.entries)) return []
  const ids = [...new Set((entries.entries as CaseOrderEntry[]).map((e) => e?.[1]).filter((id): id is string => typeof id === 'string'))]
  if (ids.length === 0) return []
  const rows = await db
    .select({ id: testCases.id, externalId: testCases.externalId, title: testCases.title })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, ids)))
  return rows.filter((r): r is { id: string; externalId: string; title: string } => r.externalId !== null)
}

/** The Testlane case ids of these Testiny ids in the project. */
export async function testlaneCasesOf(projectId: string, externalIds: string[]): Promise<Map<string, string>> {
  if (externalIds.length === 0) return new Map()
  const rows = await db
    .select({ id: testCases.id, externalId: testCases.externalId })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.externalSource, TESTINY_EXTERNAL_SOURCE), inArray(testCases.externalId, externalIds)))
  return new Map(rows.flatMap((r) => (r.externalId ? [[r.externalId, r.id] as const] : [])))
}
