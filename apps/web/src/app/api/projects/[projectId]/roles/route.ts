import { assignProjectRole, listProjectMembers, unassignProjectRole } from '@testlane/db/services/project'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { assignProjectRoleBodySchema, unassignProjectRoleBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET — project members (id/name/email/role), the candidate pool for run assignment. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const url = new URL(request.url)
    const includeInactive = url.searchParams.get('includeInactive') === 'true'
    const members = await listProjectMembers(actor.id, projectId, { includeInactive })
    return jsonSuccess({ members })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = assignProjectRoleBodySchema.parse(await request.json())

    await assignProjectRole({
      viaApiToken: actor.auth === 'token',
      actorId: actor.id,
      projectId,
      userId: body.userId,
      roleDefinitionId: body.roleDefinitionId,
    })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = unassignProjectRoleBodySchema.parse(await request.json())

    await unassignProjectRole({
      actorId: actor.id,
      projectId,
      userId: body.userId,
    })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
