import { InsufficientPermissionsError, isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import {
  jiraGatewayBaseUrl,
  resolveAdminJiraTestCredentials,
} from '@testlane/db/services/admin-jira-integration'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { testAdminJiraIntegrationBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'
import { JiraError, testJiraConnection } from '@/lib/jira/client'
import { createMockJiraAdapter } from '@/lib/jira/mock-adapter'
import { lookupJiraCloudId, MOCK_JIRA_CLOUD_ID } from '@/lib/jira/oauth'

export const dynamic = 'force-dynamic'

// Mirrors apps/web/src/app/api/admin/email/test/route.ts's assertRouteAdmin() and
// AdminJiraIntegrationService's own assertGlobalAdmin() (admin-or-super_admin, confirmed
// with Riley 2026-09-16 as the intended scope for managing/testing the Jira integration).
// GET/PUT/DELETE on /api/admin/jira-integration already enforce this via the service layer;
// this route only ever called resolveSessionActor() (session exists) with no role check at
// all, letting any authenticated user probe arbitrary Jira credentials server-side.
function assertRouteAdmin(level: number): void {
  if (!isOrgAdminLevel(level)) {
    throw new InsufficientPermissionsError('Insufficient permissions for this action.')
  }
}

/**
 * POST /api/admin/jira-integration/test — validate credentials before save. Admin-only.
 * WI-75: tests either sign-in method; a blank secret uses the stored one; returns the Cloud ID
 * when the gateway is needed (looked up from the site URL if none is known).
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const body = testAdminJiraIntegrationBodySchema.parse(await request.json())
    // Validates the body and the stored-secret rules even in mock mode; no network call.
    const resolved = await resolveAdminJiraTestCredentials(actor.id, body)

    if (process.env.TESTLANE_JIRA_USE_MOCK === '1') {
      const mock = createMockJiraAdapter()
      const result = await mock.testConnection()
      const cloudId = resolved.usesGateway ? resolved.cloudId ?? MOCK_JIRA_CLOUD_ID : null
      return jsonSuccess({ ...result, cloudId, mock: true })
    }

    const cloudId = resolved.usesGateway
      ? resolved.cloudId ?? (await lookupJiraCloudId(resolved.siteUrl))
      : null
    const result = await testJiraConnection({
      siteUrl: resolved.siteUrl,
      apiBaseUrl: cloudId ? jiraGatewayBaseUrl(cloudId) : resolved.siteUrl,
      auth: resolved.auth,
    })
    return jsonSuccess({ ...result, cloudId, mock: false })
  } catch (err) {
    if (err instanceof JiraError) {
      const status =
        err.code === 'JIRA_AUTH_FAILED'
          ? 401
          : err.status && err.status >= 400 && err.status < 600
            ? err.status
            : 502
      return jsonError(err.code, err.message, status)
    }
    return handleRouteError(err)
  }
}
