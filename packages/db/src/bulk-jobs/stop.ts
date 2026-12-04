import { logger } from '../logger'

/**
 * BUG-339: set once when the server is told to stop (SIGTERM at a deploy, SIGINT locally). The drain then claims
 * nothing, the chain stops, and each slicing runner gives its job back at its next page or chunk, so the process
 * exits within seconds instead of being killed mid-slice. Its own module so the runners can read it without
 * importing BulkJobService (which imports them); BulkJobService re-exports it.
 *
 * Kept on `globalThis`, like the db client: Next bundles `instrumentation.ts` (which sets it) apart from the route
 * chunks (which read it), so a module-level variable could exist twice in one process.
 */
const flag = globalThis as unknown as { __testlaneBulkJobStopping?: boolean }

export function requestBulkJobStop(): void {
  if (flag.__testlaneBulkJobStopping) return
  flag.__testlaneBulkJobStopping = true
  logger.info('bulk-jobs: stop requested; running jobs go back to the queue at their next page or chunk')
}

export function isBulkJobStopping(): boolean {
  return flag.__testlaneBulkJobStopping === true
}

/** Specs only: clear the flag between tests. */
export function resetBulkJobStopForTests(): void {
  flag.__testlaneBulkJobStopping = false
}
