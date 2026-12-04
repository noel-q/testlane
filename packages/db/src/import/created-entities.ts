/**
 * BUG-466 (part 2, D2): the test plans, milestones, requirements and defects a Testiny `import_run` created live in
 * `import_created_entities`, one row each, not in the job's progress, which is rewritten after every page. The phases
 * write each id right after its create (`TestinyPhaseContext.recordCreated`); the rollback and the running import's
 * hold read them back. Built as `created-cases.ts` is for the cases.
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { defects, importCreatedEntities, milestones, requirements, testPlans } from '../../schema'
import { db } from '../index'
import { TESTINY_EXTERNAL_SOURCE } from '../testiny/case-to-import-item'
import { chunk } from '../utils/chunk'

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

export type CreatedEntityKind = 'plan' | 'milestone' | 'requirement' | 'defect'

export const CREATED_ENTITY_KINDS: readonly CreatedEntityKind[] = ['plan', 'milestone', 'requirement', 'defect']

/**
 * The progress keys BUG-466 part 1 kept these ids under, before the table. A job saved then still carries them: a
 * running one moves them into the table on its next slice (`claimProgress`), and the rollback reads a finished one's.
 */
export const LEGACY_CREATED_ID_KEYS: Readonly<Record<CreatedEntityKind, string>> = {
  plan: 'createdPlanIds',
  milestone: 'createdMilestoneIds',
  requirement: 'createdRequirementIds',
  defect: 'createdDefectIds',
}

/** Up to this many ids per statement. */
const INSERT_BATCH = 1_000

/** Records created ids of one kind for a job. Duplicates are ignored, so a re-run page or slice writes nothing twice. */
export async function recordImportCreatedEntities(
  tx: DbOrTx,
  jobId: string,
  kind: CreatedEntityKind,
  ids: readonly string[],
): Promise<void> {
  const unique = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)))
  for (const part of chunk(unique, INSERT_BATCH)) {
    await tx
      .insert(importCreatedEntities)
      .values(part.map((entityId) => ({ jobId, kind, entityId })))
      .onDuplicateKeyUpdate({ set: { entityId: sql`entity_id` } })
  }
}

/** Every id of one kind the job recorded as created. */
export async function listImportCreatedEntityIds(jobId: string, kind: CreatedEntityKind): Promise<string[]> {
  const rows = await db
    .select({ entityId: importCreatedEntities.entityId })
    .from(importCreatedEntities)
    .where(and(eq(importCreatedEntities.jobId, jobId), eq(importCreatedEntities.kind, kind)))
    .orderBy(asc(importCreatedEntities.entityId))
  return rows.map((row) => row.entityId)
}

/** The legacy id lists in a saved progress, by kind (empty for a kind it doesn't hold). */
export function legacyCreatedEntityIds(progressPayload: unknown): Record<CreatedEntityKind, string[]> {
  const progress = (progressPayload ?? {}) as Record<string, unknown>
  const out = {} as Record<CreatedEntityKind, string[]>
  for (const kind of CREATED_ENTITY_KINDS) {
    const list = progress[LEGACY_CREATED_ID_KEYS[kind]]
    out[kind] = Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
  }
  return out
}

/** BUG-466 (D4): the kinds a phase notes in `progress.pendingCreates` (the work-items phase notes both work item kinds). */
export type PendingCreatesKind = 'plans' | 'milestones' | 'workItems'

const KINDS_OF_NOTE: Readonly<Record<PendingCreatesKind, readonly CreatedEntityKind[]>> = {
  plans: ['plan'],
  milestones: ['milestone'],
  workItems: ['requirement', 'defect'],
}

const TABLE_OF_KIND = { plan: testPlans, milestone: milestones, requirement: requirements, defect: defects } as const

/**
 * BUG-466 part 2 (the second review note on !218): the project's rows of a `pendingCreates` note's kind with those
 * Testiny ids. A note only ever lists Testiny ids the project lacked just before the create (part 1, D4), so a row
 * found now was made by the job that wrote the note.
 */
export async function resolvePendingCreates(
  projectId: string,
  note: unknown,
): Promise<Array<{ kind: CreatedEntityKind; id: string }>> {
  const pending = note as { kind?: unknown; externalIds?: unknown } | null | undefined
  const kinds = typeof pending?.kind === 'string' ? KINDS_OF_NOTE[pending.kind as PendingCreatesKind] : undefined
  if (!kinds || !Array.isArray(pending?.externalIds)) return []
  const externalIds = pending.externalIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  const out: Array<{ kind: CreatedEntityKind; id: string }> = []
  for (const kind of kinds) {
    const table = TABLE_OF_KIND[kind]
    for (const part of chunk(externalIds)) {
      const rows = await db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.projectId, projectId), eq(table.externalSource, TESTINY_EXTERNAL_SOURCE), inArray(table.externalId, part)))
      for (const row of rows) out.push({ kind, id: row.id })
    }
  }
  return out
}

/**
 * BUG-466 part 2: what a rollback removes besides cases, folders and fields, by kind, without duplicates: the job's
 * `import_created_entities` rows; the legacy `created*Ids` lists in the progress of a job finished before migration
 * 0091; and a `pendingCreates` note still left when the job ended, resolved by Testiny id (as `importJobCreatedCaseIds`
 * resolves `pendingPage`). A CSV import has none of these, so it gives four empty lists.
 */
export async function importJobCreatedEntities(
  jobId: string,
  progressPayload: unknown,
  projectId: string,
): Promise<Record<CreatedEntityKind, string[]>> {
  const legacy = legacyCreatedEntityIds(progressPayload)
  const fromNote = await resolvePendingCreates(projectId, (progressPayload as { pendingCreates?: unknown } | null)?.pendingCreates)
  const out = {} as Record<CreatedEntityKind, string[]>
  for (const kind of CREATED_ENTITY_KINDS) {
    const noted = fromNote.filter((row) => row.kind === kind).map((row) => row.id)
    out[kind] = Array.from(new Set([...(await listImportCreatedEntityIds(jobId, kind)), ...legacy[kind], ...noted]))
  }
  return out
}

/** BUG-466 part 2: what the rollback hands each kind's removal helper (`recycleImportedPlans` and the rest). */
export interface RemoveImportCreatedInput {
  /** The rollback job's actor, on every audit row. */
  actorId: string | null
  projectId: string
  /** This import job's created ids of the kind (`importJobCreatedEntities`); nothing outside them is touched. */
  ids: readonly string[]
  /** The rollback job: on every audit row (`metadata.importRollbackJobId`). */
  rollbackJobId: string
  /** After each chunk (heartbeat and progress). */
  onChunk?: (result: RemoveImportCreatedResult) => Promise<void>
}

/** Removed now, and kept because something outside the import uses it (or another job holds it). */
export interface RemoveImportCreatedResult {
  removed: number
  kept: number
}

/** Ids per statement when the rollback removes them: thousands of work items, with a heartbeat between chunks. */
export const REMOVE_CHUNK = 500
