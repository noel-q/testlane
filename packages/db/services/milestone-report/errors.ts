/**
 * PRJA-4345 (milestone report generation): the service's refusals. Kept apart from `report-print/errors.ts`, which
 * the Reports branches (WI-212 to WI-218) edit. The routes map each code to its status
 * (apps/web/src/lib/api/milestone-report-schemas.ts).
 */

export type MilestoneReportServiceErrorCode =
  /** The project isn't one the caller can see (another org's, or no access): 404, never 403. */
  | 'PROJECT_NOT_FOUND'
  /** The caller sees the project but is below Project Administrator: 403. */
  | 'FORBIDDEN'
  | 'MILESTONE_NOT_FOUND'
  /** A chosen run isn't an active or closed run of the milestone: 400. */
  | 'RUN_NOT_IN_MILESTONE'
  | 'REPORT_NOT_FOUND'
  | 'INVALID_INPUT'
  /** More results than the format's cap: 422. */
  | 'REPORT_TOO_LARGE'
  /** Three reports already queued or running for this user in this project: 409. */
  | 'REPORT_LIMIT'
  /** Cancel of a report that has finished: 409. */
  | 'REPORT_NOT_RUNNING'
  /** Download before the report succeeded: 409. */
  | 'REPORT_NOT_READY'
  /** Download after the file was deleted (7 days): 410. */
  | 'REPORT_EXPIRED'
  /** S3 isn't configured on this server: 503, the attachment service's code and words. */
  | 'ATTACHMENT_STORAGE_NOT_CONFIGURED'

export class MilestoneReportServiceError extends Error {
  constructor(
    message: string,
    public readonly code: MilestoneReportServiceErrorCode,
  ) {
    super(message)
    this.name = 'MilestoneReportServiceError'
  }
}

export const MILESTONE_REPORT_ERROR_STATUS: Record<MilestoneReportServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  FORBIDDEN: 403,
  MILESTONE_NOT_FOUND: 404,
  RUN_NOT_IN_MILESTONE: 400,
  REPORT_NOT_FOUND: 404,
  INVALID_INPUT: 400,
  REPORT_TOO_LARGE: 422,
  REPORT_LIMIT: 409,
  REPORT_NOT_RUNNING: 409,
  REPORT_NOT_READY: 409,
  REPORT_EXPIRED: 410,
  ATTACHMENT_STORAGE_NOT_CONFIGURED: 503,
}
