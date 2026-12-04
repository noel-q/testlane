/**
 * The export service's errors, in their own module so the report loader
 * (run-report-data.ts) and ReportService.ts share them without importing each
 * other. ReportService.ts re-exports both.
 */

export type ReportServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'ARTIFACT_NOT_FOUND'
  | 'PLAN_NOT_FOUND'
  | 'INVALID_INPUT'
  /** WI-160: the report would list more case details than REPORT_CASE_CAP. */
  | 'REPORT_TOO_LARGE'

export class ReportServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ReportServiceErrorCode,
  ) {
    super(message)
    this.name = 'ReportServiceError'
  }
}
