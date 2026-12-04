/**
 * SCHEDULER_DISABLED_JOBS (WI-10, N-WI-1): a comma-separated list of job keys
 * that never run. The tick never claims them; `mail.drain` in the list also
 * stops the send-on-queue kick and the admin "Send queued email now" button,
 * so it is the one switch that stops all sending.
 *
 * Kept apart from tick.ts so EmailService can read it without importing the
 * tick (tick → jobs → EmailService would be a cycle).
 */
export function parseDisabledJobs(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean),
  )
}

export function isSchedulerJobDisabled(
  key: string,
  raw: string | undefined = process.env.SCHEDULER_DISABLED_JOBS,
): boolean {
  return parseDisabledJobs(raw).has(key)
}
