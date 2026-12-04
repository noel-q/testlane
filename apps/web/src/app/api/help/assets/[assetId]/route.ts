import { getHelpAssetUrl, getHelpCaptions, HelpServiceError } from '@testlane/db/services/help'
import { contentDisposition } from '@testlane/db/storage/content-disposition'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ assetId: string }> }

/**
 * GET /api/help/assets/[assetId] — N-WI-12 (Help page): a Help image or video Testlane copied into S3, as a 302 to a
 * short-lived pre-signed GET (`no-store`, as the attachment content route does; S3 answers a video's Range
 * requests). `?track=captions` answers the video's `.vtt` captions from here (`text/vtt`; a caption track from
 * S3's origin would need CORS). Any signed-in user; 404 HELP_ASSET_NOT_FOUND otherwise. Never calls BookStack.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    await resolveSessionActor(request)
    const { assetId } = await context.params
    if (new URL(request.url).searchParams.get('track') === 'captions') {
      const { bytes, filename } = await getHelpCaptions(assetId)
      return new Response(Buffer.from(bytes), {
        status: 200,
        headers: {
          'Content-Type': 'text/vtt; charset=utf-8',
          'Content-Length': String(bytes.byteLength),
          'Content-Disposition': contentDisposition(filename, true),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        },
      })
    }
    const url = await getHelpAssetUrl(assetId)
    // The URL is a bearer for its expiry: never cached, never logged.
    return new Response(null, { status: 302, headers: { Location: url, 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    if (err instanceof HelpServiceError) return jsonError(err.code, err.message, err.status)
    return handleRouteError(err)
  }
}
