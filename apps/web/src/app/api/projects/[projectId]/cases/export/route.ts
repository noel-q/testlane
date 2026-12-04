import { exportCasesCsv } from '@testlane/db/services/case-export'
import { handleRouteError } from '@/lib/api/errors'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET — WI-146: the project's live test cases as a CSV in the CSV import's layout (it re-imports unchanged), streamed a
 * page at a time. `?folderId=<id>`: that folder and its subfolders; `?folderId=__unfiled__`: unfiled cases only.
 * `testCases.view` on the project (a session or an API key); a folder not in the project is 404. Checks run before the
 * first byte; an error after it ends the stream and is logged with the project id only.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const folderId = new URL(request.url).searchParams.get('folderId')?.trim() || undefined
    const { fileName, chunks } = await exportCasesCsv({ actorId: actor.id, projectId, folderId })
    const iterator = chunks[Symbol.asyncIterator]()
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next()
          if (next.done) controller.close()
          else controller.enqueue(encoder.encode(next.value))
        } catch (err) {
          console.error(
            `[testlane] cases CSV export failed mid-stream for project ${projectId}:`,
            err instanceof Error ? err.name : 'unknown error',
          )
          controller.error(err)
        }
      },
      async cancel() {
        await iterator.return?.()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
