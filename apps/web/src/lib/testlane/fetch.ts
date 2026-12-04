/** Shared timed fetch for every Testlane API client. */

import { recordFailedCall } from '@/fresh/lib/support-context-recorder'

export const TESTLANE_MUTATION_TIMEOUT_MS = 15_000
export const TESTLANE_GET_TIMEOUT_MS = 30_000

/**
 * BUG-322: dispatched on `window` when any Testlane API call answers 403. FreshProvider listens and re-reads the
 * project list (throttled), so a session leaves a project that was archived or taken away elsewhere.
 */
export const TESTLANE_ACCESS_REFUSED_EVENT = 'testlane:access-refused'

export class TestlaneTimeoutError extends Error {
  constructor(message = "Testlane didn't respond in time") {
    super(message)
    this.name = 'TestlaneTimeoutError'
  }
}

function isAbortOrTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return err.name === 'TimeoutError' || err.name === 'AbortError'
}

export async function testlaneFetch(
  input: RequestInfo | URL,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs, ...rest } = init
  const method = (rest.method ?? 'GET').toUpperCase()
  const ms =
    timeoutMs ??
    (method === 'GET' || method === 'HEAD' ? TESTLANE_GET_TIMEOUT_MS : TESTLANE_MUTATION_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(input, { ...rest, signal: AbortSignal.timeout(ms) })
  } catch (err) {
    if (isAbortOrTimeout(err)) {
      recordFailedCall({ method, input, status: 'timeout' })
      throw new TestlaneTimeoutError()
    }
    recordFailedCall({ method, input, status: 'network' })
    throw err
  }
  // The body is the caller's to read; only the status and the request-ID header are looked at here (N-WI-22).
  if (res.status >= 400) {
    recordFailedCall({ method, input, status: res.status, requestId: res.headers.get('X-Request-Id') })
  }
  if (res.status === 403 && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(TESTLANE_ACCESS_REFUSED_EVENT))
  }
  return res
}
