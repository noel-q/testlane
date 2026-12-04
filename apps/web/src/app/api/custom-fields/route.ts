import { isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import {
  createFieldDefinition,
  CustomFieldServiceError,
  listFieldDefinitions,
} from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createCustomFieldBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

function assertRouteAdmin(level: number): void {
  if (!isOrgAdminLevel(level)) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
}

/**
 * GET /api/custom-fields — list the actor organisation's custom fields. `?counts=1` adds each
 * field's `storedCaseCount` and `missingRequiredCaseCount` (Admin › Custom Fields asks; BUG-336).
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const counts = new URL(request.url).searchParams.get('counts') === '1'
    const customFields = await listFieldDefinitions(actor.id, undefined, { counts })
    return jsonSuccess({ customFields })
  } catch (err) {
    return handleRouteError(err)
  }
}

/** POST /api/custom-fields — create a definition and its initial assignments. */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const body = createCustomFieldBodySchema.parse(await request.json())
    const field = await createFieldDefinition({ actorId: actor.id, ...body })
    return jsonSuccess(field, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
