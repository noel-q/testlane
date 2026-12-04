/**
 * audit-backfill-seed.ts
 * Testlane — Seed data
 *
 * AUDIT-02 (Task 8, audit-sweep): backfills `audit_log` creation events for
 * the Demo Project's folders/cases/plans/runs — demo-project-seed.ts inserts
 * these directly (not via the service layer), so none of them produced the
 * `*.created` audit row the real TestCaseService/TestPlanService/
 * TestRunService write for every live create. Without this, Audit History
 * showed nothing for 4 folders + 14 cases + 2 plans + 4 runs on first login,
 * even though `run_case_events` (a separate table) was already seeded for
 * run-history purposes. Requirements/defects are backfilled separately in
 * requirements-defects-seed.ts.
 *
 * Reads back the already-inserted rows (runs after insertDemoProjectSeed)
 * rather than threading ids through, to stay independent of that file's
 * internals — same approach requirements-defects-seed.ts uses.
 */

import { and, eq, isNull } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  auditLog,
  folders,
  testCases,
  testPlans,
  testRuns,
  type NewAuditLog,
} from '../../schema'
import type * as schema from '../../schema'
import { ids } from './ids'

export async function insertAuditBackfillSeed(
  db: MySql2Database<typeof schema>,
): Promise<void> {
  const projectId = ids.projects.demo

  const [seedFolders, seedCases, seedPlans, seedRuns] = await Promise.all([
    db
      .select({ id: folders.id, name: folders.name, createdBy: folders.createdBy, createdAt: folders.createdAt })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt))),
    db
      .select({ id: testCases.id, caseRef: testCases.caseRef, title: testCases.title, createdBy: testCases.createdBy, createdAt: testCases.createdAt })
      .from(testCases)
      .where(eq(testCases.projectId, projectId)),
    db
      .select({ id: testPlans.id, planRef: testPlans.planRef, title: testPlans.title, createdBy: testPlans.createdBy, createdAt: testPlans.createdAt })
      .from(testPlans)
      .where(eq(testPlans.projectId, projectId)),
    db
      .select({ id: testRuns.id, runRef: testRuns.runRef, title: testRuns.title, createdBy: testRuns.createdBy, createdAt: testRuns.createdAt })
      .from(testRuns)
      .where(eq(testRuns.projectId, projectId)),
  ])

  const rows: NewAuditLog[] = [
    ...seedFolders.map(
      (f): NewAuditLog => ({
        orgId: ids.org,
        projectId,
        entityType: 'folder',
        entityId: f.id,
        action: 'folder.created',
        actorId: f.createdBy,
        newValue: { name: f.name },
        createdAt: f.createdAt,
      }),
    ),
    ...seedCases.map(
      (c): NewAuditLog => ({
        orgId: ids.org,
        projectId,
        entityType: 'test_case',
        entityId: c.id,
        action: 'case.created',
        actorId: c.createdBy,
        newValue: { caseRef: c.caseRef, title: c.title },
        createdAt: c.createdAt,
      }),
    ),
    ...seedPlans.map(
      (p): NewAuditLog => ({
        orgId: ids.org,
        projectId,
        entityType: 'test_plan',
        entityId: p.id,
        action: 'plan.created',
        actorId: p.createdBy,
        newValue: { planRef: p.planRef, title: p.title },
        createdAt: p.createdAt,
      }),
    ),
    ...seedRuns.map(
      (r): NewAuditLog => ({
        orgId: ids.org,
        projectId,
        entityType: 'test_run',
        entityId: r.id,
        action: 'run.created',
        actorId: r.createdBy,
        newValue: { runRef: r.runRef, title: r.title },
        createdAt: r.createdAt,
      }),
    ),
  ]

  if (rows.length > 0) {
    await db.insert(auditLog).values(rows)
  }
}
