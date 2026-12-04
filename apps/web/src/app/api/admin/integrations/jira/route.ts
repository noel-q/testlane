import { getAdminJiraIntegration, jiraSummaryConfigured } from '@testlane/db/services/admin-jira-integration'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { getJiraPublicStatus } from '@/lib/jira/client'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/integrations/jira — admin-only connection status (no secrets).
 * Prefers the DB config table; falls back to the legacy JIRA_* env stopgap when unset.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const integration = await getAdminJiraIntegration(actor.id)
    if (integration) {
      const enabled = integration.projectScopes.filter(
        (s) => s.enabledForDefects || s.enabledForRequirements,
      )
      // WI-75: configured follows the active sign-in method, not the API token alone.
      const configured = jiraSummaryConfigured(integration)
      return jsonSuccess({
        configured,
        authMethod: integration.authMethod,
        source: 'database' as const,
        name: integration.name,
        active: integration.active,
        readOnly: integration.readOnly,
        baseUrl: integration.jiraSiteUrl,
        emailConfigured: Boolean(integration.jiraEmail),
        tokenConfigured: configured,
        scopedProjects: enabled.length,
        mockMode: process.env.TESTLANE_JIRA_USE_MOCK === '1',
      })
    }

    const envStatus = getJiraPublicStatus()
    return jsonSuccess({
      ...envStatus,
      source: 'environment' as const,
      name: envStatus.configured ? 'Jira (env)' : null,
      active: envStatus.configured,
      readOnly: false,
      mockMode: process.env.TESTLANE_JIRA_USE_MOCK === '1',
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
