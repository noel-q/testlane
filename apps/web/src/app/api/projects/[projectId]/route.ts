import { renameProject } from '@testlane/db/services/project'
import { assertProjectDeleteAllowed, startProjectDelete } from '@testlane/db/services/project-delete'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { deleteProjectBodySchema, updateProjectBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = updateProjectBodySchema.parse(await request.json())

    const project = await renameProject({
      actorId: actor.id,
      projectId,
      slug: body.slug,
      name: body.name,
      description: body.description,
    })

    return jsonSuccess(project)
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * DELETE — a holder of Delete projects (WI-140) deletes an archived project (WI-102), body `{ confirmKey }` (the
 * project key, any case). Off unless ALLOW_PROJECT_DELETE=true: then 404 for everyone,
 * checked before the session. Browser session only. 202 `{ jobId }`: the project is
 * `deleting` (hidden everywhere) and a `project_delete` job removes it.
 */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    assertProjectDeleteAllowed()
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Projects can only be deleted from a signed-in browser session.')
    const { projectId } = await context.params
    const body = deleteProjectBodySchema.parse(await request.json().catch(() => ({})))
    const { jobId } = await startProjectDelete({ actorId: actor.id, projectId, confirmKey: body.confirmKey })
    scheduleBulkJobDrain()
    return jsonSuccess({ jobId }, 202)
  } catch (err) {
    return handleRouteError(err)
  }
}
