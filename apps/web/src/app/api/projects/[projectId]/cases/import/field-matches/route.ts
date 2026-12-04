import { findImportOrgFieldsByName, previewImportFields } from '@testlane/db/services/custom-field'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { importFieldMatchesBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * POST — WI-149: before a CSV import, which existing field each staged "Create new custom field…" column will
 * use (`on_project`, `org_field`, `type_mismatch` or `create`), with that field's options, Required and its count
 * of other projects (never their names). WI-146: with `headers`, also `orgFields`, the organisation's fields named like
 * those headers (type, drop-down flag and options; never their projects), so the dialog can map those columns for
 * importers who can't read the org's field list. Same access as opening an import session. Read-only: POST only
 * because the body is a list.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importFieldMatchesBodySchema.parse(await request.json())
    const matches =
      body.fields.length > 0 ? await previewImportFields({ actorId: actor.id, projectId, fields: body.fields }) : []
    const orgFields = body.headers?.length
      ? await findImportOrgFieldsByName({ actorId: actor.id, projectId, names: body.headers })
      : []
    return jsonSuccess({ matches, orgFields })
  } catch (err) {
    return handleRouteError(err)
  }
}
