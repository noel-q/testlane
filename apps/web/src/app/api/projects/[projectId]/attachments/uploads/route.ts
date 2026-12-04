import { preparePresignedUpload, type AttachmentEntityType } from '@testlane/db/services/attachment'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { presignUploadBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { assertResultsKeyMayAttachTo } from '@/lib/api/token-scope'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * POST — step one of a pre-signed upload (WI-92): the same checks as a create,
 * then a URL to PUT the file to (or, above 32 MiB, one URL per 8 MiB part).
 * No attachment exists until POST …/attachments completes it with `uploadId`.
 * With an external ID the project already has: 200 `{ existing: true, attachment }`.
 * A Run results API key may only attach to run results (`test_run_case`, `run_step_result`);
 * any other `entityType` is 403 TOKEN_SCOPE (WI-192).
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = presignUploadBodySchema.parse(await request.json())
    assertResultsKeyMayAttachTo(actor.tokenAccess, body.entityType)

    const upload = await preparePresignedUpload({
      actorId: actor.id,
      projectId,
      entityType: body.entityType as AttachmentEntityType,
      entityId: body.entityId,
      filename: body.filename,
      contentType: body.contentType,
      sizeBytes: body.sizeBytes,
      import: { externalSource: body.externalSource, externalId: body.externalId },
    })

    // The one 200 whose body differs from the 201: `{ existing: true, attachment }`, no URL (WI-92).
    return jsonSuccess(upload, 'existing' in upload ? 200 : 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
