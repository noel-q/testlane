import { getExportArtifact } from '@testlane/db/services/report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; artifactId: string }>
}

/** Stream a previously generated artifact by id. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, artifactId } = await context.params
    const artifact = await getExportArtifact(actor.id, projectId, artifactId)
    const mime = artifact.kind === 'csv' ? 'text/csv;charset=utf-8' : 'text/html;charset=utf-8'
    return new Response(artifact.content, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Disposition': `attachment; filename="${artifact.fileName}"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
