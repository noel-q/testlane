/**
 * A job error that must not be retried (WI-102): the drain fails the job for good on the
 * first throw instead of requeueing it up to BULK_JOB_MAX_ATTEMPTS. For refusals a retry
 * can't change, such as a project delete refused under its lock.
 */
export class TerminalJobError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TerminalJobError'
  }
}
