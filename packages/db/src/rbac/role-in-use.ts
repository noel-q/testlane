/**
 * BUG-223: why a role can't be deleted while someone still has it. Pure: no database.
 * Run the spec: node --import tsx --test src/rbac/role-in-use.spec.ts (from packages/db)
 */

/** Who still holds a role: users of any status (some may be deactivated) and project memberships. */
export interface RoleHolders {
  users: number
  deactivatedUsers: number
  memberships: number
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** "1 user", "1 deactivated user", "2 deactivated users", "3 users (1 deactivated)". */
function usersPart(users: number, deactivated: number): string {
  if (users <= 0) return ''
  if (deactivated <= 0) return count(users, 'user', 'users')
  if (deactivated >= users) return `${users} deactivated ${users === 1 ? 'user' : 'users'}`
  return `${users} users (${deactivated} deactivated)`
}

/**
 * "Can't delete QA Lead: 1 user and 1 project membership still have this role. Give them another role first."
 * A zero part is left out; nouns and verb follow the counts. Deactivated users are named as such, so the
 * message doesn't contradict the role list's count of active users. With no holders left (a race), a
 * general "still in use" message.
 */
export function roleInUseMessage(roleName: string, holders: RoleHolders): string {
  const parts = [
    usersPart(holders.users, holders.deactivatedUsers),
    holders.memberships > 0 ? count(holders.memberships, 'project membership', 'project memberships') : '',
  ].filter(Boolean)
  if (parts.length === 0) {
    return `Can't delete ${roleName}: it is still in use. Give its holders another role first.`
  }
  const single = parts.length === 1 && (holders.users === 1 || (holders.users === 0 && holders.memberships === 1))
  return `Can't delete ${roleName}: ${parts.join(' and ')} still ${single ? 'has' : 'have'} this role. Give them another role first.`
}

/** MySQL refusing a delete because a row still references it (errno 1451, `ON DELETE RESTRICT`). */
export function isForeignKeyRestrictError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'errno' in err && (err as { errno: unknown }).errno === 1451
}
