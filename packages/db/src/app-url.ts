/**
 * The address emailed links point at: invites, password resets, SSO invites and
 * report shares (N-BUG-4).
 *
 * Reads NEXTAUTH_URL at runtime, and nothing else. Next.js replaces every
 * `process.env.NEXT_PUBLIC_*` with its build-time value, in server bundles too,
 * so a NEXT_PUBLIC_APP_URL read here would carry the Docker builder's
 * placeholder (`http://localhost:3000`) onto the deployed instance.
 */

import { logger } from './logger'

const FALLBACK_APP_URL = 'http://localhost:3000'

let warnedUnset = false

export function appBaseUrl(): string {
  const raw = process.env.NEXTAUTH_URL?.trim()
  if (!raw) {
    if (process.env.NODE_ENV === 'production' && !warnedUnset) {
      warnedUnset = true
      logger.warn(`NEXTAUTH_URL is unset; emailed links fall back to ${FALLBACK_APP_URL}`)
    }
    return FALLBACK_APP_URL
  }
  return raw.replace(/\/+$/, '')
}
