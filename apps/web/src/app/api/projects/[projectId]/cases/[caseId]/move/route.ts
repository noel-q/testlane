import { moveCaseToProject } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { moveCaseToProjectBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; caseId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId } = await context.params
    const body = moveCaseToProjectBodySchema.parse(await request.json())
    const moved = await moveCaseToProject({
      actorId: actor.id,
      sourceProjectId: projectId,
      targetProjectId: body.targetProjectId,
      caseId,
      folderId: body.folderId,
    })
    return jsonSuccess(moved)
  } catch (err) {
    return handleRouteError(err)
  }
}
