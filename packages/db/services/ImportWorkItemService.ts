/**
 * ImportWorkItemService — the import's Testiny work items (WI-151, Testiny import R12): Jira issues as Testlane
 * requirements and defects, made from the importer's cached Jira fields. Never calls Jira, so it works whether or
 * not the project has a Jira integration.
 *
 * Import permission only, checked once per request (the route checks it before the body too). Same envelope as the
 * R10 bulk endpoints (`ImportBulkService.ts`): up to 500 items, one outcome per item, each item in its own
 * transaction, so one failing item never fails the rest and the project's ref counter is never held across the batch.
 */

import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import {
  caseDefects,
  caseRequirements,
  defects,
  projects,
  requirements,
  runDefectLinks,
  testCases,
  testRunCases,
  testRuns,
} from '../schema'
import { db } from '../src/index'
import { assertNoJobOnReadScopes } from '../src/bulk-jobs/job-guard'
import { summarize, type BulkItemResult, type BulkSummary } from '../src/import/bulk-result'
import {
  assertImportWrite,
  IMPORT_ROUTE_PERMISSION_MESSAGE,
  ImportFieldError,
  importAuditMetadata,
  isDuplicateKeyOn,
  parseImportDate,
  suppliedImportFields,
  unknownUserError,
  usersInActorOrg,
} from '../src/import/import-fields'
import { logger } from '../src/logger'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { recordAudit, recordAuditMany } from './AuditService'
import { DefectServiceError, generateDefectRef } from './DefectService'
import { UpdateCaseResultError } from './ExecutionService'
import { itemError } from './ImportBulkService'
import { assertRunWritable } from './RecycleBinService'
import { generateRequirementRef, RequirementServiceError } from './RequirementService'

export type { BulkItemResult, BulkSummary } from '../src/import/bulk-result'

export type WorkItemKind = 'requirement' | 'defect'

/** One Testiny work item (a Jira issue Testiny cached). R12.1. */
export interface ImportWorkItem {
  kind: WorkItemKind
  externalSource: string
  externalId: string
  /** Testiny's cached Jira summary; absent → the key stands in as the title (and no summary is cached). */
  title?: string
  /** The Jira key (`PRJB-830`). A row without one is hidden from the Defects and Requirements lists (VF-33k). */
  externalKey?: string
  externalUrl?: string
  externalType?: string
  externalStatus?: string
  /** Import-only: the row's original creation date and author (a user of the actor's org). */
  createdAt?: string
  createdBy?: string
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A per-item failure: this service's own codes first, then the shared mapping of the R10 endpoints. */
function workItemError(index: number, err: unknown, context: Record<string, unknown>): BulkItemResult {
  if ((err instanceof RequirementServiceError || err instanceof DefectServiceError) && err.code !== 'TRANSACTION_FAILED') {
    return { index, status: 'error', code: err.code, message: err.message }
  }
  return itemError(index, err, context)
}

/** The project, once for the whole request (404 rather than one error per item). */
async function assertProject(projectId: string): Promise<void> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!row) throw new RequirementServiceError('Project not found.', 'PROJECT_NOT_FOUND')
}

/** The two kinds behind one shape: their table's columns, ref minting, audit action and unique index. */
const KINDS = {
  requirement: {
    table: requirements,
    ref: requirements.requirementRef,
    mintRef: generateRequirementRef,
    entityType: 'requirement',
    action: 'requirement.jira_linked',
    refMetaKey: 'requirementRef',
    externalUnique: 'req_project_external_unique',
  },
  defect: {
    table: defects,
    ref: defects.defectRef,
    mintRef: generateDefectRef,
    entityType: 'defect',
    action: 'defect.jira_linked',
    refMetaKey: 'defectRef',
    externalUnique: 'def_project_external_unique',
  },
} as const

type Found = { id: string; ref: string }

/** The row of that kind with this external ID pair, if any. */
async function findByExternalRef(
  client: Tx | typeof db,
  kind: WorkItemKind,
  projectId: string,
  ref: { externalSource: string; externalId: string },
): Promise<Found | null> {
  const k = KINDS[kind]
  const [row] = await client
    .select({ id: k.table.id, ref: k.ref })
    .from(k.table)
    .where(
      and(
        eq(k.table.projectId, projectId),
        eq(k.table.externalSource, ref.externalSource),
        eq(k.table.externalId, ref.externalId),
      ),
    )
    .limit(1)
  return row ?? null
}

/**
 * The project's row of that kind with this Jira key, native or imported. Several (the Jira link flow can make
 * duplicates, N-BUG-23/24): the oldest by `created_at`, then by the ref's number. The key compares with the
 * column's collation (case-insensitive), so it is not lower-cased here.
 */
async function findByExternalKey(client: Tx, kind: WorkItemKind, projectId: string, externalKey: string): Promise<Found | null> {
  const k = KINDS[kind]
  const [row] = await client
    .select({ id: k.table.id, ref: k.ref })
    .from(k.table)
    .where(and(eq(k.table.projectId, projectId), eq(k.table.externalKey, externalKey)))
    // REQ-<n> / DEF-<n>: both prefixes are 4 characters.
    .orderBy(asc(k.table.createdAt), sql`CAST(SUBSTRING(${k.ref}, 5) AS UNSIGNED)`, asc(k.ref))
    .limit(1)
  return row ?? null
}

/**
 * Create Testiny's work items as Testlane requirements and defects (R12.1). Per item, in its own transaction: the same
 * external ID pair → `existing` (`matchedBy: "externalId"`); else the same Jira key in the project → `existing`
 * (`matchedBy: "externalKey"`); else a new `source: 'jira'` row → `created`. A matched row is returned unchanged.
 */
export async function importWorkItemsBulk(input: {
  actorId: string
  projectId: string
  items: ImportWorkItem[]
}): Promise<BulkSummary> {
  const { actorId, projectId, items } = input
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  await assertProject(projectId)
  const kinds = new Set(items.map((item) => item.kind))
  if (kinds.has('requirement')) await assertPermission(actorId, projectId, 'requirements', 'edit')
  if (kinds.has('defect')) await assertPermission(actorId, projectId, 'defects', 'edit')
  const knownUsers = await usersInActorOrg(actorId, items.flatMap((item) => (item.createdBy ? [item.createdBy] : [])))

  const results: BulkItemResult[] = []
  for (const [index, item] of items.entries()) {
    try {
      results.push({ index, ...(await importOneWorkItem(actorId, projectId, item, knownUsers)), externalId: item.externalId })
    } catch (err) {
      results.push({
        ...workItemError(index, err, { projectId, externalId: item.externalId }),
        externalId: item.externalId,
      })
    }
  }
  return summarize(results)
}

async function importOneWorkItem(
  actorId: string,
  projectId: string,
  item: ImportWorkItem,
  knownUsers: Set<string>,
): Promise<Omit<BulkItemResult, 'index'>> {
  const k = KINDS[item.kind]
  const externalKey = item.externalKey || undefined
  const title = item.title || externalKey
  if (!title) {
    throw new ImportFieldError('VALIDATION_ERROR', 'A work item needs a title or an externalKey.')
  }
  if (item.createdBy && !knownUsers.has(item.createdBy)) throw unknownUserError(item.createdBy)
  const createdAt = item.createdAt !== undefined ? parseImportDate(item.createdAt, 'createdAt') : new Date()
  const pair = { externalSource: item.externalSource, externalId: item.externalId }

  try {
    return await db.transaction(async (tx) => {
      const byPair = await findByExternalRef(tx, item.kind, projectId, pair)
      if (byPair) return { status: 'existing', id: byPair.id, ref: byPair.ref, matchedBy: 'externalId' } as const
      if (externalKey) {
        const byKey = await findByExternalKey(tx, item.kind, projectId, externalKey)
        if (byKey) return { status: 'existing', id: byKey.id, ref: byKey.ref, matchedBy: 'externalKey' } as const
      }

      const id = createId()
      const ref = await k.mintRef(tx, projectId)
      // A key standing in as the title is never cached as Jira's summary.
      const externalSummary = item.title && item.title !== externalKey ? item.title : null
      const row = {
        id,
        projectId,
        title,
        description: null,
        source: 'jira' as const,
        externalKey: externalKey ?? null,
        externalUrl: item.externalUrl ?? null,
        externalSummary,
        externalStatus: item.externalStatus ?? null,
        externalType: item.externalType ?? null,
        externalPriority: null,
        externalAssignee: null,
        // WI-154: Testiny has names only, no Jira status category or type level.
        externalStatusCategory: null,
        externalTypeLevel: null,
        lastSyncedAt: null,
        createdBy: item.createdBy ?? actorId,
        createdAt,
        updatedAt: createdAt,
        ...pair,
      }
      // The local columns at the Jira link flow's values (linkRequirementFromJira, linkDefectFromJira).
      if (item.kind === 'requirement') {
        await tx.insert(requirements).values({ ...row, requirementRef: ref, status: 'draft' })
      } else {
        await tx.insert(defects).values({ ...row, defectRef: ref, status: 'open', severity: 'medium' })
      }
      await recordAudit(
        {
          projectId,
          entityType: k.entityType,
          entityId: id,
          action: k.action,
          actorId,
          newValue: {
            externalKey: externalKey ?? null,
            externalUrl: item.externalUrl ?? null,
            externalSummary,
            externalStatus: item.externalStatus ?? null,
          },
          metadata: importAuditMetadata(
            { [k.refMetaKey]: ref },
            {
              importSupplied: ['externalSource', 'externalId', ...suppliedImportFields(item, ['createdAt', 'createdBy'])],
              ...pair,
            },
          ),
        },
        tx,
      )
      return { status: 'created', id, ref } as const
    })
  } catch (err) {
    // A concurrent create with the same external ID won the race: answer with its row.
    if (isDuplicateKeyOn(err, k.externalUnique)) {
      const found = await findByExternalRef(db, item.kind, projectId, pair)
      if (found) return { status: 'existing', id: found.id, ref: found.ref, matchedBy: 'externalId' }
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// R12.2 / R12.6: links from test cases to work items, set-based
// ---------------------------------------------------------------------------

/** One link from a test case to a work item of the same project (R12.2). */
export interface ImportCaseWorkItemLink {
  testCaseId: string
  workItemId: string
  kind: WorkItemKind
  /** Import-only: the link's original date (Testiny's), else now. */
  createdAt?: string
}

/** The two link tables behind one shape. */
const LINK_KINDS = {
  requirement: {
    table: caseRequirements,
    workItemId: caseRequirements.requirementId,
    action: 'requirement.case_links_imported',
  },
  defect: {
    table: caseDefects,
    workItemId: caseDefects.defectId,
    action: 'defect.case_links_imported',
  },
} as const

const pairKey = (testCaseId: string, workItemId: string) => `${testCaseId}|${workItemId}`

type NewLink = { index: number; id: string; testCaseId: string; workItemId: string; createdAt: Date }

/** A foreign-key failure on insert (MySQL 1452): a case or work item went away after it was read. */
function isForeignKeyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { errno?: unknown; cause?: unknown }
  return e.errno === 1452 || (e.cause !== undefined && isForeignKeyError(e.cause))
}

/** The pairs of this kind already linked among these cases and work items: pair key → link row id. */
async function existingLinks(
  client: Tx | typeof db,
  kind: WorkItemKind,
  caseIds: string[],
  workItemIds: string[],
): Promise<Map<string, string>> {
  const k = LINK_KINDS[kind]
  const found = new Map<string, string>()
  if (caseIds.length === 0 || workItemIds.length === 0) return found
  const rows = await client
    .select({ id: k.table.id, testCaseId: k.table.testCaseId, workItemId: k.workItemId })
    .from(k.table)
    .where(and(inArray(k.table.testCaseId, caseIds), inArray(k.workItemId, workItemIds)))
  for (const row of rows) found.set(pairKey(row.testCaseId, row.workItemId), row.id)
  return found
}

/** The batch's summary audit row for one kind: one per call, not one per link (R12.6). */
async function recordLinkBatchAudit(
  client: Tx | typeof db,
  input: { actorId: string; projectId: string; kind: WorkItemKind; created: number; existing: number; importSupplied: string[] },
): Promise<void> {
  if (input.created === 0) return
  await recordAudit(
    {
      projectId: input.projectId,
      entityType: 'project',
      entityId: input.projectId,
      action: LINK_KINDS[input.kind].action,
      actorId: input.actorId,
      newValue: { created: input.created, existing: input.existing },
      metadata: importAuditMetadata(undefined, { importSupplied: input.importSupplied }),
    },
    client === db ? undefined : (client as Tx),
  )
}

/**
 * Link test cases to work items, up to 500 links a call (R12.2), set-based (R12.6): one read of the batch's cases,
 * one of its work items and one of its existing pairs per kind; then one transaction with one multi-row insert and
 * one summary audit row per kind. Outcomes in request order: `created`, `existing` (already linked, or made by an
 * earlier item of this batch), or `CASE_NOT_FOUND` / `WORK_ITEM_NOT_FOUND` / `INVALID_IMPORT_DATE`. If the insert
 * hits a foreign-key error (a case or work item deleted after the read), the batch's new links are written one at a
 * time instead, so only the bad item fails. While a background job holds the folder of any listed case of this project,
 * the whole call is refused with `JOB_IN_PROGRESS` and nothing is written (BUG-380).
 */
export async function importCaseWorkItemLinksBulk(input: {
  actorId: string
  projectId: string
  items: ImportCaseWorkItemLink[]
  /**
   * WI-186: the in-app Testiny import's own job, whose folders it holds while it links them (task-01 D4). Its hold is
   * skipped; every other job's still refuses. The HTTP routes never pass it.
   */
  exceptJobId?: string
  /** Specs only: runs after the reads, before the write (to delete a case in between). */
  beforeWrite?: () => Promise<void>
}): Promise<BulkSummary> {
  const { actorId, projectId, items } = input
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  await assertProject(projectId)
  const kinds = [...new Set(items.map((item) => item.kind))]
  if (kinds.includes('requirement')) await assertPermission(actorId, projectId, 'requirements', 'edit')
  if (kinds.includes('defect')) await assertPermission(actorId, projectId, 'defects', 'edit')

  const caseIds = [...new Set(items.map((item) => item.testCaseId))]
  const caseRows = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(inArray(testCases.id, caseIds), eq(testCases.projectId, projectId)))
  const knownCases = new Set(caseRows.map((row) => row.id))
  // BUG-380 (testlane-shared §1): while a background job holds any of this project's listed cases, the whole call is
  // refused (409 JOB_IN_PROGRESS) before anything is read or written; the import tool resends it once the job ends.
  // Only this project's cases are passed, so another project's id stays CASE_NOT_FOUND.
  await assertNoJobOnReadScopes({
    projectId,
    projectWide: false,
    folderIds: [],
    folderTrees: [],
    caseIds: [...knownCases],
    exceptJobId: input.exceptJobId,
  })

  const knownWorkItems = new Map<WorkItemKind, Set<string>>()
  const linked = new Map<WorkItemKind, Map<string, string>>()
  for (const kind of kinds) {
    const table = KINDS[kind].table
    const ids = [...new Set(items.filter((item) => item.kind === kind).map((item) => item.workItemId))]
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(and(inArray(table.id, ids), eq(table.projectId, projectId)))
    knownWorkItems.set(kind, new Set(rows.map((row) => row.id)))
    linked.set(kind, await existingLinks(db, kind, [...knownCases], rows.map((row) => row.id)))
  }

  const results: BulkItemResult[] = []
  const toInsert = new Map<WorkItemKind, NewLink[]>(kinds.map((kind) => [kind, []]))
  const now = new Date()
  for (const [index, item] of items.entries()) {
    try {
      if (!knownCases.has(item.testCaseId)) {
        results.push({ index, status: 'error', code: 'CASE_NOT_FOUND', message: `Test case ${item.testCaseId} is not in this project.` })
        continue
      }
      if (!knownWorkItems.get(item.kind)!.has(item.workItemId)) {
        results.push({
          index,
          status: 'error',
          code: 'WORK_ITEM_NOT_FOUND',
          message: `No ${item.kind} ${item.workItemId} in this project.`,
        })
        continue
      }
      const createdAt = item.createdAt !== undefined ? parseImportDate(item.createdAt, 'createdAt') : now
      const key = pairKey(item.testCaseId, item.workItemId)
      const already = linked.get(item.kind)!.get(key)
      if (already) {
        results.push({ index, status: 'existing', id: already })
        continue
      }
      const id = createId()
      linked.get(item.kind)!.set(key, id)
      toInsert.get(item.kind)!.push({ index, id, testCaseId: item.testCaseId, workItemId: item.workItemId, createdAt })
      results.push({ index, status: 'created', id })
    } catch (err) {
      results.push(workItemError(index, err, { projectId, testCaseId: item.testCaseId, workItemId: item.workItemId }))
    }
  }

  const importSupplied = items.some((item) => item.createdAt !== undefined) ? ['createdAt'] : []
  const pending = kinds.filter((kind) => toInsert.get(kind)!.length > 0)
  if (pending.length > 0) {
    await input.beforeWrite?.()
    try {
      await db.transaction(async (tx) => {
        for (const kind of pending) {
          const links = toInsert.get(kind)!
          await insertLinks(tx, kind, links)
          // A concurrent identical link won (the insert's duplicate-key no-op): answer with its row instead.
          const actual = await existingLinks(
            tx,
            kind,
            [...new Set(links.map((l) => l.testCaseId))],
            [...new Set(links.map((l) => l.workItemId))],
          )
          let raced = 0
          for (const link of links) {
            const id = actual.get(pairKey(link.testCaseId, link.workItemId))
            if (id && id !== link.id) {
              results[link.index] = { index: link.index, status: 'existing', id }
              raced += 1
            }
          }
          await recordLinkBatchAudit(tx, {
            actorId,
            projectId,
            kind,
            created: links.length - raced,
            existing: countExisting(results, items, kind),
            importSupplied,
          })
        }
      })
    } catch (err) {
      if (!isForeignKeyError(err)) throw err
      // Fallback: one insert per new link, so only the link whose case or work item went away fails.
      for (const kind of pending) {
        let created = 0
        for (const link of toInsert.get(kind)!) {
          try {
            await insertLinks(db, kind, [link])
            created += 1
          } catch (linkErr) {
            results[link.index] = workItemError(link.index, linkErr, {
              projectId,
              testCaseId: link.testCaseId,
              workItemId: link.workItemId,
            })
          }
        }
        logger.warn('[ImportWorkItemService] case link batch fell back to single inserts', { projectId, kind, created })
        await recordLinkBatchAudit(db, {
          actorId,
          projectId,
          kind,
          created,
          existing: countExisting(results, items, kind),
          importSupplied,
        })
      }
    }
  }
  return summarize(results)
}

/** The batch's `existing` outcomes of one kind. */
function countExisting(results: BulkItemResult[], items: ImportCaseWorkItemLink[], kind: WorkItemKind): number {
  return results.filter((r) => items[r.index].kind === kind && r.status === 'existing').length
}

/** One multi-row insert; an identical pair already there is a no-op (never `INSERT IGNORE`, which hides FK errors). */
async function insertLinks(client: Tx | typeof db, kind: WorkItemKind, links: NewLink[]): Promise<void> {
  if (kind === 'requirement') {
    await client
      .insert(caseRequirements)
      .values(links.map((l) => ({ id: l.id, testCaseId: l.testCaseId, requirementId: l.workItemId, createdAt: l.createdAt })))
      .onDuplicateKeyUpdate({ set: { id: sql`id` } })
  } else {
    await client
      .insert(caseDefects)
      .values(links.map((l) => ({ id: l.id, testCaseId: l.testCaseId, defectId: l.workItemId, createdAt: l.createdAt })))
      .onDuplicateKeyUpdate({ set: { id: sql`id` } })
  }
}

// ---------------------------------------------------------------------------
// R12.3: defect links on imported results
// ---------------------------------------------------------------------------

/** One defect link on a run case of an imported run (R12.3). Exactly one of `defectId` or `defectRef`. */
export interface ImportRunDefectLink {
  testRunCaseId: string
  /** A defect of the run's project (§5.16's `id`): the link stores its `DEF-<n>` and, by default, its URL. */
  defectId?: string
  /** A free-text external ref (a Jira key Testlane has no defect row for). */
  defectRef?: string
  defectUrl?: string
  /** Import-only: who linked it (a user of the actor's org) and when; default the actor and now. */
  linkedBy?: string
  linkedAt?: string
}

/** What makes two links of one run case the same link: the defect, or the free-text ref of an external one. */
function runLinkKey(testRunCaseId: string, link: { defectId: string | null; defectRef: string }): string {
  // An external ref compares as the column does (case-insensitive collation).
  return link.defectId ? `${testRunCaseId}|id:${link.defectId}` : `${testRunCaseId}|ref:${link.defectRef.toLowerCase()}`
}

/** The run, as the results import checks it: in the project, writable, active (else the whole request is refused). */
function assertRunTakesLinks(run: { status: string } | undefined): asserts run {
  if (!run || run.status !== 'active') {
    throw new UpdateCaseResultError(
      `Cannot import defect links on run with status '${run?.status ?? 'missing'}'. Only active runs take them; add links before sealing.`,
      'RUN_NOT_EXECUTABLE',
    )
  }
}

/**
 * Add Testiny's result-level defect links to a run before it is sealed (R12.3), up to 500 a call. A link already
 * on the run case (same defect, or same free-text ref), linked or unlinked, is `existing` and nothing is written:
 * a re-send never brings back a link someone removed. The new links go in one transaction: one multi-row insert
 * and one `defect.linked` audit row per link.
 */
export async function importRunDefectLinksBulk(input: {
  actorId: string
  projectId: string
  testRunId: string
  items: ImportRunDefectLink[]
}): Promise<BulkSummary> {
  const { actorId, projectId, testRunId, items } = input
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  await assertPermission(actorId, projectId, 'defects', 'edit')
  const [run] = await db
    .select({ runRef: testRuns.runRef, status: testRuns.status, projectId: testRuns.projectId, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(eq(testRuns.id, testRunId))
    .limit(1)
  if (!run || run.projectId !== projectId) throw new UpdateCaseResultError(`Test run not found: ${testRunId}`, 'RUN_NOT_FOUND')
  await assertRunWritable({ id: testRunId, recycledAt: run.recycledAt })
  assertRunTakesLinks(run)

  const knownUsers = await usersInActorOrg(actorId, items.flatMap((item) => (item.linkedBy ? [item.linkedBy] : [])))
  const runCaseIds = [...new Set(items.map((item) => item.testRunCaseId))]
  const runCaseRows = await db
    .select({ id: testRunCases.id, snapshotCaseRef: testRunCases.snapshotCaseRef })
    .from(testRunCases)
    .where(and(inArray(testRunCases.id, runCaseIds), eq(testRunCases.testRunId, testRunId)))
  const runCases = new Map(runCaseRows.map((row) => [row.id, row.snapshotCaseRef]))
  const defectIds = [...new Set(items.flatMap((item) => (item.defectId ? [item.defectId] : [])))]
  const defectRows =
    defectIds.length === 0
      ? []
      : await db
          .select({ id: defects.id, defectRef: defects.defectRef, externalUrl: defects.externalUrl })
          .from(defects)
          .where(and(inArray(defects.id, defectIds), eq(defects.projectId, projectId)))
  const knownDefects = new Map(defectRows.map((row) => [row.id, row]))
  // Every link of these run cases, unlinked ones too.
  const present = new Set<string>()
  if (runCases.size > 0) {
    const rows = await db
      .select({ testRunCaseId: runDefectLinks.testRunCaseId, defectId: runDefectLinks.defectId, defectRef: runDefectLinks.defectRef })
      .from(runDefectLinks)
      .where(inArray(runDefectLinks.testRunCaseId, [...runCases.keys()]))
    for (const row of rows) present.add(runLinkKey(row.testRunCaseId, row))
  }

  const results: BulkItemResult[] = []
  const newLinks: Array<{
    row: typeof runDefectLinks.$inferInsert
    snapshotCaseRef: string
    importSupplied: string[]
  }> = []
  const now = new Date()
  for (const [index, item] of items.entries()) {
    try {
      if ((item.defectId === undefined) === (item.defectRef === undefined)) {
        throw new ImportFieldError('VALIDATION_ERROR', 'Send exactly one of defectId or defectRef.')
      }
      const snapshotCaseRef = runCases.get(item.testRunCaseId)
      if (snapshotCaseRef === undefined) {
        results.push({ index, status: 'error', code: 'CASE_NOT_FOUND', message: `Run case ${item.testRunCaseId} is not in this run.` })
        continue
      }
      const defect = item.defectId ? knownDefects.get(item.defectId) : undefined
      if (item.defectId && !defect) {
        results.push({ index, status: 'error', code: 'DEFECT_NOT_FOUND', message: `Defect not found in this project: ${item.defectId}` })
        continue
      }
      if (item.linkedBy && !knownUsers.has(item.linkedBy)) throw unknownUserError(item.linkedBy)
      const linkedAt = item.linkedAt !== undefined ? parseImportDate(item.linkedAt, 'linkedAt') : now
      // With defectId the link carries the defect's DEF-<n>, as the native internal-defect path writes it.
      const defectRef = defect ? defect.defectRef : item.defectRef!
      const key = runLinkKey(item.testRunCaseId, { defectId: defect?.id ?? null, defectRef })
      if (present.has(key)) {
        results.push({ index, status: 'existing' })
        continue
      }
      present.add(key)
      const id = createId()
      newLinks.push({
        row: {
          id,
          testRunCaseId: item.testRunCaseId,
          defectRef,
          defectId: defect?.id ?? null,
          defectUrl: item.defectUrl ?? defect?.externalUrl ?? null,
          linkedBy: item.linkedBy ?? actorId,
          linkedAt,
        },
        snapshotCaseRef,
        importSupplied: suppliedImportFields(item, ['linkedBy', 'linkedAt']),
      })
      results.push({ index, status: 'created', id })
    } catch (err) {
      results.push(workItemError(index, err, { testRunId, testRunCaseId: item.testRunCaseId }))
    }
  }

  if (newLinks.length > 0) {
    await db.transaction(async (tx) => {
      // The run was checked once; it may have been sealed or binned since. A shared lock keeps it as it is until commit.
      const [current] = await tx
        .select({ status: testRuns.status, recycledAt: testRuns.recycledAt })
        .from(testRuns)
        .where(eq(testRuns.id, testRunId))
        .for('share')
      if (current) await assertRunWritable({ id: testRunId, recycledAt: current.recycledAt })
      assertRunTakesLinks(current)
      await tx.insert(runDefectLinks).values(newLinks.map((link) => link.row))
      await recordAuditMany(
        newLinks.map((link) => ({
          projectId,
          entityType: 'run_defect_link',
          entityId: link.row.id!,
          action: 'defect.linked',
          actorId,
          newValue: { defectRef: link.row.defectRef, defectUrl: link.row.defectUrl ?? null },
          metadata: importAuditMetadata(
            { testRunId, runRef: run.runRef, testRunCaseId: link.row.testRunCaseId, snapshotCaseRef: link.snapshotCaseRef },
            { importSupplied: link.importSupplied },
          ),
        })),
        tx,
      )
    })
  }
  return summarize(results)
}
