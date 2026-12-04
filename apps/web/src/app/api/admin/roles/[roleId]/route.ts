import {
  deleteRoleDefinition,
  updateRoleDefinition,
} from '@testlane/db/services/admin-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateRoleDefinitionBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ roleId: string }>
}

/** PATCH /api/admin/roles/[roleId] — update a role. 403 BUILT_IN_ROLE_LOCKED (built-in, not a Super Admin), 403 OWN_ROLE_PERMISSION_REMOVAL (turning off a permission on a role you hold), 409 BUILT_IN_IMMUTABLE (renaming a built-in). */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Roles and permissions can only be changed from a signed-in browser session, not with an API token.')
    const { roleId } = await context.params
    const patch = updateRoleDefinitionBodySchema.parse(await request.json())

    const role = await updateRoleDefinition({ actorId: actor.id, roleId, patch })

    return jsonSuccess(role)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** DELETE /api/admin/roles/[roleId] — delete a custom role (built-ins are 409). */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Roles and permissions can only be changed from a signed-in browser session, not with an API token.')
    const { roleId } = await context.params

    const result = await deleteRoleDefinition({ actorId: actor.id, roleId })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
