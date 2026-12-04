import {
  ensureProjectDefectIntakeAddress,
  updateProjectSettings,
} from '@testlane/db/services/project'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateProjectSettingsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/**
 * GET — Mail Phase 4c: return (and lazily mint) the project's defect-intake
 * address. Same admin+ gate as PATCH (`assertMinProjectRole(..., 'admin')`
 * inside ensureProjectDefectIntakeAddress).
 */
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(_request)
    const { projectId } = await context.params
    const intake = await ensureProjectDefectIntakeAddress({
      actorId: actor.id,
      projectId,
    })
    return jsonSuccess({
      defectIntakeAddress: intake.address,
      minted: intake.minted,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}

const PROJECT_SETTINGS_SESSION_MESSAGE =
  'Project settings can only be changed from a signed-in browser session, not with an API token.'

/**
 * PATCH — the project's settings (its run-policy overrides). Browser session only (403 SESSION_REQUIRED for an API
 * token, WI-150), checked before the body is read.
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    // WI-150: a project's override can lift the organisation's run policy, which itself needs a browser session.
    requireCookieSession(actor, PROJECT_SETTINGS_SESSION_MESSAGE)
    const { projectId } = await context.params
    const body = updateProjectSettingsBodySchema.parse(await request.json())
    // Only the keys sent (WI-134: the schema allows the four known keys, each optional).
    const settings: Record<string, string> = {}
    for (const [key, value] of Object.entries(body.settings)) {
      if (value !== undefined) settings[key] = value
    }

    const project = await updateProjectSettings({
      actorId: actor.id,
      projectId,
      settings,
    })

    return jsonSuccess(project)
  } catch (err) {
    return handleRouteError(err)
  }
}
