import { cacheRequirementJiraSnapshots, listRequirements } from '@testlane/db/services/requirement'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listRequirementsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import {
  applyJiraSnapshot,
  hydrateLinkedIssueSnapshots,
  snapshotCachePatchIfChanged,
} from '@/lib/jira/hydrate-linked-issues'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET — list the project's requirements (new-tables candidate, Phase D), or look up `?ids=` (BUG-370). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listRequirementsQuerySchema.parse({
      limit: searchParams.get('limit') ?? undefined,
      offset: searchParams.get('offset') ?? undefined,
      ids: searchParams.get('ids') ?? undefined,
    })

    const { requirements, storedTitles, hasMore } = await listRequirements({
      actorId: actor.id,
      projectId,
      limit: query.limit,
      offset: query.offset,
      ids: query.ids,
    })
    const snapshots = await hydrateLinkedIssueSnapshots(
      projectId,
      'requirements',
      requirements.map((r) => r.externalKey),
    )
    const hydrated = requirements.map((r) =>
      applyJiraSnapshot(r, r.externalKey ? snapshots.get(r.externalKey) : undefined),
    )
    // BUG-191: write only rows whose Jira snapshot differs from the stored one.
    await cacheRequirementJiraSnapshots(
      requirements.flatMap((stored, i) => {
        if (!stored.externalKey || !snapshots.has(stored.externalKey)) return []
        const patch = snapshotCachePatchIfChanged(
          { ...stored, title: storedTitles.get(stored.id) ?? stored.title },
          hydrated[i],
        )
        return patch ? [patch] : []
      }),
    )

    return jsonSuccess({ requirements: hydrated, hasMore })
  } catch (err) {
    return handleRouteError(err)
  }
}

