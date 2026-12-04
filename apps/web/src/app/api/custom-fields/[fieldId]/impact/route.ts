import { isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import { getFieldDefinitionImpact } from '@testlane/db/services/custom-field'
import { CustomFieldServiceError } from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { z } from 'zod'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ fieldId: string }> }

const impactQuerySchema = z.object({
  nextType: z.string().optional(),
  nextRequired: z.enum(['true', 'false']).optional(),
  nextAsDropdown: z.enum(['true', 'false']).optional(),
  nextValues: z.string().optional(),
})

function assertRouteAdmin(level: number): void {
  if (!isOrgAdminLevel(level)) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const { fieldId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = impactQuerySchema.parse({
      nextType: searchParams.get('nextType') ?? undefined,
      nextRequired: searchParams.get('nextRequired') ?? undefined,
      nextAsDropdown: searchParams.get('nextAsDropdown') ?? undefined,
      nextValues: searchParams.get('nextValues') ?? undefined,
    })
    const impact = await getFieldDefinitionImpact({
      actorId: actor.id,
      fieldId,
      nextType: query.nextType as Parameters<typeof getFieldDefinitionImpact>[0]['nextType'],
      nextRequired: query.nextRequired === undefined ? undefined : query.nextRequired === 'true',
      nextAsDropdown:
        query.nextAsDropdown === undefined ? undefined : query.nextAsDropdown === 'true',
      nextValues: query.nextValues
        ? query.nextValues.split('\u0001').filter((value) => value.length > 0)
        : undefined,
    })
    return jsonSuccess(impact)
  } catch (err) {
    return handleRouteError(err)
  }
}
