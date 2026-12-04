import { getFieldValuesForCases } from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getCasesCustomFieldValuesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    // Viewer check lives on getFieldValuesForCases — do not double-assert here.
    const body = getCasesCustomFieldValuesBodySchema.parse(await request.json())
    const values = await getFieldValuesForCases({
      actorId: actor.id,
      projectId,
      caseIds: body.caseIds,
    })
    return jsonSuccess({ values })
  } catch (err) {
    return handleRouteError(err)
  }
}
