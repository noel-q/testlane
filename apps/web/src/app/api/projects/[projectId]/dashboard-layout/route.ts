import { getDashboardLayout, upsertDashboardLayout } from '@testlane/db/services/dashboard-layout'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { upsertDashboardLayoutBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const layout = await getDashboardLayout({ actorId: actor.id, projectId })
    return jsonSuccess({ layout })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = upsertDashboardLayoutBodySchema.parse(await request.json())

    const layout = await upsertDashboardLayout({
      actorId: actor.id,
      projectId,
      order: body.order,
      hidden: body.hidden,
      grid: body.grid,
    })

    return jsonSuccess(layout)
  } catch (err) {
    return handleRouteError(err)
  }
}
