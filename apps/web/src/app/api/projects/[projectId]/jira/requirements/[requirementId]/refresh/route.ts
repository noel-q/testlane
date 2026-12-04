import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import {
  refreshRequirementExternalSnapshot,
  RequirementServiceError,
} from '@testlane/db/services/requirement'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'
import { JiraError } from '@/lib/jira/client'
import { resolveProjectJiraAdapter } from '@/lib/jira/resolve-project-adapter'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; requirementId: string }> }

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, requirementId } = await context.params
    await assertPermission(actor.id, projectId, 'requirements', 'edit')

    const resolved = await resolveProjectJiraAdapter(projectId, 'requirements')
    if (!resolved.adapter) {
      return jsonError('JIRA_NOT_CONFIGURED', 'Jira is not configured for this project.', 404)
    }

    const body = (await request.json()) as { issueKey?: string }
    const issueKey = body.issueKey?.trim()
    if (!issueKey) {
      return jsonError('VALIDATION_ERROR', 'issueKey is required.', 400)
    }

    const issue = await resolved.adapter.getIssue(issueKey)
    const requirement = await refreshRequirementExternalSnapshot({
      actorId: actor.id,
      projectId,
      requirementId,
      externalSummary: issue.summary,
      externalStatus: issue.status,
      externalType: issue.issueType ?? null,
      externalPriority: issue.priority ?? null,
      externalAssignee: issue.assignee ?? null,
      externalStatusCategory: issue.statusCategory ?? null,
      externalTypeLevel: issue.issueTypeLevel ?? null,
      description: issue.description ?? null,
    })
    return jsonSuccess({ requirement, mockMode: resolved.mockMode })
  } catch (err) {
    if (err instanceof JiraError) {
      return jsonError(err.code, err.message, err.status ?? 502)
    }
    if (err instanceof RequirementServiceError) {
      return jsonError(err.code, err.message, err.code === 'REQUIREMENT_NOT_FOUND' ? 404 : 400)
    }
    return handleRouteError(err)
  }
}
