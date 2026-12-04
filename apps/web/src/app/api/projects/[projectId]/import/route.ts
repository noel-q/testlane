import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { deleteImportedProjectPass } from '@testlane/db/services/project-import-delete'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { deleteImportBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * DELETE — delete a failed import (WI-91, R2): hard-delete an import-created project,
 * its files and its own audit rows, in time-boxed passes. Body `{ confirmSlug }`.
 * Repeat the same request while it answers 202 `{ done: false, remaining }`; 200
 * `{ done: true, … }` ends it; a repeat after that is 404 PROJECT_NOT_FOUND.
 */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    // The permission first, so a caller without it learns nothing from the body check (403, not 400).
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = deleteImportBodySchema.parse(await request.json().catch(() => ({})))
    const result = await deleteImportedProjectPass({ actorId: actor.id, projectId, confirmSlug: body.confirmSlug })
    return jsonSuccess(result, result.done ? 200 : 202)
  } catch (err) {
    return handleRouteError(err)
  }
}
