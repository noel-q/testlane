import { deleteUser, getUserSummary, updateUser, withSupportFor } from '@testlane/db/services/user'
import { applyUserProjectAccess, type UserProjectAccessError } from '@testlane/db/services/user-project-access'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateUserBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ userId: string }>
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { userId } = await context.params
    const raw: unknown = await request.json()
    // A signed-in browser can change an email (WI-120, Administrator or above); an API token is
    // refused outright, so it never can (Riley, 2026-10-13).
    if (raw && typeof raw === 'object' && 'email' in raw) {
      requireCookieSession(actor, "A user's email can only be changed from a signed-in browser session, not with an API token.")
    }
    const patch = updateUserBodySchema.parse(raw)
    // An org role change needs a browser session; a token may still rename or deactivate
    // (the importer's former-staff recipe).
    if (patch.roleDefinitionId !== undefined) requireCookieSession(actor, 'Roles and permissions can only be changed from a signed-in browser session, not with an API token.')

    const { addProjectIds = [], removeProjectIds = [], ...fields } = patch
    const changesProjects = addProjectIds.length > 0 || removeProjectIds.length > 0
    // WI-130: the fields first (a failure answers its error and changes no project), then the grants, then the revokes.
    let user = Object.keys(fields).length > 0 || !changesProjects ? await updateUser({ actorId: actor.id, userId, patch: fields }) : null
    scheduleMailDrain()

    const projectErrors: UserProjectAccessError[] = changesProjects
      ? await applyUserProjectAccess({
          actorId: actor.id,
          userId,
          grantProjectIds: addProjectIds,
          revokeProjectIds: removeProjectIds,
          viaApiToken: actor.auth === 'token',
        })
      : []
    // A projects-only edit: read the user only after the access call's admin and org checks passed.
    user ??= await getUserSummary(userId)

    // N-WI-22: `support` only for a Super Admin caller (as GET /api/users).
    return jsonSuccess({ ...(user ? await withSupportFor(actor.id, user) : user), projectErrors })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { userId } = await context.params

    await deleteUser({ actorId: actor.id, userId })

    return jsonSuccess({ deleted: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
