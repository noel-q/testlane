import { isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import {
  CustomFieldServiceError,
  deleteFieldDefinition,
  setFieldProjectAssignments,
  updateFieldDefinition,
} from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateCustomFieldBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ fieldId: string }> }

function assertRouteAdmin(level: number): void {
  if (!isOrgAdminLevel(level)) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const { fieldId } = await context.params
    const { projectIds, confirmClearValues, ...patch } = updateCustomFieldBodySchema.parse(
      await request.json(),
    )
    let field = await updateFieldDefinition({
      actorId: actor.id,
      fieldId,
      patch,
      confirmClearValues,
      nextProjectIds: projectIds,
    })
    if (projectIds !== undefined) {
      field = await setFieldProjectAssignments({
        actorId: actor.id,
        fieldId,
        projectIds,
        orgWideCheckedByUpdate: true,
      })
    }
    return jsonSuccess(field)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const { fieldId } = await context.params
    const result = await deleteFieldDefinition({ actorId: actor.id, fieldId })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
