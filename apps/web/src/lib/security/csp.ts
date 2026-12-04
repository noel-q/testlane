/**
 * N-BUG-37: the page Content-Security-Policy, built per request in src/middleware.ts.
 *
 * - `enforced`: only what is safe without nonces and that nothing in Testlane needs: no framing (clickjacking), no plugins,
 *   no `<base>` rewriting, forms post only to Testlane.
 * - `reportOnly`: the full source allow-list, the target for a later enforcement branch. Violations show in the browser
 *   console and block nothing. `frame-ancestors` is left out: browsers ignore it in a report-only policy.
 *
 * `'unsafe-inline'` scripts: Next's inline runtime and the theme boot script carry no nonce. `'unsafe-eval'` only in
 * `next dev`. Pure, so it runs on the edge runtime.
 */

export type CspInput = {
  /** storageBrowserOrigins(): where presigned S3 URLs point (images, media, direct uploads). */
  storageOrigins: string[]
  /** The origin of CDN_ASSET_PREFIX, when set: Next serves its JS, CSS and fonts from there. */
  cdnOrigin?: string | null
  /** `next dev` (NODE_ENV !== 'production'): its runtime needs eval. */
  dev: boolean
}

export const ENFORCED_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'"

/** The Tabler icon stylesheet and its webfont (app/layout.tsx). */
const JSDELIVR = 'https://cdn.jsdelivr.net'

function directive(name: string, sources: Array<string | null | undefined | false>): string {
  return [name, ...sources.filter((s): s is string => Boolean(s))].join(' ')
}

export function buildCsp({ storageOrigins, cdnOrigin, dev }: CspInput): { enforced: string; reportOnly: string } {
  const cdn = cdnOrigin || null
  const reportOnly = [
    directive('default-src', ["'self'"]),
    directive('script-src', ["'self'", "'unsafe-inline'", dev && "'unsafe-eval'", cdn]),
    directive('style-src', ["'self'", "'unsafe-inline'", JSDELIVR, cdn]),
    directive('font-src', ["'self'", 'data:', JSDELIVR, cdn]),
    directive('img-src', ["'self'", 'data:', 'blob:', ...storageOrigins]),
    directive('media-src', ["'self'", 'blob:', ...storageOrigins]),
    directive('connect-src', ["'self'", ...storageOrigins]),
    directive('frame-src', ["'self'"]),
    directive('worker-src', ["'self'", 'blob:']),
    directive('object-src', ["'none'"]),
    directive('base-uri', ["'self'"]),
    directive('form-action', ["'self'"]),
  ].join('; ')
  return { enforced: ENFORCED_CSP, reportOnly }
}

/** The origin of CDN_ASSET_PREFIX, or null when it is unset or not a URL. */
export function cdnOriginFrom(prefix: string | undefined): string | null {
  if (!prefix) return null
  try {
    return new URL(prefix).origin
  } catch {
    return null
  }
}
