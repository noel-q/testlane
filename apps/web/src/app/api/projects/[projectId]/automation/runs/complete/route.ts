import { assertCanIngest, completeAutomationRuns } from '@testlane/db/services/automation-ingest'
import { handleAutomationRouteError } from '@/lib/api/errors'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { jsonSuccess } from '@/lib/api/response'
import { automationCompleteBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-158a (A9): a pipeline closes the runs its shards filled, by id (`{ runIds }`, up to 100) or by its run key
 * (`{ source, key: { name: value } }`), so the next post with the same key values makes a new run. Needs the
 * ingest's permissions (checked first) and, per run, permission to edit runs. Answers what happened to each run.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertCanIngest(actor.id, projectId)
    const body = automationCompleteBodySchema.parse(await readJsonWithLimit(request))
    return jsonSuccess(
      await completeAutomationRuns({
        actorId: actor.id,
        projectId,
        ...('runIds' in body ? { runIds: body.runIds } : { source: body.source, key: body.key }),
      }),
    )
  } catch (err) {
    return handleAutomationRouteError(err)
  }
}
