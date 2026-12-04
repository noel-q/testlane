import { listProjects, createProject } from '@testlane/db/services/project'
import { getEffectivePermissions } from '@testlane/db/rbac/assert-min-role'
import { PERMISSION_KEYS, type PermissionKey } from '@testlane/db/rbac/permissions'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createProjectBodySchema, parseExternalRefQuery } from '@/lib/api/schemas'
import { jsonCreated, jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const searchParams = new URL(request.url).searchParams
    // WI-90: `?externalSource=…&externalId=…` narrows the list to the project with that import id.
    const list = await listProjects(actor.id, { externalRef: parseExternalRefQuery(searchParams) })
    // SN-17: `?permission=testCases.create` keeps the active projects where the caller holds
    // that permission (the Move or copy dialog's project picker).
    const permission = searchParams.get('permission')
    if (permission !== null) {
      if (!(PERMISSION_KEYS as string[]).includes(permission)) {
        return jsonError('VALIDATION_ERROR', `Unknown permission "${permission}".`, 400)
      }
      const allowed = []
      for (const project of list) {
        if (project.status !== 'active') continue
        const permissions = await getEffectivePermissions(actor.id, project.id)
        if (permissions?.[permission as PermissionKey] === true) allowed.push(project)
      }
      return jsonSuccess({ projects: allowed })
    }
    return jsonSuccess({ projects: list })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const body = createProjectBodySchema.parse(await request.json())

    const project = await createProject({
      actorId: actor.id,
      orgId: body.orgId,
      slug: body.slug,
      name: body.name,
      description: body.description,
      externalSource: body.externalSource,
      externalId: body.externalId,
    })

    return jsonCreated(project)
  } catch (err) {
    return handleRouteError(err)
  }
}
