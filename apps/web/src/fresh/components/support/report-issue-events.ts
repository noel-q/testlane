/**
 * N-WI-22: opens "Report an issue" from anywhere (Help, the user menu, an error toast) through a window event, so
 * FreshProvider's toasts can open it without importing the dialog. `ReportIssueHost` listens; it is mounted in every
 * layout with a FreshProvider: `(app)`, /admin, /account and /support (N-BUG-76).
 */
export const REPORT_ISSUE_EVENT = 'testlane:report-issue'

export type ReportIssueRequest = {
  /** Prefills Summary (an error toast's message). */
  summary?: string
  /** A follow-up to a closed ticket (its id or ref). */
  followUpOf?: string
}

/**
 * How long a request made before any host was listening stays waiting (N-BUG-76). The queue exists only for a
 * screen effect that fires before the host's effect on a fresh page load; an older request is dropped, so a
 * request nobody took is never opened later on another page.
 */
export const PENDING_REPORT_MAX_AGE_MS = 5_000

let pending: { request: ReportIssueRequest; at: number } | null = null

export function openReportIssue(request: ReportIssueRequest = {}): void {
  if (typeof window === 'undefined') return
  // Kept briefly until the host takes it: on a fresh page load a screen's effect can run before the host listens.
  pending = { request, at: Date.now() }
  window.dispatchEvent(new CustomEvent<ReportIssueRequest>(REPORT_ISSUE_EVENT, { detail: request }))
}

/** The request made before the host was listening, once, if it is at most `PENDING_REPORT_MAX_AGE_MS` old. */
export function takePendingReportIssue(now: number = Date.now()): ReportIssueRequest | null {
  const entry = pending
  pending = null
  if (!entry || now - entry.at > PENDING_REPORT_MAX_AGE_MS) return null
  return entry.request
}

/** The Help address of a ticket in My tickets. */
export function ticketHref(projectKey: string, ref: string): string {
  return `/${projectKey}/help?tab=tickets&ticket=${encodeURIComponent(ref)}`
}
