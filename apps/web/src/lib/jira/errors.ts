import type { JiraErrorCode } from './types'

export class JiraError extends Error {
  constructor(
    message: string,
    public readonly code: JiraErrorCode,
    public readonly status?: number,
  ) {
    super(message)
    this.name = 'JiraError'
  }
}

/** The network reason behind a failed fetch (e.g. ENOTFOUND), never request details. */
export function describeFetchFailure(err: unknown): string {
  if (err && typeof err === 'object' && 'cause' in err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    if (cause?.code) return cause.code
    if (cause?.message) return cause.message
  }
  if (err instanceof Error && err.message) return err.message
  return 'network error'
}
