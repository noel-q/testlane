import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { assertNoJobOnFolders, assertNoJobOnReadScopes } from '@testlane/db/bulk-jobs/job-guard'
import {
  assertAssignableMember,
  assertBulkCasesAccess,
  assertCaseTransferAccess,
  bulkUpdateCases,
  copyCasesBulk,
  copyCasesToProject,
  moveCasesToProject,
  countCaseBulkActionScope,
  assertSetFieldsValid,
  isLibraryBulkScope,
  normalizeCaseBulkActionScope,
  recycleCasesBulk,
  restoreRecycledCasesBulk,
  setFieldsBulk,
} from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { bulkCasesBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = bulkCasesBodySchema.parse(await request.json())
    // SN-17: a copy or move to another project, or a copy of a folder with its subfolders,
    // is a transfer. A folder moves within its project from the folder menu.
    const targetProjectId = body.targetProjectId ?? projectId
    if (body.action === 'move' && body.withFolders === true && targetProjectId === projectId) {
      return jsonError('VALIDATION_ERROR', 'Move a folder within its project from the folder menu.', 400)
    }
    const transfer =
      body.action === 'copy'
        ? targetProjectId !== projectId || body.withFolders === true
        : body.action === 'move' && targetProjectId !== projectId
    const transferKind = body.action === 'move' ? 'move' : 'copy'
    // BUG-181: the action's own permission, before any count or job row.
    if (transfer) await assertCaseTransferAccess(actor.id, projectId, targetProjectId, transferKind)
    else await assertBulkCasesAccess(actor.id, projectId, body.action)
    // WI-48: an assignee must be a project member, checked before a job is queued.
    if (body.action === 'assign') await assertAssignableMember(projectId, body.assignedTo)
    // WI-136: the edit is checked (field active, value valid, a required field not cleared) before any count or job row.
    if (body.action === 'set_fields') await assertSetFieldsValid(projectId, body.set!)
    const scope = body.scope ? normalizeCaseBulkActionScope(body.scope) : undefined
    // BUG-227: after the permission, before any count or job row: not on folders a job still works on.
    const scopeFolderId = scope && typeof scope === 'object' && 'folderId' in scope ? scope.folderId : null
    const crossProject = transfer && targetProjectId !== projectId
    if (body.action === 'move' || body.action === 'recycle' || body.action === 'restore_recycled' || body.action === 'copy') {
      // BUG-283 (testlane-shared.mdc §1): these file cases into, out of or back to a folder, or read them from one, so
      // picked ids and project-wide scopes count too; the held folders are read once for the source project. A folder
      // scope covers the folder's whole subtree, with or without withFolders (F1 fix-up, Riley 2026-10-21).
      await assertNoJobOnReadScopes({
        projectId,
        projectWide: scope === 'project' || (typeof scope === 'object' && 'recycleBin' in scope),
        folderIds: crossProject || !body.folderId ? [] : [body.folderId],
        folderTrees: scopeFolderId ? [scopeFolderId] : [],
        caseIds: body.caseIds ?? [],
      })
    } else {
      // Assign, archive and unarchive are content edits, which stay allowed in a held folder (BUG-264).
      await assertNoJobOnFolders({ projectId, folderIds: [scopeFolderId, body.folderId] })
    }
    if (crossProject) {
      await assertNoJobOnFolders({ projectId: targetProjectId, folderIds: [body.folderId] })
    }
    const caseCount = scope
      ? await countCaseBulkActionScope(projectId, scope)
      : (body.caseIds?.length ?? 0)

    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      const job = await enqueueBulkJob({
        projectId,
        actorId: actor.id,
        jobType: 'bulk_cases',
        payload: {
          action: body.action,
          ...(scope ? { scope } : { caseIds: body.caseIds }),
          ...(body.assignedTo !== undefined ? { assignedTo: body.assignedTo } : {}),
          ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
          ...(body.preset !== undefined ? { preset: body.preset } : {}),
          ...(body.keepTags !== undefined ? { keepTags: body.keepTags } : {}),
          ...(body.keepRequirements !== undefined ? { keepRequirements: body.keepRequirements } : {}),
          ...(body.set !== undefined ? { set: body.set } : {}),
          ...(transfer ? { targetProjectId, ...(body.withFolders ? { withFolders: true } : {}) } : {}),
        },
      })
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: job.id, status: job.status, caseCount }, 202)
    }

    // The schema keeps the Archive and recycle-bin scopes to unarchive and restore_recycled.
    const libraryScope = isLibraryBulkScope(scope) ? scope : undefined
    if (transfer) {
      const result = await (transferKind === 'move' ? moveCasesToProject : copyCasesToProject)({
        actorId: actor.id,
        projectId,
        targetProjectId,
        targetFolderId: body.folderId ?? null,
        caseIds: body.caseIds,
        scope: libraryScope,
        withFolders: body.withFolders,
        inline: true,
      })
      return jsonSuccess({
        ok: true,
        count: result.count,
        skipped: result.skipped,
        transfer: result.transfer,
        ...(result.changedIds ? { changedIds: result.changedIds } : {}),
      })
    }
    if (body.action === 'set_fields') {
      const result = await setFieldsBulk({ actorId: actor.id, projectId, caseIds: body.caseIds, scope: libraryScope, set: body.set! })
      return jsonSuccess({
        ok: true,
        count: result.count,
        unchanged: result.unchanged ?? 0,
        skipped: result.skipped,
        ...(result.changedIds ? { changedIds: result.changedIds } : {}),
      })
    }
    const result =
      body.action === 'restore_recycled'
        ? await restoreRecycledCasesBulk({ actorId: actor.id, projectId, caseIds: body.caseIds, scope })
        : body.action === 'recycle'
        ? await recycleCasesBulk({ actorId: actor.id, projectId, caseIds: body.caseIds, scope: libraryScope })
        : body.action === 'copy'
          ? await copyCasesBulk({
              actorId: actor.id,
              projectId,
              caseIds: body.caseIds,
              scope: libraryScope,
              preset: body.preset ?? 'clone',
              folderId: body.folderId,
              keepTags: body.keepTags,
              keepRequirements: body.keepRequirements,
            })
          : await bulkUpdateCases({
            actorId: actor.id,
            projectId,
            caseIds: body.caseIds,
            scope,
            action: body.action,
            assignedTo: body.assignedTo,
            folderId: body.folderId,
          })

    return jsonSuccess({
      ok: true,
      count: result.count,
      skipped: result.skipped,
      ...(result.changedIds ? { changedIds: result.changedIds } : {}),
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
