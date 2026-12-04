import { cloneProjectOrQueue } from '@testlane/db/services/project-clone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { cloneProjectBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

// Any active user can clone a project they can view (see ProjectCloneService.ts's
// file header for why this doesn't require global-admin like POST /api/projects does).
// BUG-274: a source of 1,000 cases or more is cloned by a project_clone job: 202 with the job.
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = cloneProjectBodySchema.parse(await request.json().catch(() => ({})))

    const result = await cloneProjectOrQueue({
      actorId: actor.id,
      sourceProjectId: projectId,
      slug: body.slug,
      name: body.name,
    })
    if (result.kind === 'queued') {
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: result.jobId, status: result.status, caseCount: result.caseCount }, 202)
    }
    return jsonSuccess(result.project, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
