'use client'

import { useSession } from 'next-auth/react'
import { useMe } from '@/fresh/hooks/useMe'
import {
  PERMISSION_DENIED_MESSAGE,
  resolveSessionAdminRbac,
  sessionRoleLevel,
  sessionRolePermissions,
  type RoleListStatus,
  type SessionRoleRef,
} from '@/fresh/data/rbac'

/**
 * Admin Users/Roles gate from the signed-in user's real org role (BUG-171). The "Preview UI as"
 * demo actor plays no part. `roles` and `rolesStatus` come from the page's own
 * `fetchRealRoles()`, so roles are fetched once per page. While the session or the roles are
 * loading, manage is not allowed and the denied message is empty, so no tooltip shows.
 */
export function useActorRbac(roles: readonly SessionRoleRef[], rolesStatus: RoleListStatus) {
  const { data: session, status: sessionStatus } = useSession()
  const { me, loading: meLoading } = useMe()
  // BUG-209: the role id from /api/me (read on every page load), so a role change shows without a new
  // sign-in; the sign-in token's id only when /api/me failed.
  const ownRoleId = me?.roleDefinitionId ?? session?.user?.roleDefinitionId
  // WI-109: a Super Admin working in another org isn't in that org's role list (their role is their
  // home org's); they act there as its built-in Super Admin (level 0), as the server does.
  const roleId =
    me?.isSuperAdmin && ownRoleId && !roles.some((r) => r.id === ownRoleId)
      ? (roles.find((r) => r.level === 0)?.id ?? ownRoleId)
      : ownRoleId
  const rbac = resolveSessionAdminRbac(
    roleId,
    roles,
    sessionStatus === 'loading' || meLoading ? 'pending' : rolesStatus,
  )

  return {
    canManageUsers: rbac.canManageUsers,
    canManageRoles: rbac.canManageRoles,
    canViewUserManagement: rbac.canViewUserManagement,
    permissionDeniedMessage: rbac.loading ? '' : PERMISSION_DENIED_MESSAGE,
    /** The signed-in user's org role level (lower is more powerful); null while unknown. */
    actorLevel: sessionRoleLevel(roleId, roles),
    /** The signed-in user's org role permissions; null while unknown or when `roles` carry none. */
    actorPermissions: sessionRolePermissions(roleId, roles),
    /**
     * The signed-in user's own org role id, unmapped (WI-88: the role editor's own-role lock); null
     * while unknown. Never the WI-109 mapped id: a Super Admin in another org would lock that org's
     * Super Admin role for themselves.
     */
    actorRoleDefinitionId: ownRoleId ?? null,
  }
}
