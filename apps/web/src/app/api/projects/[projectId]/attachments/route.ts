import {
  AttachmentServiceError,
  completePresignedUpload,
  createAttachment,
  createAttachmentFromBytes,
  listAttachments,
  type AttachmentEntityType,
} from '@testlane/db/services/attachment'
import { cfg, formatLimitMb } from '@testlane/db/storage/s3-config'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import {
  attachmentFormFieldsSchema,
  createAttachmentBodySchema,
  listAttachmentsQuerySchema,
  parseExternalRefQuery,
} from '@/lib/api/schemas'
import { jsonCreated, jsonError, jsonSuccess } from '@/lib/api/response'
import { assertResultsKeyMayAttachTo } from '@/lib/api/token-scope'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** Room for the multipart framing (boundaries, part headers) around a file at the form limit. */
const FORM_OVERHEAD_BYTES = 64 * 1024

/** The import-only fields as sent; undefined ones stay undefined (only present fields need the permission). */
function importFields(body: { externalSource?: string; externalId?: string; uploadedAt?: string; uploadedBy?: string }) {
  return {
    externalSource: body.externalSource,
    externalId: body.externalId,
    uploadedAt: body.uploadedAt,
    uploadedBy: body.uploadedBy,
  }
}

function tooLarge(limit: number): AttachmentServiceError {
  return new AttachmentServiceError(`File is too large. Maximum is ${formatLimitMb(limit)}.`, 'FILE_TOO_LARGE')
}

/** Content-Length as a number; null when absent or unparseable. */
function contentLength(request: Request): number | null {
  const raw = request.headers.get('content-length')
  if (raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * The JSON body as text, refused with 413 once it passes `maxBytes`: from
 * Content-Length before anything is read, else while streaming (no length sent).
 */
async function readJsonCapped(request: Request, maxBytes: number, limitForMessage: number): Promise<unknown> {
  const declared = contentLength(request)
  if (declared !== null && declared > maxBytes) throw tooLarge(limitForMessage)
  if (!request.body) return JSON.parse('')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw tooLarge(limitForMessage)
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * GET — list attachments for an entity (?entityType=&entityId=) or by external ID
 * (?externalSource=&externalId=, the owner optional then), with the pre-signed upload limit.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const url = new URL(request.url)
    const externalRef = parseExternalRefQuery(url.searchParams)
    const query = listAttachmentsQuerySchema.parse({
      entityType: url.searchParams.get('entityType') ?? undefined,
      entityId: url.searchParams.get('entityId') ?? undefined,
    })
    if (!externalRef && query.entityType === undefined) {
      return jsonError('VALIDATION_ERROR', 'Give entityType and entityId, or externalSource and externalId.', 400)
    }

    const attachments = await listAttachments({
      actorId: actor.id,
      projectId,
      entityType: query.entityType as AttachmentEntityType | undefined,
      entityId: query.entityId,
      externalRef,
    })

    return jsonSuccess({ attachments, maxBytes: cfg().attachmentMaxBytes })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST — create an attachment, three ways (WI-92):
 * - JSON `{ …, upload: { uploadId, s3UploadId?, parts? } }`: completes a pre-signed upload
 *   started at …/attachments/uploads (201; 200 when that upload was already completed);
 * - `multipart/form-data` with `entityType`, `entityId` and `file` (optional `filename`
 *   and `contentType` fields): bytes through the server, up to ATTACHMENT_FORM_MAX_BYTES;
 * - JSON `{ …, contentBase64 }`: deprecated, same limit.
 * Oversized bodies are refused from Content-Length before the body is read. All three take
 * the import-only `externalSource`/`externalId`, `uploadedAt` and `uploadedBy`; a re-sent
 * external ID answers 200 with the attachment it made (`jsonCreated`). A Run results API key may
 * only attach to run results (`test_run_case`, `run_step_result`), in all three shapes; any other
 * `entityType` is 403 TOKEN_SCOPE before anything is stored (WI-192).
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const formLimit = cfg().attachmentFormMaxBytes
    const type = (request.headers.get('content-type') ?? '').toLowerCase()

    if (type.startsWith('multipart/form-data')) {
      // request.formData() buffers the whole body in memory: refuse before touching it.
      const declared = contentLength(request)
      if (declared === null) {
        return jsonError('LENGTH_REQUIRED', 'A multipart upload must send Content-Length.', 411)
      }
      if (declared > formLimit + FORM_OVERHEAD_BYTES) throw tooLarge(formLimit)
      const form = await request.formData()
      const file = form.get('file')
      if (!(file instanceof File)) {
        return jsonError('VALIDATION_ERROR', 'The form needs a "file" field holding the file.', 400)
      }
      const text = (name: string) => {
        const value = form.get(name)
        return typeof value === 'string' && value !== '' ? value : undefined
      }
      const fields = attachmentFormFieldsSchema.parse({
        entityType: form.get('entityType'),
        entityId: form.get('entityId'),
        filename: text('filename') || file.name,
        contentType: text('contentType') || file.type || 'application/octet-stream',
        externalSource: text('externalSource'),
        externalId: text('externalId'),
        uploadedAt: text('uploadedAt'),
        uploadedBy: text('uploadedBy'),
      })
      assertResultsKeyMayAttachTo(actor.tokenAccess, fields.entityType)
      const created = await createAttachmentFromBytes({
        actorId: actor.id,
        projectId,
        entityType: fields.entityType as AttachmentEntityType,
        entityId: fields.entityId,
        filename: fields.filename,
        contentType: fields.contentType,
        bytes: new Uint8Array(await file.arrayBuffer()),
        import: importFields(fields),
      })
      return jsonCreated(created)
    }

    // A base64 body is ~4/3 of the file; completions are tiny, so one cap covers both JSON shapes.
    const body = createAttachmentBodySchema.parse(
      await readJsonCapped(request, Math.ceil((formLimit * 4) / 3) + 4096, formLimit),
    )
    assertResultsKeyMayAttachTo(actor.tokenAccess, body.entityType)
    if ('upload' in body) {
      const completed = await completePresignedUpload({
        actorId: actor.id,
        projectId,
        entityType: body.entityType as AttachmentEntityType,
        entityId: body.entityId,
        filename: body.filename,
        contentType: body.contentType,
        uploadId: body.upload.uploadId,
        s3UploadId: body.upload.s3UploadId,
        parts: body.upload.parts,
        import: importFields(body),
      })
      return jsonCreated(completed)
    }

    const created = await createAttachment({
      actorId: actor.id,
      projectId,
      entityType: body.entityType as AttachmentEntityType,
      entityId: body.entityId,
      filename: body.filename,
      contentType: body.contentType,
      contentBase64: body.contentBase64,
      import: importFields(body),
    })
    return jsonCreated(created)
  } catch (err) {
    return handleRouteError(err)
  }
}
