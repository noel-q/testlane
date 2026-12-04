import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'
import { JiraError, offeredIssueTypes } from '@/lib/jira/client'
import { JIRA_PROJECT_KEY_ERROR, parseJiraProjectKey } from '@/lib/jira/jql'
import { resolveProjectJiraAdapter } from '@/lib/jira/resolve-project-adapter'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/**
 * GET /api/projects/[projectId]/jira/issue-types?itemType=requirements|defects&projectKey=KEY
 * BUG-385: the standard issue types the Jira project can create (no sub-tasks, no epics), in Jira's order, for the
 * Create form.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'projects', 'view')

    const url = new URL(request.url)
    const itemType = url.searchParams.get('itemType') === 'defects' ? 'defects' : 'requirements'
    // N-BUG-36: after the permission check, so an outsider still gets the refusal, not a 400.
    const projectKey = parseJiraProjectKey(url.searchParams.get('projectKey'))
    if (!projectKey) {
      return jsonError('VALIDATION_ERROR', JIRA_PROJECT_KEY_ERROR, 400)
    }

    const resolved = await resolveProjectJiraAdapter(projectId, itemType)
    if (!resolved.adapter) {
      return jsonError('JIRA_NOT_CONFIGURED', 'Jira is not configured for this project.', 404)
    }

    const issueTypes = offeredIssueTypes(await resolved.adapter.listIssueTypes(projectKey)).map((t) => ({
      id: t.id,
      name: t.name,
    }))
    return jsonSuccess({ issueTypes, mockMode: resolved.mockMode })
  } catch (err) {
    if (err instanceof JiraError) {
      return jsonError(err.code, err.message, err.status ?? 502)
    }
    return handleRouteError(err)
  }
}
