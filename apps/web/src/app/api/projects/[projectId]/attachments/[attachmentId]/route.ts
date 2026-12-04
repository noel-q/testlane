import { deleteAttachment, getAttachment } from '@testlane/db/services/attachment'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; attachmentId: string }>
}

/** GET — one attachment's metadata. The file itself: GET /api/attachments/{id}/content. */
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(_request)
    const { projectId, attachmentId } = await context.params

    const attachment = await getAttachment({
      actorId: actor.id,
      projectId,
      attachmentId,
    })

    return jsonSuccess(attachment)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** DELETE — soft-delete an attachment and delete its file. */
export async function DELETE(_request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(_request)
    const { projectId, attachmentId } = await context.params

    await deleteAttachment({
      actorId: actor.id,
      projectId,
      attachmentId,
    })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
