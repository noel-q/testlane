/**
 * requirements-defects-seed.ts
 * Testlane — Seed data
 *
 * BE-01/Task-1 seed backfill: requirements + defects + audit_log rows for the
 * Demo Project, so Requirements/Defects/Audit History demo real data out of
 * the box instead of empty screens (previously zero rows existed in any of
 * these three tables — see internal notes Sweep-3 Task 1 row).
 *
 * Deliberately scoped to the Demo Project only (not the 5 other seeded
 * projects — Web App/Mobile App/Admin Portal/Payments API/Billing — which are genuinely empty,
 * no cases to link requirements against; see insertSeedData's own comment).
 * Runs after insertDemoProjectSeed() and looks its cases up by title rather
 * than importing an internal id map, keeping this module independent of
 * demo-project-seed.ts's internals.
 *
 * Rows are inserted directly (not via RequirementService/DefectService) to
 * match this seed package's existing convention (insert.ts, demo-project-seed.ts
 * all write tables directly) and to control createdAt/ref numbering exactly.
 * The audit_log rows below mirror recordAudit()'s exact shape (see
 * RequirementService.ts/DefectService.ts's `requirement.created`/
 * `defect.created` calls) so seeded history renders identically to
 * app-generated history.
 */

import { and, eq, inArray } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  auditLog,
  caseRequirements,
  defects,
  requirements,
  testCases,
  type NewAuditLog,
  type NewCaseRequirement,
  type NewDefect,
  type NewRequirement,
} from '../../schema'
import type * as schema from '../../schema'
import { createId } from '../utils/id'
import { ids } from './ids'

export async function insertRequirementsDefectsSeed(
  db: MySql2Database<typeof schema>,
  /**
   * BUG-214: a Demo Project reset reseeds these without their audit rows. A reset keeps the Audit Trail (BUG-169),
   * so they would read as created now by someone who did nothing. The full seed keeps writing them.
   */
  options: { withAudit?: boolean } = {},
): Promise<void> {
  const { withAudit = true } = options
  const projectId = ids.projects.demo

  const wantedTitles = [
    'Log in with valid email and password',
    'Lock account after 5 failed login attempts',
    'Reset password via emailed link',
    'Complete checkout with a saved credit card',
    'Apply a valid promo code at checkout',
  ]
  const demoCases = await db
    .select({ id: testCases.id, title: testCases.title })
    .from(testCases)
    // BUG-214: the Demo Project's own cases; a "Create Demo Project" copy holds the same titles.
    .where(and(eq(testCases.projectId, projectId), inArray(testCases.title, wantedTitles)))
  const caseIdByTitle = new Map(demoCases.map((c) => [c.title, c.id]))

  const requirementRows: Array<{
    ref: string
    title: string
    description: string
    status: NewRequirement['status']
    linkedCaseTitle?: string
  }> = [
    {
      ref: 'REQ-1',
      title: 'Users must be able to log in with a valid email and password',
      description: 'The login form must accept a registered email/password pair and establish a persistent session.',
      status: 'implemented',
      linkedCaseTitle: 'Log in with valid email and password',
    },
    {
      ref: 'REQ-2',
      title: 'Accounts must lock after repeated failed login attempts',
      description: 'After 5 consecutive failed attempts, the account must be locked for a cooldown window before another attempt is permitted.',
      status: 'implemented',
      linkedCaseTitle: 'Lock account after 5 failed login attempts',
    },
    {
      ref: 'REQ-3',
      title: 'Users must be able to reset a forgotten password via email',
      description: 'A password-reset link must be emailed on request, and the link must expire after a fixed window.',
      status: 'approved',
      linkedCaseTitle: 'Reset password via emailed link',
    },
    {
      ref: 'REQ-4',
      title: 'Checkout must support saved payment methods',
      description: 'Returning users must be able to complete checkout using a previously saved credit card without re-entering card details.',
      status: 'draft',
      linkedCaseTitle: 'Complete checkout with a saved credit card',
    },
  ]

  const defectRows: Array<{
    ref: string
    title: string
    description: string
    status: NewDefect['status']
    severity: NewDefect['severity']
  }> = [
    {
      ref: 'DEF-1',
      title: 'Promo code field accepts expired codes without an error',
      description: 'Applying an expired promo code at checkout silently succeeds instead of showing an "expired code" message.',
      status: 'open',
      severity: 'critical',
    },
    {
      ref: 'DEF-2',
      title: 'Password reset email is occasionally delayed beyond 5 minutes',
      description: 'Under load, the reset email can take significantly longer than the expected delivery window, leading users to request a second reset before the first arrives.',
      status: 'in_progress',
      severity: 'high',
    },
    {
      ref: 'DEF-3',
      title: 'Account lockout message does not state the remaining cooldown time',
      description: 'The lockout error tells the user the account is locked but not how long until they can retry, causing repeated retry attempts.',
      status: 'resolved',
      severity: 'low',
    },
  ]

  const actorId = ids.users.riley
  const now = new Date()

  const requirementIds = requirementRows.map(() => createId())
  const defectIds = defectRows.map(() => createId())

  const newRequirements: NewRequirement[] = requirementRows.map((r, i) => ({
    id: requirementIds[i],
    requirementRef: r.ref,
    projectId,
    title: r.title,
    description: r.description,
    status: r.status,
    source: 'jira',
    externalKey: `DEMO-${i + 1}`,
    externalUrl: `https://mock.atlassian.net/browse/DEMO-${i + 1}`,
    externalSummary: r.title,
    externalStatus: r.status === 'implemented' ? 'Done' : r.status === 'approved' ? 'Approved' : 'To Do',
    lastSyncedAt: now,
    createdBy: actorId,
  }))

  const newCaseRequirements: NewCaseRequirement[] = []
  requirementRows.forEach((r, i) => {
    const caseId = r.linkedCaseTitle ? caseIdByTitle.get(r.linkedCaseTitle) : undefined
    if (!caseId) return
    newCaseRequirements.push({
      id: createId(),
      testCaseId: caseId,
      requirementId: requirementIds[i],
    })
  })

  const newDefects: NewDefect[] = defectRows.map((d, i) => ({
    id: defectIds[i],
    defectRef: d.ref,
    projectId,
    title: d.title,
    description: d.description,
    status: d.status,
    severity: d.severity,
    source: 'jira',
    externalKey: `DEMO-${i + 5}`,
    externalUrl: `https://mock.atlassian.net/browse/DEMO-${i + 5}`,
    externalSummary: d.title,
    externalStatus:
      d.status === 'resolved' ? 'Done' : d.status === 'in_progress' ? 'In Progress' : 'Open',
    lastSyncedAt: now,
    createdBy: actorId,
  }))

  const requirementAuditRows: NewAuditLog[] = newRequirements.map((r) => ({
    id: createId(),
    orgId: ids.org,
    projectId,
    entityType: 'requirement',
    entityId: r.id ?? '',
    action: 'requirement.created',
    actorId,
    newValue: { requirementRef: r.requirementRef, title: r.title, status: r.status },
    createdAt: now,
  }))

  const defectAuditRows: NewAuditLog[] = newDefects.map((d) => ({
    id: createId(),
    orgId: ids.org,
    projectId,
    entityType: 'defect',
    entityId: d.id ?? '',
    action: 'defect.created',
    actorId,
    newValue: { defectRef: d.defectRef, title: d.title, status: d.status, severity: d.severity },
    createdAt: now,
  }))

  await db.insert(requirements).values(newRequirements)
  if (newCaseRequirements.length) await db.insert(caseRequirements).values(newCaseRequirements)
  await db.insert(defects).values(newDefects)
  if (withAudit) await db.insert(auditLog).values([...requirementAuditRows, ...defectAuditRows])
}
