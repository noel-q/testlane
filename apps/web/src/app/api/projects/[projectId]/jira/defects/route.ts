import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import {
  assertCanLinkRunCase,
  DefectServiceError,
  linkDefectFromJira,
  resolveTestRunCaseId,
} from '@testlane/db/services/defect'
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
  testRunId: z.string().length(26).optional(),
  testRunCaseId: z.string().length(26).optional(),
  testCaseId: z.string().length(26).optional(),
  issueKey: z.string().trim().min(1).max(100),
})

const createBodySchema = z.object({
  action: z.literal('create'),
  testRunId: z.string().length(26).optional(),
  testRunCaseId: z.string().length(26).optional(),
  testCaseId: z.string().length(26).optional(),
  jiraProjectKey: z.string().trim().min(1).max(50),
  issueType: z.string().trim().min(1).max(100),
  /** BUG-385: the chosen type's id; Jira creates by it. `issueType` (the name) stays the fallback for externalType. */
  issueTypeId: z.string().trim().min(1).max(50).optional(),
  summary: z.string().trim().min(1).max(500),
  description: z.string().max(10000).optional(),
  labels: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

async function resolveRunCaseId(
  projectId: string,
  testRunId: string,
  testRunCaseId?: string,
  testCaseId?: string,
): Promise<string> {
  if (testRunCaseId) return testRunCaseId
  if (!testCaseId) {
    throw new DefectServiceError('testRunCaseId or testCaseId is required.', 'CASE_NOT_FOUND')
  }
  return resolveTestRunCaseId({ projectId, testRunId, testCaseId })
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'defects', 'create')

    const resolved = await resolveProjectJiraAdapter(projectId, 'defects')
    if (!resolved.adapter || !resolved.status.enabledForDefects) {
      return jsonError('JIRA_NOT_CONFIGURED', 'Jira defects integration is not enabled.', 404)
    }

    const json = await request.json()
    const linkParsed = linkBodySchema.safeParse(json)
    if (linkParsed.success) {
      let testRunCaseId: string | undefined
      if (linkParsed.data.testRunId) {
        testRunCaseId = await resolveRunCaseId(
          projectId,
          linkParsed.data.testRunId,
          linkParsed.data.testRunCaseId,
          linkParsed.data.testCaseId,
        )
      }
      const issue = await resolved.adapter.getIssue(linkParsed.data.issueKey)
      const result = await linkDefectFromJira({
        actorId: actor.id,
        projectId,
        testRunId: linkParsed.data.testRunId,
        testRunCaseId,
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
        // N-BUG-24: a key already in the project reuses its defect (200) instead of adding a second one (201).
        reuseExisting: true,
      })
      return jsonSuccess({ ...result, mockMode: resolved.mockMode }, result.reused ? 200 : 201)
    }

    const createParsed = createBodySchema.safeParse(json)
    if (!createParsed.success) {
      return jsonError('VALIDATION_ERROR', 'Invalid Jira defects request body.', 400)
    }
    if (resolved.status.readOnly) {
      return jsonError('JIRA_READ_ONLY', 'This Jira connection is read-only.', 403)
    }

    let testRunCaseId: string | undefined
    if (createParsed.data.testRunId) {
      testRunCaseId = await resolveRunCaseId(
        projectId,
        createParsed.data.testRunId,
        createParsed.data.testRunCaseId,
        createParsed.data.testCaseId,
      )
      // BUG-241: check the run case (a client-supplied testRunCaseId included) before Jira creates
      // anything, so a run in the bin or still building never gets an orphan issue.
      await assertCanLinkRunCase({
        actorId: actor.id,
        projectId,
        testRunId: createParsed.data.testRunId,
        testRunCaseId,
      })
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
    const result = await linkDefectFromJira({
      actorId: actor.id,
      projectId,
      testRunId: createParsed.data.testRunId,
      testRunCaseId,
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
    if (err instanceof DefectServiceError) {
      const status =
        err.code === 'DEFECT_NOT_FOUND' || err.code === 'RUN_NOT_FOUND' || err.code === 'CASE_NOT_FOUND'
          ? 404
          : 400
      return jsonError(err.code, err.message, status)
    }
    return handleRouteError(err)
  }
}
