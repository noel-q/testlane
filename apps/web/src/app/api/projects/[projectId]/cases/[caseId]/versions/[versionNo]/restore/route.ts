import { restoreCaseVersion } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; caseId: string; versionNo: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId, versionNo: versionNoRaw } = await context.params
    const versionNo = Number.parseInt(versionNoRaw, 10)
    if (!Number.isFinite(versionNo) || versionNo < 1) {
      return Response.json(
        { error: { code: 'INVALID_INPUT', message: 'versionNo must be a positive integer.' } },
        { status: 400 },
      )
    }

    const updated = await restoreCaseVersion({
      actorId: actor.id,
      projectId,
      caseId,
      versionNo,
    })

    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}
