import { getAttachmentContent } from '@testlane/db/services/attachment'
import { contentDisposition } from '@testlane/db/storage/content-disposition'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ attachmentId: string }>
}

/**
 * GET — an attachment's file (WI-92), project-less so rich text can point at it
 * by id. The project comes from the row and needs `attachments.view`. A file in
 * S3 is a 302 to a short-lived pre-signed GET; a legacy base64 row is served
 * here. `?inline=1` shows PNG, JPEG, GIF, WebP and BMP inline, and plays MP4 and
 * WebM videos inline with their own type (WI-158b; S3 answers the player's Range
 * requests). An SVG with `?inline=1` (up to 5 MB) is served from here, never from
 * S3's origin: `image/svg+xml` for an `<img>` preview, under
 * `Content-Security-Policy: sandbox` with nosniff and an attachment disposition, so
 * opened directly it downloads and its scripts never run. Everything else, and an
 * SVG without `?inline=1`, downloads.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { attachmentId } = await context.params
    const inline = new URL(request.url).searchParams.get('inline') === '1'

    const content = await getAttachmentContent({ actorId: actor.id, attachmentId, inline })
    if (content.kind === 'svg') {
      return new Response(Buffer.from(content.bytes), {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml',
          'Content-Length': String(content.bytes.byteLength),
          // Attachment: a direct visit downloads; an <img> renders it regardless, and never runs its scripts.
          'Content-Disposition': contentDisposition(content.filename, false),
          'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        },
      })
    }
    if (content.kind === 's3') {
      // The URL is a bearer for its expiry: never cached, never logged.
      return new Response(null, {
        status: 302,
        headers: { Location: content.url, 'Cache-Control': 'private, no-store' },
      })
    }
    return new Response(Buffer.from(content.bytes), {
      status: 200,
      headers: {
        'Content-Type': content.contentType,
        'Content-Length': String(content.bytes.byteLength),
        'Content-Disposition': contentDisposition(content.filename, content.inline),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
