/**
 * POST /api/projects/:projectId/scheduled-runs/fire-due — create any runs this
 * project's schedules owe now (WI-39). The Plans screen calls it on load and
 * from "Check for due runs"; the scheduler tick does the same for every project.
 *
 * Claims each due slot in the request (a second caller finds nothing), answers
 * 202 with the claimed schedule ids, and creates the runs after the response:
 * a large plan's run can take longer than a request should. Each run is
 * created as its schedule's creator, not the caller.
 */
import { after } from 'next/server'
import {
  claimDueScheduledRunsForActor,
  spawnClaimedScheduledRun,
} from '@testlane/db/services/scheduled-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params

    const claims = await claimDueScheduledRunsForActor({ actorId: actor.id, projectId })
    if (claims.length > 0) {
      after(async () => {
        for (const claim of claims) {
          await spawnClaimedScheduledRun(claim, 'browser')
        }
      })
    }

    return jsonSuccess({ claimed: claims.map((claim) => claim.scheduleId) }, 202)
  } catch (err) {
    return handleRouteError(err)
  }
}
