/**
 * ReportShareService — unguessable-token share links for frozen report
 * snapshots (Task 12 / audit-sweep). Prototype fidelity: no live project
 * data on the public read path; the snapshot is captured at create time.
 */

import { randomBytes } from 'node:crypto'
import { and, desc, eq, isNull } from 'drizzle-orm'
import {
  projects,
  reportShares,
  users,
  type NewReportShare,
  type ReportShareSnapshot,
} from '../schema'
import { db } from '../src/index'
import { appBaseUrl } from '../src/app-url'
import { assertPermission, getActorOrgAccess } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { computeReportShareSnapshot } from './ReportService'
import { enqueueEmail } from './EmailService'
import { renderEmailTemplate } from './email-templates'

/** Default link lifetime — matches the ExportDrawer stub copy ("expires 30 days"). */
export const REPORT_SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface ReportShareSummary {
  id: string
  projectId: string
  token: string
  title: string
  scopeType: string
  scopeId: string | null
  rangeRuns: number
  compare: boolean
  createdBy: string | null
  createdAt: Date
  expiresAt: Date
  revokedAt: Date | null
  urlPath: string
}

export interface PublicReportShare {
  title: string
  createdAt: Date
  expiresAt: Date
  snapshot: ReportShareSnapshot
}

export type ReportShareServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'SHARE_NOT_FOUND'
  | 'SHARE_EXPIRED'
  | 'SHARE_REVOKED'
  | 'INVALID_INPUT'

export class ReportShareServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ReportShareServiceErrorCode,
  ) {
    super(message)
    this.name = 'ReportShareServiceError'
  }
}

function createShareToken(): string {
  return randomBytes(24).toString('base64url')
}

function toSummary(row: typeof reportShares.$inferSelect): ReportShareSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    token: row.token,
    title: row.title,
    scopeType: row.scopeType,
    scopeId: row.scopeId,
    rangeRuns: row.rangeRuns,
    compare: row.compare,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    urlPath: `/share/reports/${row.token}`,
  }
}

async function assertProject(projectId: string): Promise<{ orgId: string }> {
  const [p] = await db
    .select({ id: projects.id, orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!p) throw new ReportShareServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  return { orgId: p.orgId }
}

export async function createReportShare(input: {
  actorId: string
  projectId: string
  title: string
  scopeType: string
  scopeId?: string | null
  rangeRuns: number
  compare: boolean
  /** Ignored: the stored snapshot is server-computed. Kept only so older open tabs that still send one work (WI-44). */
  snapshot?: ReportShareSnapshot
}): Promise<ReportShareSummary> {
  const { actorId, projectId, scopeType, scopeId, rangeRuns, compare } = input
  const { orgId } = await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'create')

  const title = input.title.trim()
  if (!title) throw new ReportShareServiceError('Title is required.', 'INVALID_INPUT')

  const snapshot = await computeReportShareSnapshot({
    actorId,
    projectId,
    title,
    scopeType,
    scopeId,
    rangeRuns,
    compare,
  })
  void input.snapshot

  const id = createId()
  const token = createShareToken()
  const now = new Date()
  const row: NewReportShare = {
    id,
    orgId,
    projectId,
    token,
    title: title.slice(0, 255),
    scopeType: scopeType.slice(0, 20),
    scopeId: scopeId ?? null,
    rangeRuns,
    compare,
    snapshot,
    createdBy: actorId,
    createdAt: now,
    expiresAt: new Date(now.getTime() + REPORT_SHARE_TTL_MS),
    revokedAt: null,
  }
  await db.insert(reportShares).values(row)

  const [created] = await db.select().from(reportShares).where(eq(reportShares.id, id)).limit(1)
  return toSummary(created!)
}

/**
 * Create a frozen share link and email it to a recipient (SN-18a).
 * Reuses createReportShare — no second expiry concept beyond REPORT_SHARE_TTL_MS.
 */
export async function emailReportShare(input: {
  actorId: string
  projectId: string
  toEmail: string
  title: string
  scopeType: string
  scopeId?: string | null
  rangeRuns: number
  compare: boolean
}): Promise<ReportShareSummary> {
  const [user] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.actorId))
    .limit(1)
  // WI-109: the effective org (a Super Admin's switched org).
  const access = await getActorOrgAccess(input.actorId)
  const actor = user && access ? { name: user.name, orgId: access.orgId } : null
  if (!actor) {
    throw new ReportShareServiceError('Actor not found.', 'INVALID_INPUT')
  }

  const share = await createReportShare({
    actorId: input.actorId,
    projectId: input.projectId,
    title: input.title,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    rangeRuns: input.rangeRuns,
    compare: input.compare,
  })

  const link = `${appBaseUrl()}${share.urlPath}`
  const rendered = await renderEmailTemplate('report.share', {
    senderName: actor.name,
    reportTitle: share.title,
    link,
    expiresAt: share.expiresAt,
  }, actor.orgId)

  await enqueueEmail({
    to: input.toEmail,
    subject: rendered.subject,
    bodyText: rendered.bodyText,
    bodyHtml: rendered.bodyHtml,
    templateKey: 'report.share',
    orgId: actor.orgId,
    relatedEntityType: 'report_share',
    relatedEntityId: share.id,
    actorId: input.actorId,
  })

  return share
}

export async function listReportShares(input: {
  actorId: string
  projectId: string
}): Promise<ReportShareSummary[]> {
  const { actorId, projectId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')

  const rows = await db
    .select()
    .from(reportShares)
    .where(and(eq(reportShares.projectId, projectId), isNull(reportShares.revokedAt)))
    .orderBy(desc(reportShares.createdAt))

  return rows.map(toSummary)
}

export async function revokeReportShare(input: {
  actorId: string
  projectId: string
  shareId: string
}): Promise<void> {
  const { actorId, projectId, shareId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'create')

  const [existing] = await db
    .select({ id: reportShares.id })
    .from(reportShares)
    .where(
      and(
        eq(reportShares.id, shareId),
        eq(reportShares.projectId, projectId),
        isNull(reportShares.revokedAt),
      ),
    )
    .limit(1)
  if (!existing) throw new ReportShareServiceError('Share link not found.', 'SHARE_NOT_FOUND')

  await db
    .update(reportShares)
    .set({ revokedAt: new Date() })
    .where(eq(reportShares.id, shareId))
}

/** Public read — no session. Token alone is the capability. */
export async function getPublicReportShare(token: string): Promise<PublicReportShare> {
  const trimmed = token.trim()
  if (!trimmed) throw new ReportShareServiceError('Share link not found.', 'SHARE_NOT_FOUND')

  const [row] = await db
    .select()
    .from(reportShares)
    .where(eq(reportShares.token, trimmed))
    .limit(1)

  if (!row) throw new ReportShareServiceError('Share link not found.', 'SHARE_NOT_FOUND')
  // WI-102: an archived or deleting project's shares answer as if they didn't exist.
  const [project] = await db
    .select({ status: projects.status })
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .limit(1)
  if (project?.status !== 'active') throw new ReportShareServiceError('Share link not found.', 'SHARE_NOT_FOUND')
  if (row.revokedAt) {
    throw new ReportShareServiceError('This share link has been revoked.', 'SHARE_REVOKED')
  }
  if (row.expiresAt.getTime() < Date.now()) {
    throw new ReportShareServiceError('This share link has expired.', 'SHARE_EXPIRED')
  }

  return {
    title: row.title,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    snapshot: row.snapshot,
  }
}
