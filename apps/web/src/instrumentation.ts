import { assertProductionDemoPasswordSafe } from '@testlane/db/auth/demo-password-guard'

/** `next dev` can run `register()` again after a recompile: add the stop listeners once per process. */
let stopListenersAdded = false

export async function register() {
  assertProductionDemoPasswordSafe()
  // BUG-339: on SIGTERM (a deploy) or SIGINT (local), stop the bulk-job drain so Next's own shutdown, which waits
  // for pending `after()` work, ends in seconds. A listener beside Next's, never a replacement and no exit of ours.
  if (process.env.NEXT_RUNTIME === 'nodejs' && !stopListenersAdded) {
    stopListenersAdded = true
    const { requestBulkJobStop } = await import('@testlane/db/bulk-jobs/stop')
    process.once('SIGTERM', requestBulkJobStop)
    process.once('SIGINT', requestBulkJobStop)
  }
}
