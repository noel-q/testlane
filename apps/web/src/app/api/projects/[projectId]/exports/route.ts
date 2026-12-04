import { generateExport, type GenerateExportInput } from '@testlane/db/services/report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { generateExportBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** Generate an export artifact and return its id. Fetch bytes from GET …/exports/:id. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = generateExportBodySchema.parse(await request.json())

    const artifact = await generateExport({
      actorId: actor.id,
      projectId,
      entry: body.entry,
      format: body.format,
      sections: body.sections,
      scopeLabel: body.scopeLabel,
      fileStem: body.fileStem,
      runId: body.runId,
      caseIds: body.caseIds,
      // Filter fields arrive as strings; the service checks each names something in the project (400 otherwise).
      reportOptions: body.reportOptions as GenerateExportInput['reportOptions'],
      timeZone: body.timeZone,
      planId: body.planId,
      runIds: body.runIds,
      reportScope: body.reportScope,
    })

    return jsonSuccess(artifact, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
