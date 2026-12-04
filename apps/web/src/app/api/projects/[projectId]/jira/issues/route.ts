import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import {
  assertCanLinkRunCase,
  assertDefectInProject,
  DefectServiceError,
  linkDefect,
  resolveTestRunCaseId,
  updateDefect,
} from '@testlane/db/services/defect'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createJiraIssueBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'
import { createJiraIssue, getJiraPublicStatus, JiraError } from '@/lib/jira/client'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET /api/projects/[projectId]/jira/issues — contributor-visible config status (no secrets).
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'defects', 'view')

    const status = getJiraPublicStatus()
    return jsonSuccess({
      configured: status.configured,
      baseUrl: status.baseUrl,
      projectKey: status.projectKey,
      issueType: status.issueType,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/projects/[projectId]/jira/issues
 * Create a Jira issue from Testlane (defect and/or failed run-case context).
 * Optionally stores key/URL on a defect entity and/or links the run case.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'defects', 'create')

    const body = createJiraIssueBodySchema.parse(await request.json())

    // BUG-241: everything that would refuse the defect update or the run-case link runs before
    // Jira is called, so a refusal never leaves an issue in Jira with no Testlane link.
    if (body.defectId) {
      await assertPermission(actor.id, projectId, 'defects', 'edit')
      await assertDefectInProject(projectId, body.defectId)
    }
    let testRunCaseId: string | null = null
    if (body.testRunId && (body.testCaseId || body.testRunCaseId)) {
      testRunCaseId =
        body.testRunCaseId ??
        (await resolveTestRunCaseId({
          projectId,
          testRunId: body.testRunId,
          testCaseId: body.testCaseId!,
        }))
      await assertCanLinkRunCase({ actorId: actor.id, projectId, testRunId: body.testRunId, testRunCaseId })
    }

    const descriptionParts = [body.description?.trim()].filter(Boolean) as string[]
    descriptionParts.push(`Created from Testlane project ${projectId}.`)
    if (body.defectId) descriptionParts.push(`Testlane defect id: ${body.defectId}`)
    if (body.testRunId) descriptionParts.push(`Testlane run id: ${body.testRunId}`)
    if (body.testCaseId) descriptionParts.push(`Testlane case id: ${body.testCaseId}`)

    const issue = await createJiraIssue({
      summary: body.summary,
      description: descriptionParts.join('\n'),
      assigneeEmail: body.assigneeEmail,
      assigneeAccountId: body.assigneeAccountId,
      labels: ['testlane'],
    })

    let defect: Awaited<ReturnType<typeof updateDefect>> | null = null
    if (body.defectId) {
      defect = await updateDefect({
        actorId: actor.id,
        projectId,
        defectId: body.defectId,
        externalKey: issue.key,
        externalUrl: issue.browseUrl,
      })
    }

    let link: Awaited<ReturnType<typeof linkDefect>> | null = null
    if (body.testRunId && testRunCaseId) {
      link = await linkDefect({
        actorId: actor.id,
        projectId,
        testRunId: body.testRunId,
        testRunCaseId,
        defectRef: issue.key,
        defectUrl: issue.browseUrl,
      })
    }

    return jsonSuccess(
      {
        issue: {
          id: issue.id,
          key: issue.key,
          browseUrl: issue.browseUrl,
        },
        defect,
        link,
      },
      201,
    )
  } catch (err) {
    if (err instanceof JiraError) {
      const status =
        err.code === 'JIRA_NOT_CONFIGURED'
          ? 503
          : err.status && err.status >= 400 && err.status < 600
            ? err.status
            : 502
      return jsonError(err.code, err.message, status)
    }
    if (err instanceof DefectServiceError) {
      const status =
        err.code === 'RUN_NOT_FOUND' || err.code === 'CASE_NOT_FOUND' || err.code === 'DEFECT_NOT_FOUND'
          ? 404
          : 400
      return jsonError(err.code, err.message, status)
    }
    return handleRouteError(err)
  }
}
