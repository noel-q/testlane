import { and, eq, inArray, or } from 'drizzle-orm'
import { projects, roleDefinitions, users } from '../../schema'
import { db } from '../index'
import { SUPER_ADMIN_LEVEL } from './assert-min-role'

/**
 * The given ids that are users of the project's organisation, or Super Admins (who work in any
 * organisation): WI-109's run-assignee rule, shared by every write that stores a user id on a
 * project's row.
 *
 * - `activeOnly: true`: run assignees (WI-109), a schedule's default assignee (BUG-552) and a plan's
 *   owner and assignees (BUG-557). A schedule's assignee becomes its runs' assignee, so both use the
 *   run rule.
 * - `activeOnly: false`: a case's Owner where BUG-300 lets a non-member through (imports, duplicate,
 *   copy; BUG-556), since imports bring deactivated former staff.
 *
 * Callers refuse the ids this doesn't return. Ids are deduplicated by the query itself.
 */
export async function projectOrgUsers(
  projectId: string,
  userIds: string[],
  opts: { activeOnly: boolean },
): Promise<Array<{ id: string; name: string }>> {
  if (userIds.length === 0) return []
  return db
    .select({ id: users.id, name: users.name })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .innerJoin(projects, eq(projects.id, projectId))
    .where(
      and(
        inArray(users.id, userIds),
        opts.activeOnly ? eq(users.isActive, true) : undefined,
        or(eq(users.orgId, projects.orgId), eq(roleDefinitions.level, SUPER_ADMIN_LEVEL)),
      ),
    )
}
