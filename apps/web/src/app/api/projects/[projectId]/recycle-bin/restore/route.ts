/**
 * POST /api/projects/:projectId/recycle-bin/restore
 *
 * Session-authenticated bulk restore of up to 1,000 recycled rows of one
 * entity type. Per-entity restore routes stay the single-item path. `pinned`
 * lists the restored runs the automation retention job had moved, which the
 * restore pinned (BUG-495).
 */
import { z } from 'zod'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import {
  RECYCLE_BIN_BULK_MAX_IDS,
  runRecycleBinBulk,
} from '../bulk-ops'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  entityType: z.enum(['folder', 'test_case', 'test_run', 'test_plan']),
  entityIds: z.array(z.string().min(1)).min(1).max(RECYCLE_BIN_BULK_MAX_IDS),
})

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = bodySchema.parse(await request.json())

    const result = await runRecycleBinBulk({
      actorId: actor.id,
      projectId,
      entityType: body.entityType,
      entityIds: body.entityIds,
      action: 'restore',
    })

    return jsonSuccess({
      entityType: result.entityType,
      restoredCount: result.succeeded.length,
      succeeded: result.succeeded,
      failed: result.failed,
      // BUG-495: restored runs the automation retention job had moved, now pinned.
      pinned: result.pinned,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
