import { TestlaneApiError } from '@/lib/testlane/project-client'

/**
 * The message an API refusal shows. Testlane's API sends no request ID today; if the error's `details` carry a
 * `requestId`, it is shown with the message.
 */
export function errorText(err: unknown): string {
  if (err instanceof TestlaneApiError) {
    const details = err.details as { requestId?: unknown } | undefined
    const requestId = details && typeof details.requestId === 'string' ? details.requestId : null
    return requestId ? `${err.message} (request ID ${requestId})` : err.message
  }
  if (err instanceof Error) return err.message
  return 'Something went wrong.'
}

export function errorCode(err: unknown): string | null {
  return err instanceof TestlaneApiError ? err.code : null
}
