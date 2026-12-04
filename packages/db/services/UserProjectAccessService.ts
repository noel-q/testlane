/**
 * UserProjectAccessService — the single invite and the user-edit panel give and take project access on the server
 * (WI-130), in the same request as the user, as bulk invite does.
 *
 * One request, not one transaction: each grant and revoke goes through `assignProjectRole` / `unassignProjectRole` and
 * commits on its own, with their checks and their `project_member.*` audit row. A project that fails is one entry in
 * the answer; the rest still go through. Grants first, then revokes, so a user moved between projects keeps access to
 * at least one at every moment. The grant role is the user's org role as saved.
 */

import { and, eq } from 'drizzle-orm'
import { projects, users } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { InsufficientPermissionsError } from '../src/rbac/assert-min-role'
import { RoleAboveActorError } from '../src/rbac/assert-role-ceiling'
import { assignProjectRole, ProjectServiceError, unassignProjectRole } from './ProjectService'
import { assertGlobalAdmin, UserServiceError } from './UserService'

export interface UserProjectAccessError {
  projectId: string
  /** The project's key, or null when the ID matches no active project of the organisation. */
  key: string | null
  code: string
  message: string
}

export interface ApplyUserProjectAccessInput {
  actorId: string
  userId: string
  /** Projects to give the user; `allProjects` gives every active project of the organisation instead. */
  grantProjectIds?: string[]
  allProjects?: boolean
  revokeProjectIds?: string[]
  /** The request came with an API token: the token role ceiling applies to the granted role. */
  viaApiToken?: boolean
}

const INTERNAL_MESSAGE = 'Project access could not be changed for this project.'

function projectError(projectId: string, key: string | null, err: unknown): UserProjectAccessError {
  if (err instanceof UserServiceError || err instanceof ProjectServiceError || err instanceof RoleAboveActorError) {
    return { projectId, key, code: err.code, message: err.message }
  }
  if (err instanceof InsufficientPermissionsError) {
    return { projectId, key, code: 'INSUFFICIENT_PERMISSIONS', message: err.message }
  }
  logger.error('[UserProjectAccessService] project access change failed', {
    projectId,
    error: err instanceof Error ? err.message : String(err),
  })
  return { projectId, key, code: 'INTERNAL', message: INTERNAL_MESSAGE }
}

/**
 * Give and take a user's project access in the actor's effective organisation. Throws only for the whole call (the
 * actor isn't an org admin, or the user isn't in the organisation); every per-project failure is an entry.
 */
export async function applyUserProjectAccess(input: ApplyUserProjectAccessInput): Promise<UserProjectAccessError[]> {
  const { actorId, userId, viaApiToken } = input
  // Before anything about the user is read: a projects-only PATCH never reaches updateUser's own check.
  const { orgId } = await assertGlobalAdmin(actorId)

  const [user] = await db
    .select({ roleDefinitionId: users.roleDefinitionId })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.orgId, orgId)))
    .limit(1)
  if (!user) throw new UserServiceError('User not found.', 'USER_NOT_FOUND')

  const active = await db
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.status, 'active')))
  const keyById = new Map(active.map((p) => [p.id, p.slug.toUpperCase()]))

  const grants = input.allProjects ? active.map((p) => p.id) : [...new Set(input.grantProjectIds ?? [])]
  const revokes = [...new Set(input.revokeProjectIds ?? [])]
  const errors: UserProjectAccessError[] = []

  const run = async (projectId: string, change: (projectId: string) => Promise<void>) => {
    const key = keyById.get(projectId) ?? null
    if (key === null) {
      errors.push({
        projectId,
        key,
        code: 'PROJECT_NOT_FOUND',
        message: 'No active project with this ID in this organisation.',
      })
      return
    }
    try {
      await change(projectId)
    } catch (err) {
      errors.push(projectError(projectId, key, err))
    }
  }

  for (const projectId of grants) {
    await run(projectId, (id) =>
      assignProjectRole({ actorId, projectId: id, userId, roleDefinitionId: user.roleDefinitionId, viaApiToken }),
    )
  }
  for (const projectId of revokes) {
    await run(projectId, (id) => unassignProjectRole({ actorId, projectId: id, userId }))
  }
  return errors
}
