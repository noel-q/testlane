/**
 * The public API (WI-190): the endpoints scripts may call, which also answer under `/api/v1/…`.
 *
 * One list, `public-api-routes.json`, read by the `/api/v1` rewrites in `next.config.ts`, by WI-188's
 * `results` (CI) key scope, and by the API reference page (WI-159), so they can't disagree. A path is in
 * Next.js form without the version (`/api/runs/:runId/cases`); every `:param` is a 26-character id.
 * The app itself keeps calling the unversioned paths.
 */
import routes from './public-api-routes.json'

export type PublicApiRoute = { method: string; path: string; results: boolean }

export const PUBLIC_API_ROUTES: readonly PublicApiRoute[] = routes

export const PUBLIC_API_VERSION_PREFIX = '/api/v1'

/** Testlane's ids (ULIDs) are 26 characters; a parameter matches nothing else, so static siblings stay out. */
export const PUBLIC_API_ID_PATTERN = '[0-9A-Za-z]{26}'

/** A pathname without its query, trailing slash or `/api/v1` version: `/api/v1/runs/x/` and `/api/runs/x` compare equal. */
export function normalizeApiPath(pathname: string): string {
  let path = pathname.split(/[?#]/, 1)[0]
  if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '')
  if (path === PUBLIC_API_VERSION_PREFIX || path.startsWith(PUBLIC_API_VERSION_PREFIX + '/')) {
    path = '/api' + path.slice(PUBLIC_API_VERSION_PREFIX.length)
  }
  return path
}

function pathPattern(path: string): RegExp {
  const body = path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? PUBLIC_API_ID_PATTERN : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/')
  return new RegExp(`^${body}$`)
}

const MATCHERS = PUBLIC_API_ROUTES.map((route) => ({ route, pattern: pathPattern(route.path) }))

/** The public route a request is for (versioned or not), or null when the method and path aren't public. */
export function matchPublicRoute(method: string, pathname: string): PublicApiRoute | null {
  const path = normalizeApiPath(pathname)
  const verb = method.toUpperCase()
  return MATCHERS.find(({ route, pattern }) => route.method === verb && pattern.test(path))?.route ?? null
}
