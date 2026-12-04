import {
  getFieldValuesForCase,
  setFieldValuesForCase,
} from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setCaseCustomFieldValuesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; caseId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId } = await context.params
    // Viewer check lives on getFieldValuesForCase — do not double-assert here.
    const values = await getFieldValuesForCase({
      actorId: actor.id,
      projectId,
      caseId,
    })
    return jsonSuccess({ values })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId } = await context.params
    // Contributor check lives on setFieldValuesForCase — do not double-assert here.
    const body = setCaseCustomFieldValuesBodySchema.parse(await request.json())
    const values = await setFieldValuesForCase({
      actorId: actor.id,
      projectId,
      caseId,
      values: body.values,
    })
    return jsonSuccess({ values })
  } catch (err) {
    return handleRouteError(err)
  }
}
