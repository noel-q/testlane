/**
 * Fast-forward / size-cap check for BUG-122b retention.
 *
 * 1. Expiry: seed a report older than 14 days. Cleanup with a large size cap
 *    must delete it and leave newer reports alone.
 * 2. Size cap: seed two in-window reports that overflow current stored bytes.
 *    They are dated older than live imports so they are the cap victims;
 *    oldest-first deletes the older overflow row and keeps the newer one.
 *
 * Usage (from repo root):
 *   pnpm --filter @testlane/db exec tsx src/scripts/verify-import-report-retention.ts
 */
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { eq, sql } from 'drizzle-orm'
import { importReportErrors, importReports, projects } from '../../schema'
import { db, closeDb } from '../index'
import {
  cleanupImportReports,
  IMPORT_REPORT_RETENTION_DAYS,
  IMPORT_REPORT_SIZE_CAP_BYTES,
} from '../../services/ImportReportService'
import { createId } from '../utils/id'

function loadDatabaseUrl(): void {
  const monorepoRoot = path.resolve(process.cwd(), '../..')
  loadEnv({ path: path.join(monorepoRoot, '.env') })
  loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })
}

async function seedReport(input: {
  createdAt: Date
  reportBytes: number
  projectId: string
}): Promise<string> {
  const id = createId()
  await db.insert(importReports).values({
    id,
    importSessionId: createId(),
    projectId: input.projectId,
    actorId: null,
    outcome: 'failed',
    createdCount: 0,
    errorRowCount: 1,
    rawErrorCount: 1,
    folderCount: 0,
    reportBytes: input.reportBytes,
    createdAt: input.createdAt,
  })
  await db
    .update(importReports)
    .set({ createdAt: input.createdAt })
    .where(eq(importReports.id, id))
  await db.insert(importReportErrors).values({
    id: createId(),
    reportId: id,
    rowNumber: 1,
    message: 'verify-import-report-retention',
  })
  return id
}

async function exists(id: string): Promise<boolean> {
  const rows = await db.select({ id: importReports.id }).from(importReports).where(eq(importReports.id, id))
  return rows.length > 0
}

async function remove(id: string): Promise<void> {
  await db.delete(importReportErrors).where(eq(importReportErrors.reportId, id))
  await db.delete(importReports).where(eq(importReports.id, id))
}

async function main(): Promise<void> {
  loadDatabaseUrl()
  const [project] = await db.select({ id: projects.id }).from(projects).limit(1)
  if (!project) {
    throw new Error('No project in DB — seed first.')
  }

  const now = new Date('2026-09-24T12:00:00.000Z')
  const aged = new Date(now)
  aged.setDate(aged.getDate() - (IMPORT_REPORT_RETENTION_DAYS + 1))
  const overflowOld = new Date(now)
  overflowOld.setDate(overflowOld.getDate() - 2)
  const overflowNew = new Date(now)
  overflowNew.setDate(overflowNew.getDate() - 1)

  const agedId = await seedReport({ createdAt: aged, reportBytes: 50, projectId: project.id })

  try {
    const expiry = await cleanupImportReports({
      now,
      sizeCapBytes: IMPORT_REPORT_SIZE_CAP_BYTES,
    })
    if (expiry.expiredDeleted < 1) {
      throw new Error(`expected aged report deleted, got expiredDeleted=${expiry.expiredDeleted}`)
    }
    if (await exists(agedId)) {
      throw new Error('aged report still present after expiry cleanup')
    }

    const [sumRow] = await db
      .select({ total: sql<number>`COALESCE(SUM(${importReports.reportBytes}), 0)` })
      .from(importReports)
    const currentBytes = Number(sumRow?.total ?? 0)
    const capVictimId = await seedReport({
      createdAt: overflowOld,
      reportBytes: 80,
      projectId: project.id,
    })
    const capKeptId = await seedReport({
      createdAt: overflowNew,
      reportBytes: 80,
      projectId: project.id,
    })
    try {
      const cap = await cleanupImportReports({
        now,
        sizeCapBytes: currentBytes + 100,
      })
      if (cap.capDeleted < 1) {
        throw new Error(`expected size-cap deletion, got capDeleted=${cap.capDeleted}`)
      }
      if (await exists(capVictimId)) {
        throw new Error('older overflow report was not the size-cap victim')
      }
      if (!(await exists(capKeptId))) {
        throw new Error('newer overflow report should survive the size cap')
      }
      console.log('import-report retention verify: ok', { expiry, cap, currentBytes })
    } finally {
      await remove(capVictimId)
      await remove(capKeptId)
    }
  } finally {
    await remove(agedId)
  }
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDb()
  })
