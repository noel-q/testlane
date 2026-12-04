import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import { getProjectJiraIntegrationStatus } from '@testlane/db/services/admin-jira-integration'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { getJiraPublicStatus } from '@/lib/jira/client'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/** GET /api/projects/[projectId]/jira/status — project-scoped integration gate (no secrets). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'projects', 'view')

    const status = await getProjectJiraIntegrationStatus(projectId)
    if (status.configured) {
      return jsonSuccess({
        ...status,
        source: 'database' as const,
        mockMode: process.env.TESTLANE_JIRA_USE_MOCK === '1',
      })
    }

    const envStatus = getJiraPublicStatus()
    return jsonSuccess({
      configured: envStatus.configured,
      active: envStatus.configured,
      readOnly: false,
      enabledForDefects: envStatus.configured,
      enabledForRequirements: false,
      integrationId: null,
      integrationName: envStatus.configured ? 'Jira (env)' : null,
      jiraSiteUrl: envStatus.baseUrl,
      source: 'environment' as const,
      mockMode: process.env.TESTLANE_JIRA_USE_MOCK === '1',
      legacyEnv: envStatus,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
