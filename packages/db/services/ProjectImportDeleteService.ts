/**
 * ProjectImportDeleteService — delete a failed import (WI-91, R2).
 *
 * An org admin with the import permission hard-deletes a project the importer
 * created, so a failed or rehearsal import can be rerun from nothing: every row of
 * the project, every attachment object in S3 and the project's own audit rows go;
 * one summary audit row (`project.import_deleted`, project-less) records it.
 *
 * A large project can't go in one request, so the delete runs in time-boxed passes
 * (`IMPORT_DELETE_PASS_MS`, at most 45 s): the caller repeats the same request while
 * it answers `{ done: false, remaining }` (202) and stops on `{ done: true }` (200).
 * Phases, each call resuming at the first unfinished one:
 *   A. S3 objects, keyset over the project's rows with a key (the cursor is kept in
 *      the pass audit rows, `project.import_delete_pass`);
 *   B. content, through clearProjectContentData with the deadline (re-runnable); right
 *      before the rows go it deletes the object of every keyed row still present again,
 *      so a file added while A ran (whatever its id) is never left behind;
 *   C. the project's audit rows by its creator, with no actor, or `project.import_*`,
 *      5,000 at a time (pass rows kept for D);
 *   D. one transaction, the project row locked: re-run the refusals, refuse if keyed
 *      files or other audit rows appeared, read the assigned custom-field definitions,
 *      delete the pass rows and the project (the rest cascades; exactly one row, or
 *      roll back), write the summary row.
 * The phases themselves are ProjectDeleteEngine's `import` mode (WI-102 shares them with
 * a Super Admin's delete job); this module keeps the lock, the refusals, the pass rows
 * and the summary, and answers exactly as before.
 * Every call holds a per-project named lock (a second call at the same time is 409),
 * and re-runs every refusal before any work: permission and org, the confirm slug,
 * import-created, no other activity, no running jobs, no case of this project held by
 * another project's runs or plans (BUG-258: 409 CASES_IN_OTHER_PROJECT_RUNS, checked
 * before phase A deletes any file), and storage configured.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { auditLog, bulkJobs, importReports, projects, users } from '../schema'
import { db, withNamedLock } from '../src/index'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '../src/import/import-fields'
import {
  IMPORT_DELETE_ACTION_PREFIX,
  isRehearsalSlug,
  otherActors,
  passBudgetMs,
  rehearsalSlugHistory,
} from '../src/import/import-delete-rules'
import { logger } from '../src/logger'
import { getActorOrgAccess } from '../src/rbac/assert-min-role'
import { recordAudit } from './AuditService'
import {
  FAILED_KEYS_KEPT,
  IMPORT_DELETE_PASS_ACTION,
  ProjectDeleteError,
  addCounts,
  assertDeletable,
  assertNoRunningJobs,
  remainingCounts,
  runProjectDeletePass,
  type DeleteClient,
  type DeleteRemaining,
  type PassMetadata,
  type ProjectDeleteErrorCode,
} from './ProjectDeleteEngine'

const PASS_ACTION = IMPORT_DELETE_PASS_ACTION
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** WI-91's refusals; the class is shared with WI-102's delete job (ProjectDeleteEngine). */
export { ProjectDeleteError as ProjectImportDeleteError }
export type ProjectImportDeleteErrorCode = ProjectDeleteErrorCode

export type ImportDeleteRemaining = DeleteRemaining

export type ImportDeletePassResult =
  | { done: false; projectId: string; pass: number; remaining: ImportDeleteRemaining; elapsedMs: number }
  | {
      done: true
      deleted: true
      projectId: string
      counts: Record<string, number>
      auditRowsDeleted: number
      s3ObjectsDeleted: number
      /** Phase B's second delete of every keyed row's object (S3 counts a missing key as deleted). */
      s3ObjectsRechecked: number
      s3Failures: number
      customFieldDefinitions: Array<{ id: string; name: string }>
      passes: number
    }

type Project = typeof projects.$inferSelect
type Client = DeleteClient

/** The project, in the actor's org, after the import-permission gate. */
async function loadProjectForImportAdmin(actorId: string, projectId: string): Promise<{ project: Project; orgId: string }> {
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  const actor = await getActorOrgAccess(actorId)
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1)
  // WI-102: a project a Super Admin's delete job is removing is not found here either.
  if (!actor || !project || project.orgId !== actor.orgId || project.status === 'deleting') {
    throw new ProjectDeleteError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  return { project, orgId: actor.orgId }
}

/** Refusal 5: anyone but the project's creator wrote to it (audit, bulk jobs, import reports). */
async function assertNoOtherActivity(project: Project, client: Client = db): Promise<void> {
  const audit = await client
    .select({ actorId: auditLog.actorId, action: auditLog.action, count: sql<number>`COUNT(*)` })
    .from(auditLog)
    .where(eq(auditLog.projectId, project.id))
    .groupBy(auditLog.actorId, auditLog.action)
  const jobs = await client
    .select({ actorId: bulkJobs.actorId, count: sql<number>`COUNT(*)` })
    .from(bulkJobs)
    .where(eq(bulkJobs.projectId, project.id))
    .groupBy(bulkJobs.actorId)
  const reports = await client
    .select({ actorId: importReports.actorId, count: sql<number>`COUNT(*)` })
    .from(importReports)
    .where(eq(importReports.projectId, project.id))
    .groupBy(importReports.actorId)
  const rows = [
    ...audit.map((r) => ({ actorId: r.actorId, action: r.action, count: Number(r.count) })),
    ...jobs.map((r) => ({ actorId: r.actorId, action: 'bulk_job', count: Number(r.count) })),
    ...reports.map((r) => ({ actorId: r.actorId, action: 'import_report', count: Number(r.count) })),
  ]
  const { actors, nullActorRows } = otherActors(rows, project.createdBy)
  if (actors.length === 0) return
  const names = await client
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(sql`${users.id} IN (${sql.join(actors.map((a) => sql`${a.actorId}`), sql`, `)})`)
  const nameOf = new Map(names.map((n) => [n.id, n.name]))
  throw new ProjectDeleteError(
    'Someone other than the account that created this project has changed it, so it is not deleted.',
    'PROJECT_HAS_OTHER_ACTIVITY',
    { actors: actors.map((a) => ({ id: a.actorId, name: nameOf.get(a.actorId) ?? null, count: a.count })), nullActorRows },
  )
}

async function passRows(projectId: string): Promise<Array<{ actorId: string | null; metadata: PassMetadata }>> {
  const rows = await db
    .select({ actorId: auditLog.actorId, metadata: auditLog.metadata })
    .from(auditLog)
    .where(and(eq(auditLog.projectId, projectId), eq(auditLog.action, PASS_ACTION)))
    .orderBy(desc(auditLog.id))
  return rows.map((r) => ({ actorId: r.actorId, metadata: r.metadata as PassMetadata }))
}

/**
 * One pass of `DELETE /api/projects/{projectId}/import`. Refusals, in order, on
 * every call and before any work: the import permission (403), the project in the
 * actor's org (404; also the answer after the final 200), `confirmSlug` equal to the
 * slug (400), import-created (409), no other user's activity (409, naming them), and
 * S3 configured when the project still has keyed rows (503).
 */
export async function deleteImportedProjectPass(input: {
  actorId: string
  projectId: string
  confirmSlug: string
}): Promise<ImportDeletePassResult> {
  // A malformed id is simply not a project (404), before it reaches GET_LOCK's name.
  if (!ULID_RE.test(input.projectId)) throw new ProjectDeleteError('Project not found.', 'PROJECT_NOT_FOUND')
  // One call per project at a time (the name fits MySQL's 64-character limit).
  return withNamedLock(
    `testlane:import-delete:${input.projectId}`,
    0,
    () =>
      new ProjectDeleteError(
        'Another delete call for this project is still running; send this one again when it has answered.',
        'IMPORT_DELETE_IN_PROGRESS',
      ),
    () => runDeletePass(input),
  )
}

async function runDeletePass(input: { actorId: string; projectId: string; confirmSlug: string }): Promise<ImportDeletePassResult> {
  const started = Date.now()
  const deadlineMs = started + passBudgetMs(process.env.IMPORT_DELETE_PASS_MS)
  const { project, orgId } = await loadProjectForImportAdmin(input.actorId, input.projectId)
  if (input.confirmSlug !== project.slug) {
    throw new ProjectDeleteError("confirmSlug does not match this project's slug.", 'CONFIRM_SLUG_MISMATCH')
  }
  if (!project.createdByImport) {
    throw new ProjectDeleteError(
      'This project was not created by an import, so it cannot be deleted this way.',
      'PROJECT_NOT_IMPORT_CREATED',
    )
  }
  await assertNoOtherActivity(project)
  await assertNoRunningJobs(project.id)
  await assertDeletable(project.id)

  const previous = await passRows(project.id)
  const last = previous[0]?.metadata
  const pass = previous.length + 1
  const recordPass = (meta: PassMetadata) =>
    recordAudit({
      orgId,
      projectId: project.id,
      entityType: 'project',
      entityId: project.id,
      action: PASS_ACTION,
      actorId: input.actorId,
      metadata: meta,
    })
  const totals = (meta: PassMetadata) => {
    const passes = previous.map((p) => p.metadata).concat(meta)
    const counts: Record<string, number> = {}
    for (const p of passes) addCounts(counts, p.counts ?? {})
    return {
      passes,
      counts,
      s3ObjectsDeleted: passes.reduce((n, p) => n + (p.s3Deleted ?? 0), 0),
      s3ObjectsRechecked: passes.reduce((n, p) => n + (p.s3Rechecked ?? 0), 0),
      s3Failures: passes.reduce((n, p) => n + (p.s3Failures ?? 0), 0),
      s3FailedKeys: passes.flatMap((p) => p.s3FailedKeys ?? []).slice(0, FAILED_KEYS_KEPT),
      auditRowsDeleted: passes.reduce((n, p) => n + (p.auditRowsDeleted ?? 0), 0),
    }
  }
  const actors = [...new Set([...previous.map((p) => p.actorId), input.actorId].filter((a): a is string => !!a))]

  const result = await runProjectDeletePass({
    mode: 'import',
    project,
    deadlineMs,
    pass,
    resume: { s3Cursor: last?.s3Cursor ?? '', s3Done: last?.s3Done ?? false },
    logTag: '[import-delete]',
    refuseUnderLock: async (tx) => {
      await assertNoOtherActivity(project, tx)
      await assertNoRunningJobs(project.id, tx)
    },
    finish: async (tx, done) => {
      const t = totals(done.meta)
      await recordAudit(
        {
          orgId,
          projectId: null,
          entityType: 'project',
          entityId: project.id,
          action: 'project.import_deleted',
          actorId: input.actorId,
          metadata: {
            name: project.name,
            slug: project.slug,
            externalSource: project.externalSource,
            externalId: project.externalId,
            counts: t.counts,
            auditRowsDeleted: t.auditRowsDeleted,
            s3ObjectsDeleted: t.s3ObjectsDeleted,
            s3ObjectsRechecked: t.s3ObjectsRechecked,
            s3Failures: t.s3Failures,
            s3FailedKeys: t.s3FailedKeys,
            customFieldDefinitions: done.customFieldDefinitions,
            passes: t.passes.length,
            actors,
          },
        },
        tx,
      )
    },
    // Refused under the lock: keep this call's work (counts, cursor) for the next call.
    onRefusedUnderLock: async (meta, worked, err) => {
      if (worked && err instanceof ProjectDeleteError && err.code !== 'PROJECT_NOT_FOUND') await recordPass(meta)
    },
  })
  const meta = result.meta

  if (!result.done) {
    if (result.worked) await recordPass(meta)
    const elapsedMs = Date.now() - started
    logger.info('[import-delete] pass', { projectId: project.id, pass, phase: meta.phase, elapsedMs, s3Deleted: meta.s3Deleted, s3Failures: meta.s3Failures, counts: meta.counts, auditRowsDeleted: meta.auditRowsDeleted })
    return {
      done: false,
      projectId: project.id,
      pass,
      remaining: await remainingCounts(project.id, meta.s3Cursor, meta.s3Done),
      elapsedMs,
    }
  }

  const t = totals(meta)
  logger.info('[import-delete] project deleted', {
    projectId: project.id,
    passes: t.passes.length,
    elapsedMs: Date.now() - started,
    s3ObjectsDeleted: t.s3ObjectsDeleted,
    s3Failures: t.s3Failures,
    auditRowsDeleted: t.auditRowsDeleted,
    counts: t.counts,
  })
  return {
    done: true,
    deleted: true,
    projectId: project.id,
    counts: t.counts,
    auditRowsDeleted: t.auditRowsDeleted,
    s3ObjectsDeleted: t.s3ObjectsDeleted,
    s3ObjectsRechecked: t.s3ObjectsRechecked,
    s3Failures: t.s3Failures,
    customFieldDefinitions: result.customFieldDefinitions ?? [],
    passes: t.passes.length,
  }
}

/**
 * `POST /api/projects/{projectId}/import-flag`: mark an existing project as
 * import-created, only when its slug names it a rehearsal. Idempotent. The project's
 * creator doesn't change, so its creator must stay the only account writing to it.
 */
export async function flagProjectAsImportCreated(input: {
  actorId: string
  projectId: string
}): Promise<{ projectId: string; slug: string; createdByImport: true }> {
  const { project, orgId } = await loadProjectForImportAdmin(input.actorId, input.projectId)
  if (project.createdByImport) return { projectId: project.id, slug: project.slug, createdByImport: true }
  if (!isRehearsalSlug(project.slug)) {
    throw new ProjectDeleteError(
      'Only a project whose slug has "rehearsal" as a hyphen-separated word can be flagged as import-created.',
      'NOT_A_REHEARSAL_PROJECT',
    )
  }
  // The slug must always have been a rehearsal one: renaming a real project into one doesn't count.
  const history = await db
    .select({ action: auditLog.action, oldValue: auditLog.oldValue, newValue: auditLog.newValue })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, 'project'),
        eq(auditLog.entityId, project.id),
        inArray(auditLog.action, ['project.created', 'project.renamed']),
      ),
    )
  const slugOf = (value: unknown) => {
    const slug = (value as { slug?: unknown } | null)?.slug
    return typeof slug === 'string' ? slug : null
  }
  const created = history.find((row) => row.action === 'project.created')
  const checked = rehearsalSlugHistory(
    project.slug,
    created ? slugOf(created.newValue) : null,
    history
      .filter((row) => row.action === 'project.renamed')
      .map((row) => slugOf(row.oldValue))
      .filter((slug): slug is string => slug !== null),
  )
  if (!checked.ok) {
    throw new ProjectDeleteError(
      created
        ? 'This project was not always a rehearsal: it was created or renamed from a slug without "rehearsal", so it cannot be flagged.'
        : 'This project has no creation record, so it cannot be shown to have always been a rehearsal; it cannot be flagged.',
      'NOT_A_REHEARSAL_PROJECT',
      { slugs: checked.notRehearsal },
    )
  }
  await db.transaction(async (tx) => {
    await tx.update(projects).set({ createdByImport: true }).where(eq(projects.id, project.id))
    await recordAudit(
      {
        orgId,
        projectId: project.id,
        entityType: 'project',
        entityId: project.id,
        action: `${IMPORT_DELETE_ACTION_PREFIX}flagged`,
        actorId: input.actorId,
        newValue: { createdByImport: true },
      },
      tx,
    )
  })
  return { projectId: project.id, slug: project.slug, createdByImport: true }
}
