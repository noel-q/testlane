/**
 * The S3 object key of an attachment (WI-92, R3). Minted once, with the
 * attachment id, when the attachment is created, and stored in `s3_key`.
 * Opaque afterwards: never rebuilt from a row (a case can move to another
 * project and its row is re-homed; the key keeps naming the old project).
 */
export function attachmentObjectKey(orgId: string, projectId: string, attachmentId: string): string {
  if (!orgId || !projectId || !attachmentId) {
    throw new Error('attachmentObjectKey needs an org id, a project id and an attachment id')
  }
  return `org/${orgId}/project/${projectId}/attachment/${attachmentId}`
}

/**
 * PRJA-4345: the S3 object key of a generated milestone report, in the attachment bucket. One key per report: a
 * retried render overwrites it. Stored in `milestone_reports.object_key` and never taken from a client.
 */
export function milestoneReportObjectKey(orgId: string, projectId: string, reportId: string): string {
  if (!orgId || !projectId || !reportId) {
    throw new Error('milestoneReportObjectKey needs an org id, a project id and a report id')
  }
  return `org/${orgId}/project/${projectId}/milestone-report/${reportId}`
}
