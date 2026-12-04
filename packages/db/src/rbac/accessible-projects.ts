/**
 * VF-39b — the only function that answers "which projects can this user see?"
 *
 * Extracted from ProjectService.listProjects's inline filter:
 *   Super Admin / Administrator (role_definitions.level <= 1) → every active
 *   project in the org
 *   everyone else → projects they hold a project_roles row for
 *
 * Every cross-project query must filter through this. Do not re-implement
 * the join in a feature (SN-19 and anything after it).
 */

import { and, eq } from 'drizzle-orm'
import { projectRoles, projects } from '../../schema'
import { db } from '../index'
import { getActorOrgAccess, isOrgAdminLevel } from './assert-min-role'
import { readRbacTokenProjects } from './request-scope'

export class AccessibleProjectsError extends Error {
  constructor(message = 'Insufficient permissions for this action.') {
    super(message)
    this.name = 'AccessibleProjectsError'
  }
}

/** WI-188: a project-limited API key's request sees only the listed projects it would otherwise reach. */
export async function listAccessibleProjectIds(actorId: string): Promise<string[]> {
  const ids = await queryAccessibleProjectIds(actorId)
  const limit = readRbacTokenProjects(actorId)
  return limit ? ids.filter((id) => limit.has(id)) : ids
}

async function queryAccessibleProjectIds(actorId: string): Promise<string[]> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive) {
    throw new AccessibleProjectsError()
  }

  if (isOrgAdminLevel(actor.level)) {
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.orgId, actor.orgId), eq(projects.status, 'active')))
    return rows.map((row) => row.id)
  }

  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .innerJoin(projectRoles, eq(projectRoles.projectId, projects.id))
    .where(
      and(
        eq(projects.orgId, actor.orgId),
        eq(projects.status, 'active'),
        eq(projectRoles.userId, actorId),
      ),
    )
  return rows.map((row) => row.id)
}
