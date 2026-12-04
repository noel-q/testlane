import { getEffectivePermissions, getEffectiveProjectLevel, getEffectiveProjectRole } from '@testlane/db/rbac/assert-min-role'
import { resolveRunPolicies, runPolicyAllows } from '@testlane/db/runs/run-policy'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/**
 * Effective role (for display) plus the resolved permission set that
 * actually authorizes the session (Epic 12), and the project's run policies (WI-134):
 * each resolved value and whether this actor may re-open a closed run or change a
 * recorded result (the permission AND the policy, as the server enforces them).
 * BUG-368: the policies are answered only to someone who can reach the project (`permissions` is
 * non-null); to anyone else `runPolicies` is null, with the same 200 and `role: null` as before.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params

    const role = await getEffectiveProjectRole(actor.id, projectId)
    const permissions = await getEffectivePermissions(actor.id, projectId)
    const level = await getEffectiveProjectLevel(actor.id, projectId)
    const policies = permissions === null ? null : await resolveRunPolicies(projectId)

    return jsonSuccess({
      role,
      level,
      orgLevel: actor.level,
      permissions,
      canManageProjects: permissions?.['projects.edit'] === true,
      runPolicies:
        policies === null
          ? null
          : {
              reopenRuns: policies.allowReopeningTestRuns,
              editResults: policies.allowEditingTestResults,
              canReopenRuns:
                permissions?.['testRuns.edit'] === true && runPolicyAllows(policies.allowReopeningTestRuns.effective, level),
              canEditRecordedResults:
                permissions?.['testRuns.execute'] === true && runPolicyAllows(policies.allowEditingTestResults.effective, level),
            },
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
