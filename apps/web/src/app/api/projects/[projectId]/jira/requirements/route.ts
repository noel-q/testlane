import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import {
  assertCanLinkRequirementCase,
  linkRequirementFromJira,
  RequirementServiceError,
} from '@testlane/db/services/requirement'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'
import { JiraError } from '@/lib/jira/client'
import { resolveProjectJiraAdapter } from '@/lib/jira/resolve-project-adapter'
import { z } from 'zod'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

const linkBodySchema = z.object({
  action: z.literal('link'),
  caseId: z.string().length(26).optional(),
  issueKey: z.string().trim().min(1).max(100),
})

const createBodySchema = z.object({
  action: z.literal('create'),
  caseId: z.string().length(26).optional(),
  jiraProjectKey: z.string().trim().min(1).max(50),
  issueType: z.string().trim().min(1).max(100),
  /** BUG-385: the chosen type's id; Jira creates by it. `issueType` (the name) stays the fallback for externalType. */
  issueTypeId: z.string().trim().min(1).max(50).optional(),
  summary: z.string().trim().min(1).max(500),
  description: z.string().max(10000).optional(),
  includeTestSteps: z.boolean().optional(),
  labels: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'requirements', 'create')

    const resolved = await resolveProjectJiraAdapter(projectId, 'requirements')
    if (!resolved.adapter || !resolved.status.enabledForRequirements) {
      return jsonError('JIRA_NOT_CONFIGURED', 'Jira requirements integration is not enabled.', 404)
    }

    const json = await request.json()
    const linkParsed = linkBodySchema.safeParse(json)
    if (linkParsed.success) {
      const issue = await resolved.adapter.getIssue(linkParsed.data.issueKey)
      const result = await linkRequirementFromJira({
        actorId: actor.id,
        projectId,
        caseId: linkParsed.data.caseId,
        externalKey: issue.key,
        externalUrl: issue.browseUrl,
        externalSummary: issue.summary,
        externalStatus: issue.status,
        externalType: issue.issueType ?? null,
        externalPriority: issue.priority ?? null,
        externalAssignee: issue.assignee ?? null,
        externalStatusCategory: issue.statusCategory ?? null,
        externalTypeLevel: issue.issueTypeLevel ?? null,
        description: issue.description ?? null,
        title: issue.summary,
        // N-BUG-23: a key already in the project reuses its requirement (200) instead of adding a second one (201).
        reuseExisting: true,
      })
      return jsonSuccess({ ...result, mockMode: resolved.mockMode }, result.reused ? 200 : 201)
    }

    const createParsed = createBodySchema.safeParse(json)
    if (!createParsed.success) {
      return jsonError('VALIDATION_ERROR', 'Invalid Jira requirements request body.', 400)
    }
    if (resolved.status.readOnly) {
      return jsonError('JIRA_READ_ONLY', 'This Jira connection is read-only.', 403)
    }
    // BUG-380, BUG-241: check the case (held by a background job → 409 JOB_IN_PROGRESS) before Jira creates the issue,
    // so nothing that would refuse the case link runs after Jira has made it.
    if (createParsed.data.caseId) {
      await assertCanLinkRequirementCase({ actorId: actor.id, projectId, caseId: createParsed.data.caseId })
    }

    const created = await resolved.adapter.createIssue({
      projectKey: createParsed.data.jiraProjectKey,
      issueType: createParsed.data.issueType,
      issueTypeId: createParsed.data.issueTypeId,
      summary: createParsed.data.summary,
      description: createParsed.data.description,
      labels: ['testlane', ...(createParsed.data.labels ?? [])],
      dueDate: createParsed.data.dueDate,
    })
    const snapshot = await resolved.adapter.getIssue(created.key)
    const result = await linkRequirementFromJira({
      actorId: actor.id,
      projectId,
      caseId: createParsed.data.caseId,
      externalKey: snapshot.key,
      externalUrl: snapshot.browseUrl,
      externalSummary: snapshot.summary,
      externalStatus: snapshot.status,
      externalType: snapshot.issueType ?? createParsed.data.issueType,
      externalPriority: snapshot.priority ?? null,
      externalAssignee: snapshot.assignee ?? null,
      externalStatusCategory: snapshot.statusCategory ?? null,
      externalTypeLevel: snapshot.issueTypeLevel ?? null,
      description: snapshot.description ?? createParsed.data.description ?? null,
      title: snapshot.summary,
    })
    return jsonSuccess({ ...result, issue: created, mockMode: resolved.mockMode }, 201)
  } catch (err) {
    if (err instanceof JiraError) {
      return jsonError(err.code, err.message, err.status ?? 502)
    }
    if (err instanceof RequirementServiceError) {
      const status = err.code === 'REQUIREMENT_NOT_FOUND' ? 404 : 400
      return jsonError(err.code, err.message, status)
    }
    return handleRouteError(err)
  }
}
