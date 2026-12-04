/**
 * PRJA-4345: what the service and the runner share. No BulkJobService import (the runner is imported by it).
 */

import type { MilestoneReport } from '../../schema'
import { milestoneReportObjectKey } from '../../src/storage/attachment-keys'
import { recordAudit } from '../AuditService'
import type { RunReportOptions } from '../report-print/types'

/** What the job reads back from `milestone_reports.config`. */
export interface StoredMilestoneReportConfig {
  runIds: string[]
  options: RunReportOptions
  timeZone: string
}

export async function recordCancelledAudit(row: MilestoneReport, processed: number, total: number): Promise<void> {
  await recordAudit({
    orgId: row.orgId,
    projectId: row.projectId,
    entityType: 'milestone_report',
    entityId: row.id,
    action: 'milestone_report.cancelled',
    actorId: row.cancelRequestedBy ?? row.actorId,
    metadata: { milestoneRef: row.milestoneRef, format: row.format, fileName: row.fileName, processed, total },
  })
}

/** The object key a report's file is written to (exported for the runner and the specs). */
export function reportObjectKey(row: Pick<MilestoneReport, 'orgId' | 'projectId' | 'id'>): string {
  return milestoneReportObjectKey(row.orgId, row.projectId, row.id)
}

