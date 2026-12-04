import { cacheDefectJiraSnapshots, listDefects } from '@testlane/db/services/defect'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listDefectsQuerySchema } from '@/lib/api/schemas'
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

/** GET — list the project's defect entities (new-tables candidate, Phase E), search `?q=`, or look up `?ids=` (BUG-370). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listDefectsQuerySchema.parse({
      limit: searchParams.get('limit') ?? undefined,
      offset: searchParams.get('offset') ?? undefined,
      ids: searchParams.get('ids') ?? undefined,
      q: searchParams.get('q') ?? undefined,
    })

    const { defects, storedTitles, hasMore } = await listDefects({
      actorId: actor.id,
      projectId,
      limit: query.limit,
      offset: query.offset,
      ids: query.ids,
      q: query.q,
    })
    const snapshots = await hydrateLinkedIssueSnapshots(
      projectId,
      'defects',
      defects.map((d) => d.externalKey),
    )
    const hydrated = defects.map((d) =>
      applyJiraSnapshot(d, d.externalKey ? snapshots.get(d.externalKey) : undefined),
    )
    // BUG-191: write only rows whose Jira snapshot differs from the stored one.
    await cacheDefectJiraSnapshots(
      defects.flatMap((stored, i) => {
        if (!stored.externalKey || !snapshots.has(stored.externalKey)) return []
        const patch = snapshotCachePatchIfChanged(
          { ...stored, title: storedTitles.get(stored.id) ?? stored.title },
          hydrated[i],
        )
        return patch ? [patch] : []
      }),
    )

    return jsonSuccess({ defects: hydrated, hasMore })
  } catch (err) {
    return handleRouteError(err)
  }
}

