import { isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import {
  CustomFieldServiceError,
  setFieldProjectAssignments,
} from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setCustomFieldAssignmentsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ fieldId: string }> }

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    if (!isOrgAdminLevel(actor.level)) {
      throw new CustomFieldServiceError(
        'Insufficient permissions for this action.',
        'INSUFFICIENT_PERMISSIONS',
      )
    }
    const { fieldId } = await context.params
    const body = setCustomFieldAssignmentsBodySchema.parse(await request.json())
    const field = await setFieldProjectAssignments({
      actorId: actor.id,
      fieldId,
      projectIds: body.projectIds,
    })
    return jsonSuccess(field)
  } catch (err) {
    return handleRouteError(err)
  }
}
