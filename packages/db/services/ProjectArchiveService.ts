/**
 * ProjectArchiveService — archive and restore a project (WI-102, task-01).
 *
 * An org admin (Administrator or Super Admin) archives a project from Admin › Projects
 * and restores it from the Archived view there. An archived project is out of reach:
 * `queryActorAccess` grants nothing unless the project is `active`, so every project
 * route refuses it for every role, reads included, and the switcher and project lists
 * (already active-only) leave it out. Archive is the step before a Super Admin's delete
 * (WI-102, task-03); the WI-91 import delete stays status-blind for `archived`.
 *
 * Each change locks the project row (`FOR UPDATE`), re-checks the status under the lock
 * and writes its audit row (`project.archived`, `project.restored`) in the same
 * transaction. The checks are written as `status = 'active'` / `status = 'archived'`,
 * never "not archived", so a `deleting` project (task-02) is neither archived nor
 * restored here: it answers 404 like a missing one.
 */

import { and, desc, eq, inArray } from 'drizzle-orm'
import { auditLog, projects, users } from '../schema'
import { db } from '../src/index'
import { getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { invalidateProjectAccess } from '../src/rbac/request-scope'
import { recordAudit } from './AuditService'
import { countRunningJobs } from './ProjectDeleteEngine'

export type ProjectArchiveErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'PROJECT_NOT_FOUND'
  | 'PROJECT_STATUS_CONFLICT'
  | 'PROJECT_HAS_RUNNING_JOBS'

export class ProjectArchiveError extends Error {
  constructor(
    message: string,
    public readonly code: ProjectArchiveErrorCode,
  ) {
    super(message)
    this.name = 'ProjectArchiveError'
  }
}

export interface ArchivedProjectSummary {
  id: string
  slug: string
  name: string
  description: string | null
  status: string
  /** From the latest `project.archived` audit row; null when there is none. */
  archivedAt: string | null
  archivedBy: { id: string; name: string } | null
}

export interface ProjectStatusSummary {
  id: string
  slug: string
  name: string
  description: string | null
  status: string
}

/** The actor's effective org (WI-109), after the org-admin gate. */
async function assertOrgAdmin(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new ProjectArchiveError('Only an administrator can archive or restore a project.', 'INSUFFICIENT_PERMISSIONS')
  }
  return { orgId: actor.orgId }
}

const notFound = () => new ProjectArchiveError('Project not found.', 'PROJECT_NOT_FOUND')

async function changeStatus(input: {
  actorId: string
  projectId: string
  from: 'active' | 'archived'
  to: 'active' | 'archived'
}): Promise<ProjectStatusSummary> {
  const { orgId } = await assertOrgAdmin(input.actorId)
  const summary = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({
        id: projects.id,
        orgId: projects.orgId,
        slug: projects.slug,
        name: projects.name,
        description: projects.description,
        status: projects.status,
      })
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .for('update')
      .limit(1)
    // Another org's project, an unknown id, or one being deleted (task-02's `deleting`).
    if (!project || project.orgId !== orgId || (project.status !== 'active' && project.status !== 'archived')) {
      throw notFound()
    }
    if (project.status !== input.from) {
      throw new ProjectArchiveError(
        input.to === 'archived' ? 'This project is already archived.' : 'This project is not archived.',
        'PROJECT_STATUS_CONFLICT',
      )
    }
    // §1: work a background job is still doing is off limits; archiving would hide it half-done.
    if (input.to === 'archived' && (await countRunningJobs(project.id, tx)) > 0) {
      throw new ProjectArchiveError(
        'A background job is queued or running on this project; archive it once the job has finished.',
        'PROJECT_HAS_RUNNING_JOBS',
      )
    }
    await tx.update(projects).set({ status: input.to }).where(eq(projects.id, project.id))
    await recordAudit(
      {
        orgId,
        projectId: project.id,
        entityType: 'project',
        entityId: project.id,
        action: input.to === 'archived' ? 'project.archived' : 'project.restored',
        actorId: input.actorId,
        oldValue: { status: input.from },
        newValue: { status: input.to },
        metadata: { name: project.name, slug: project.slug },
      },
      tx,
    )
    return { id: project.id, slug: project.slug, name: project.name, description: project.description, status: input.to }
  })
  // Access answers cached before the change (5 s TTL) must not outlive it on this instance.
  invalidateProjectAccess(summary.id)
  return summary
}

/** `POST /api/projects/{projectId}/archive`: hide the project from everyone until it is restored. */
export function archiveProject(input: { actorId: string; projectId: string }): Promise<ProjectStatusSummary> {
  return changeStatus({ ...input, from: 'active', to: 'archived' })
}

/** `POST /api/projects/{projectId}/restore`: bring an archived project back as it was. */
export function restoreProject(input: { actorId: string; projectId: string }): Promise<ProjectStatusSummary> {
  return changeStatus({ ...input, from: 'archived', to: 'active' })
}

/**
 * `GET /api/admin/projects/archived`: the effective org's archived projects, with when
 * and by whom each was last archived. A `deleting` project never appears.
 */
export async function listArchivedProjects(actorId: string): Promise<ArchivedProjectSummary[]> {
  const { orgId } = await assertOrgAdmin(actorId)
  const rows = await db
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      description: projects.description,
      status: projects.status,
    })
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.status, 'archived')))
    .orderBy(projects.name)
  if (rows.length === 0) return []
  const archivals = await db
    .select({
      projectId: auditLog.projectId,
      createdAt: auditLog.createdAt,
      actorId: auditLog.actorId,
      actorName: users.name,
    })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorId))
    .where(
      and(
        inArray(
          auditLog.projectId,
          rows.map((r) => r.id),
        ),
        eq(auditLog.action, 'project.archived'),
      ),
    )
    .orderBy(desc(auditLog.id))
  const latest = new Map<string, (typeof archivals)[number]>()
  for (const a of archivals) if (a.projectId && !latest.has(a.projectId)) latest.set(a.projectId, a)
  return rows.map((r) => {
    const a = latest.get(r.id)
    return {
      ...r,
      archivedAt: a ? a.createdAt.toISOString() : null,
      archivedBy: a?.actorId ? { id: a.actorId, name: a.actorName ?? '' } : null,
    }
  })
}
