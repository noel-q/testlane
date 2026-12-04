/**
 * Send-on-queue kick for the email outbox (N-WI-1).
 *
 * One drain at a time per process: a kick while a drain runs only sets a
 * "run again" flag, and when the drain ends with the flag set it runs once
 * more. Kicks never chain one promise each, so a flood of kicks (the
 * unauthenticated forgot-password route kicks too) can't grow memory.
 *
 * Pure: the drain, the switch and the error log are parameters, so the spec
 * needs no database or SMTP.
 */
export interface DrainKickOptions {
  /** One drain run. Errors are passed to onError and swallowed. */
  drain: () => Promise<void>
  /** When true, a kick does nothing (SCHEDULER_DISABLED_JOBS has mail.drain). */
  isDisabled?: () => boolean
  onError?: (err: unknown) => void
}

export function createDrainKick(options: DrainKickOptions): () => Promise<void> {
  let running: Promise<void> | null = null
  let runAgain = false

  async function loop(): Promise<void> {
    try {
      do {
        runAgain = false
        try {
          await options.drain()
        } catch (err) {
          options.onError?.(err)
        }
      } while (runAgain && !options.isDisabled?.())
    } finally {
      running = null
    }
  }

  /**
   * Resolves when the drain loop this kick started ends. A kick that joins a
   * running drain only sets the flag and resolves at once, so a route's
   * after() callback never holds on to a loop that other requests keep alive.
   */
  return function kick(): Promise<void> {
    if (options.isDisabled?.()) return Promise.resolve()
    if (running) {
      runAgain = true
      return Promise.resolve()
    }
    running = loop()
    return running
  }
}
