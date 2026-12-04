import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { countCaseBulkScope, normalizeCaseBulkScope } from '@testlane/db/services/test-case'
import { addCasesToRun, assertCanAddToRun } from '@testlane/db/services/test-run'
import { countCaseSelection, type CaseSelection } from '@testlane/db/services/case-selection'
import { assertNoJobOnReadScopes } from '@testlane/db/bulk-jobs/job-guard'
import { listRunMembershipsPage } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { addCasesToRunBodySchema, listRunMembershipsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listRunMembershipsQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      offset: searchParams.get('offset') ?? undefined,
      quickStatus: searchParams.get('quickStatus') ?? undefined,
      result: searchParams.get('result') ?? undefined,
      assignedTo: searchParams.get('assignedTo') ?? undefined,
      priority: searchParams.get('priority') ?? undefined,
      type: searchParams.get('type') ?? undefined,
      q: searchParams.get('q') ?? undefined,
    })
    return jsonSuccess(await listRunMembershipsPage({
      actorId: actor.id,
      runId,
      ...query,
    }))
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * RUNS-14: real server-side append of cases to an already-created run —
 * previously refused outright for real (server-backed) runs, local-only for
 * demo runs. Idempotent: case ids already in the run are silently skipped.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const body = addCasesToRunBodySchema.parse(await request.json())
    // BUG-181, large-project-pickers task-02: permission, the run in this project, writable and active, all
    // before anything is counted or queued, so a refused add never leaves a job row.
    await assertCanAddToRun(actor.id, body.projectId, runId)
    const scope = body.scope ? normalizeCaseBulkScope(body.scope) : undefined
    const selection = body.selection as CaseSelection | undefined
    // Q2 (Riley, 2026-10-15; testlane-shared.mdc §1): not from folders a copy, move or import job still fills.
    await assertNoFolderHeldByJob(body.projectId, scope, selection, body.caseIds)
    const caseCount = selection
      ? await countCaseSelection(body.projectId, selection, { excludeRunId: runId })
      : scope
        ? await countCaseBulkScope(body.projectId, scope)
        : (body.caseIds?.length ?? 0)

    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      const job = await enqueueBulkJob({
        projectId: body.projectId,
        actorId: actor.id,
        jobType: 'bulk_add_to_run',
        payload: {
          runId,
          ...(selection ? { selection } : scope ? { scope } : { caseIds: body.caseIds }),
        },
      })
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: job.id, status: job.status, caseCount }, 202)
    }

    const result = await addCasesToRun({
      actorId: actor.id,
      projectId: body.projectId,
      runId,
      caseIds: body.caseIds,
      scope,
      selection,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * 409 `JOB_IN_PROGRESS` when anything the add reads from is still being filled by a job (testlane-shared.mdc §1).
 * BUG-260: one check per request, the held folders read once. The whole project and a project-wide search
 * are refused while anything in the project is held; a folder without subfolders checks that folder, a
 * folder with subfolders, a search within a folder and the legacy folder scope check the subtree; Unfiled
 * is never held; picked ids are checked by their cases' folders.
 */
async function assertNoFolderHeldByJob(
  projectId: string,
  scope: ReturnType<typeof normalizeCaseBulkScope> | undefined,
  selection: CaseSelection | undefined,
  caseIds: string[] | undefined,
): Promise<void> {
  let projectWide = scope === 'project'
  const folderIds: string[] = []
  const folderTrees: string[] = []
  if (scope && scope !== 'project' && scope.folderId) folderTrees.push(scope.folderId)
  for (const s of selection?.scopes ?? []) {
    if (s.kind === 'project' || (s.kind === 'search' && s.folderId === undefined)) projectWide = true
    else if (!s.folderId) continue
    else if (s.kind === 'folder' && !s.includeSubfolders) folderIds.push(s.folderId)
    else folderTrees.push(s.folderId)
  }
  await assertNoJobOnReadScopes({
    projectId,
    projectWide,
    folderIds,
    folderTrees,
    caseIds: [...(selection?.includeIds ?? []), ...(caseIds ?? [])],
  })
}
