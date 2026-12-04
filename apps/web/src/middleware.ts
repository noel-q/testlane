import { NextResponse } from 'next/server'
import { getToken } from 'next-auth/jwt'
import type { NextRequest } from 'next/server'
import { storageBrowserOrigins } from '@testlane/db/storage/s3-config'
import { buildCsp, cdnOriginFrom } from '@/lib/security/csp'

/**
 * N-BUG-37: the page Content-Security-Policy (enforced: framing, plugins, <base>, form targets) and the full allow-list
 * as Content-Security-Policy-Report-Only. Built per request: the S3 origin comes from the running task's environment.
 * API routes and static files are outside the matcher, so the attachment route's SVG sandbox policy stays its own.
 */
function withCsp(response: NextResponse): NextResponse {
  const { enforced, reportOnly } = buildCsp({
    storageOrigins: storageBrowserOrigins(),
    cdnOrigin: cdnOriginFrom(process.env.CDN_ASSET_PREFIX),
    dev: process.env.NODE_ENV !== 'production',
  })
  response.headers.set('Content-Security-Policy', enforced)
  response.headers.set('Content-Security-Policy-Report-Only', reportOnly)
  return response
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // Public / unauthenticated-allowed paths.
  // All `/api/**` is exempt so a missing session reaches the route handler
  // (resolveSessionActor → JSON 401) instead of an HTML 307 to /login.
  // /api/runs and /api/mail already used this pattern; the rest of /api/**
  // (admin, custom-fields, projects, users) now matches (BUG-48).
  if (
    pathname === '/login' ||
    pathname === '/forgot-password' ||
    pathname === '/reset-password' ||
    pathname === '/confirm-email' || // WI-139: the email change link, often opened signed out
    pathname === '/auth/cas/callback' ||
    pathname === '/demo' || // NEW-18: public product walkthrough page
    pathname.startsWith('/demo/') || // include public/demo/* assets (matcher does not exclude them)
    pathname.startsWith('/api/') ||
    pathname.startsWith('/share/') ||
    pathname.startsWith('/_next') ||
    pathname.startsWith('/fonts') ||
    pathname.startsWith('/brand') ||
    pathname === '/icon.svg' ||
    pathname === '/apple-icon.png'
  ) {
    return withCsp(NextResponse.next())
  }

  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET })
  if (!token) {
    // Prefer NEXTAUTH_URL so Cloudflare Tunnel keeps the public host.
    // Absolute redirects via request.url become https://localhost:3000 behind cloudflared
    // (Host is local, X-Forwarded-Proto is https) and browsers then hit ERR_SSL_PROTOCOL_ERROR.
    const base =
      process.env.NEXTAUTH_URL && process.env.NEXTAUTH_URL.length > 0
        ? process.env.NEXTAUTH_URL
        : request.url
    const loginUrl = new URL('/login', base)
    // WI-109: the query too, so `?org=` (and `?id=` deep links) survive signing in.
    loginUrl.searchParams.set('callbackUrl', pathname + request.nextUrl.search)
    return withCsp(NextResponse.redirect(loginUrl))
  }

  return withCsp(NextResponse.next())
}

export const config = {
  matcher: [
    '/((?!api/|_next/static|_next/image|favicon.ico|icon.svg|apple-icon.png|fonts|brand).*)',
  ],
}
