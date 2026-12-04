import { listMyWorkRunCases, type MyWorkCaseSortBy } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { parseMyWorkListFilters } from '../../../parse-filters'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; runId: string }> }

const VALID_SORT_BY: ReadonlySet<MyWorkCaseSortBy> = new Set(['caseKey', 'title', 'status'])
const VALID_PAGE_SIZES = new Set([10, 25, 50, 100])

/** GET — one page of the caller's assigned cases in a single run (NEW-08). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, runId } = await context.params
    const url = new URL(request.url)
    const { assigneeUserId, status, completed, includeClosed, q } = parseMyWorkListFilters(url)

    const limitRaw = Number(url.searchParams.get('limit') ?? 25)
    const limit = VALID_PAGE_SIZES.has(limitRaw) ? limitRaw : 25
    const offsetRaw = Number(url.searchParams.get('offset') ?? 0)
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0
    const sortByParam = url.searchParams.get('sortBy')
    const sortBy =
      sortByParam && VALID_SORT_BY.has(sortByParam as MyWorkCaseSortBy)
        ? (sortByParam as MyWorkCaseSortBy)
        : undefined
    const sortDirParam = url.searchParams.get('sortDir')
    const sortDir = sortDirParam === 'desc' ? 'desc' : sortDirParam === 'asc' ? 'asc' : undefined

    const page = await listMyWorkRunCases({
      actorId: actor.id,
      projectId,
      runId,
      assigneeUserId,
      filters: { status, runId, completed, includeClosed, q },
      limit,
      offset,
      sortBy,
      sortDir,
    })
    return jsonSuccess(page)
  } catch (err) {
    return handleRouteError(err)
  }
}
