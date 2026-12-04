/**
 * WI-209: what keeps `pnpm api:v1-check` (apps/web/scripts/api-v1-check.ts) from ever writing to Dev. Every call the
 * checker makes, the pre-signed storage `PUT` included, goes through the one request function made here, and it refuses
 * any method but `GET` to a host that isn't this machine before a socket opens, whatever the flags. Dev is the live
 * Testlane with real data and v1 has no dry run (Riley, 2026-11-17).
 */

/** Exactly the hostnames `new URL(…).hostname` gives for this machine. `0.0.0.0`, a LAN address and `127.0.0.2` are not local. */
export const LOCAL_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]']

/** True only for a URL whose hostname is `localhost`, `127.0.0.1` or `[::1]`; false for anything else, a bad URL included. */
export function isLocalHost(url: string | URL): boolean {
  try {
    return LOCAL_HOSTNAMES.includes(new URL(url).hostname)
  } catch {
    return false
  }
}

/** A call refused before it was sent: a write to a host that isn't this machine. */
export class WriteRefusedError extends Error {
  constructor(method: string, url: string) {
    let host = url
    try {
      host = new URL(url).host
    } catch {
      // keep the raw value
    }
    super(`Refused ${method} to ${host}: only GET calls go to a host other than localhost, 127.0.0.1 or [::1].`)
    this.name = 'WriteRefusedError'
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export type GuardedRequest = (method: string, url: string, init?: Omit<RequestInit, 'method' | 'redirect'>) => Promise<Response>

/**
 * The request function every checker call uses. A non-`GET` to a non-local host throws `WriteRefusedError` without
 * calling `fetchImpl`. Redirects are never followed, so a local answer can't send a write on to another host.
 */
export function createGuardedRequest(fetchImpl: FetchLike = (url, init) => fetch(url, init)): GuardedRequest {
  return async (method, url, init = {}) => {
    const verb = method.toUpperCase()
    if (verb !== 'GET' && !isLocalHost(url)) throw new WriteRefusedError(verb, url)
    return fetchImpl(url, { ...init, method: verb, redirect: 'manual' })
  }
}
