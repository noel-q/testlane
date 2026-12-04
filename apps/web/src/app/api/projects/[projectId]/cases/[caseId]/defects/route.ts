import { linkDefectToCase, unlinkDefectFromCase } from '@testlane/db/services/defect'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { linkDefectToCaseBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; caseId: string }>
}

/**
 * POST — link a defect to this test case (design-time, NEW-17).
 * Body: { defectId }. Idempotent — re-linking an existing pair is a no-op.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId } = await context.params
    const body = linkDefectToCaseBodySchema.parse(await request.json())

    const result = await linkDefectToCase({
      actorId: actor.id,
      projectId,
      caseId,
      defectId: body.defectId,
    })

    return jsonSuccess(result, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * DELETE — unlink a design-time defect from this test case.
 * Body: { defectId }.
 */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId } = await context.params
    const body = linkDefectToCaseBodySchema.parse(await request.json())

    const result = await unlinkDefectFromCase({
      actorId: actor.id,
      projectId,
      caseId,
      defectId: body.defectId,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
