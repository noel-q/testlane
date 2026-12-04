import { getImportReportCsv } from '@testlane/db/services/import-report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ reportId: string }>
}

/** GET /api/admin/import-history/:reportId/report — CSV download (global admin+). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { reportId } = await context.params
    const { csv, fileName } = await getImportReportCsv({
      actorId: actor.id,
      reportId,
    })
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv;charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
