import { assertGlobalAdmin, listUsers, createUser, UserServiceError, withSupportFor } from '@testlane/db/services/user'
import { applyUserProjectAccess, type UserProjectAccessError } from '@testlane/db/services/user-project-access'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createUserBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const list = await listUsers(actor.id)
    return jsonSuccess({ users: list })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const body = createUserBodySchema.parse(await request.json())
    const grantsProjects = body.allProjects === true || (body.projectIds?.length ?? 0) > 0
    // WI-130: project access is given in the organisation you're working in; refuse before the user is created.
    if (grantsProjects && body.orgId !== undefined && body.orgId !== (await assertGlobalAdmin(actor.id)).orgId) {
      throw new UserServiceError(
        'Project access can only be given in the organisation you are working in.',
        'INSUFFICIENT_PERMISSIONS',
      )
    }

    const { user, temporaryPassword, inviteEmail } = await createUser({
      actorId: actor.id,
      orgId: body.orgId,
      email: body.email,
      name: body.name,
      roleDefinitionId: body.roleDefinitionId,
      silentInvite: body.silentInvite,
      viaApiToken: actor.auth === 'token',
    })
    scheduleMailDrain()

    // WI-130: the project access goes with the invite, one project at a time; a failed project is an entry.
    const projectErrors: UserProjectAccessError[] = grantsProjects
      ? await applyUserProjectAccess({
          actorId: actor.id,
          userId: user.id,
          grantProjectIds: body.projectIds,
          allProjects: body.allProjects,
          viaApiToken: actor.auth === 'token',
        })
      : []

    // temporaryPassword only when no invite email was queued (silent invite, suppressed
    // address, failed enqueue), shown once in Admin → Users; never for SSO (N-BUG-1).
    // Never to an API token (Riley, 2026-10-13): a token can create a user, not sign in as one.
    const shownPassword = actor.auth === 'session' ? temporaryPassword : undefined
    // N-BUG-78: the created user's support standing only for a Super Admin, as Edit user answers.
    return jsonSuccess({ ...(await withSupportFor(actor.id, user)), temporaryPassword: shownPassword, inviteEmail, projectErrors }, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
