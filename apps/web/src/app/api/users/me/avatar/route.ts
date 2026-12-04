import { AVATAR_MAX_BYTES, avatarTooLarge, removeOwnAvatar, setOwnAvatar } from '@testlane/db/services/user-avatar'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** Room for the multipart framing (boundaries, part headers) around a photo at the limit. */
const FORM_OVERHEAD_BYTES = 64 * 1024

const SESSION_ONLY = 'Your profile photo can only be changed from a signed-in browser session, not with an API token.'

/** Content-Length as a number; null when absent or unparseable. */
function contentLength(request: Request): number | null {
  const raw = request.headers.get('content-length')
  if (raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * WI-119: upload your own profile photo, a multipart form with the image in `file` (PNG, JPEG or WebP
 * by its first bytes, at most 2 MB). Browser session only. Answers `{ avatarUrl }`; a replaced photo's
 * object is deleted after the change commits.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, SESSION_ONLY)
    // request.formData() buffers the whole body in memory: refuse before touching it.
    const declared = contentLength(request)
    if (declared === null) {
      return jsonError('LENGTH_REQUIRED', 'A multipart upload must send Content-Length.', 411)
    }
    if (declared > AVATAR_MAX_BYTES + FORM_OVERHEAD_BYTES) throw avatarTooLarge()
    const type = (request.headers.get('content-type') ?? '').toLowerCase()
    if (!type.startsWith('multipart/form-data')) {
      return jsonError('VALIDATION_ERROR', 'Send the photo as a multipart form with a "file" field.', 400)
    }
    const form = await request.formData()
    const file = form.get('file')
    if (!(file instanceof File)) {
      return jsonError('VALIDATION_ERROR', 'The form needs a "file" field holding the photo.', 400)
    }
    return jsonSuccess(await setOwnAvatar({ actorId: actor.id, bytes: new Uint8Array(await file.arrayBuffer()) }))
  } catch (err) {
    return handleRouteError(err)
  }
}

/** WI-119: remove your own profile photo (none is a no-op). Browser session only. Answers `{ avatarUrl: null }`. */
export async function DELETE(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, SESSION_ONLY)
    return jsonSuccess(await removeOwnAvatar({ actorId: actor.id }))
  } catch (err) {
    return handleRouteError(err)
  }
}
