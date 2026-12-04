import { reorderCases } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { reorderCasesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = reorderCasesBodySchema.parse(await request.json())

    await reorderCases({
      actorId: actor.id,
      projectId,
      movedCaseIds: body.movedCaseIds,
      beforeCaseId: body.beforeCaseId,
      afterCaseId: body.afterCaseId,
      targetFolderId: body.targetFolderId,
    })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
