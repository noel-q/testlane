import {
  deleteAdminJiraIntegration,
  getAdminJiraIntegration,
  jiraUsesGateway,
  listJiraProjectScopeTemplate,
  upsertAdminJiraIntegration,
} from '@testlane/db/services/admin-jira-integration'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { upsertAdminJiraIntegrationBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { lookupJiraCloudId, MOCK_JIRA_CLOUD_ID } from '@/lib/jira/oauth'

export const dynamic = 'force-dynamic'

/** GET /api/admin/jira-integration — org Jira connection (no secrets). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const [integration, projectScopeTemplate] = await Promise.all([
      getAdminJiraIntegration(actor.id),
      listJiraProjectScopeTemplate(actor.id),
    ])
    return jsonSuccess({ integration, projectScopeTemplate })
  } catch (err) {
    return handleRouteError(err)
  }
}

function trimSiteUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/**
 * WI-75: when the active method needs the Atlassian gateway and neither the body nor the stored
 * row (for the same site) has a Cloud ID, look it up from the site URL. A failed lookup leaves it
 * blank, and the service answers 400 naming the Cloud ID.
 */
async function cloudIdForSave(
  actorId: string,
  body: ReturnType<typeof upsertAdminJiraIntegrationBodySchema.parse>,
): Promise<string | undefined> {
  if (body.jiraCloudId?.trim()) return body.jiraCloudId.trim()
  const stored = await getAdminJiraIntegration(actorId)
  const scoped = body.apiTokenScoped ?? stored?.apiTokenScoped ?? false
  if (!jiraUsesGateway(body.authMethod, scoped)) return undefined
  if (stored?.jiraCloudId && trimSiteUrl(stored.jiraSiteUrl) === trimSiteUrl(body.jiraSiteUrl)) return undefined
  if (process.env.TESTLANE_JIRA_USE_MOCK === '1') return MOCK_JIRA_CLOUD_ID
  try {
    return await lookupJiraCloudId(body.jiraSiteUrl)
  } catch {
    return undefined
  }
}

/** PUT /api/admin/jira-integration — create or update the org Jira connection. */
export async function PUT(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const body = upsertAdminJiraIntegrationBodySchema.parse(await request.json())
    const integration = await upsertAdminJiraIntegration({
      actorId: actor.id,
      ...body,
      jiraCloudId: await cloudIdForSave(actor.id, body),
    })
    return jsonSuccess({ integration })
  } catch (err) {
    return handleRouteError(err)
  }
}

/** DELETE /api/admin/jira-integration — remove the org Jira connection. */
export async function DELETE(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const integrationId = url.searchParams.get('id')
    if (!integrationId) {
      return handleRouteError(new Error('Integration id is required.'))
    }
    await deleteAdminJiraIntegration(actor.id, integrationId)
    return jsonSuccess({ deleted: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
