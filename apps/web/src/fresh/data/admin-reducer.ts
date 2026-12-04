import type {
  AdminCustomField,
  AdminRole,
  AdminSettings,
  AdminUser,
  AuditLogEntry,
  DemoState,
} from './demo-model'
import { newId } from './demo-model'
import {
  formatAdminUserName,
  SEED_ADMIN_USER_ID,
  syncRoleUserCounts,
} from './admin-initial-settings'
import { appendAuditEntry, auditByUser } from './admin-utils'
import type { AdminUserRole, RolePermissions } from './rbac'
import { ADMIN_USER_ROLES, BUILTIN_ROLE_LEVELS, BUILTIN_ROLE_META, BUILTIN_ROLE_PERMISSIONS, emptyPermissions, isFinalEffectiveAdmin } from './rbac'

export type InviteUserPayload = {
  firstName: string
  lastName: string
  email: string
  role: string
  projectAccess: string[]
  silentInvite: boolean
  /**
   * WI-109: a Super Admin inviting another org's first Administrator: that org and its
   * Administrator role id. The user isn't in this org, so no project access and no local row.
   */
  otherOrg?: { orgId: string; roleDefinitionId: string }
}

export type UpdateUserPayload = {
  id: string
  firstName: string
  lastName: string
  email: string
  role: string
  projectAccess: string[]
}

export type AdminAction =
  | { type: 'admin/saveProfile'; payload: Partial<AdminSettings['profile']> }
  | { type: 'admin/saveAccount'; payload: Partial<AdminSettings['account']> }
  | { type: 'admin/toggle2FA'; payload: { method: string } }
  | { type: 'admin/saveOrganization'; payload: Partial<AdminSettings['organization']> }
  | { type: 'admin/inviteUser'; payload: InviteUserPayload }
  | { type: 'admin/updateUser'; payload: UpdateUserPayload }
  | { type: 'admin/disableUser'; payload: { id: string } }
  | { type: 'admin/removeUser'; payload: { id: string } }
  | { type: 'admin/reactivateUser'; payload: { id: string } }
  | { type: 'admin/updateUserRole'; payload: { id: string; role: AdminUser['role'] } }
  | {
      type: 'admin/createRole'
      payload: { name: string; description: string; isProjectLevel: boolean; permissions: RolePermissions }
      /** Present on real-backend creates: adopt the server-authoritative id. */
      server?: { id: string }
    }
  | { type: 'admin/updateRole'; payload: { id: string; name: string; description: string; isProjectLevel: boolean; permissions: RolePermissions } }
  | { type: 'admin/deleteRole'; payload: { id: string } }
  | { type: 'admin/addCustomField'; payload: Omit<AdminCustomField, 'id'> }
  | { type: 'admin/updateCustomField'; payload: AdminCustomField }
  | { type: 'admin/deleteCustomField'; payload: { id: string } }
  | {
      type: 'admin/syncCustomFields'
      payload: { fields: AdminCustomField[]; scopeProjectId?: string }
    }
  | { type: 'admin/addAuditEntry'; payload: Omit<AuditLogEntry, 'id' | 'timestamp'> }

function withUsers(state: DemoState, users: AdminUser[], settings: AdminSettings): DemoState {
  const roles = syncRoleUserCounts(users, settings.roles)
  return {
    ...state,
    adminSettings: { ...settings, users, roles },
  }
}

function userStatusFromInvite(silentInvite: boolean): AdminUser['status'] {
  return silentInvite ? 'Silent created' : 'Pending invite'
}

export function reduceAdminState(state: DemoState, action: AdminAction): DemoState {
  const byUser = auditByUser(state)
  let settings = state.adminSettings

  switch (action.type) {
    case 'admin/saveProfile':
      return {
        ...state,
        adminSettings: {
          ...settings,
          profile: { ...settings.profile, ...action.payload },
        },
      }

    case 'admin/saveAccount':
      return {
        ...state,
        adminSettings: {
          ...settings,
          account: { ...settings.account, ...action.payload },
        },
      }

    case 'admin/toggle2FA': {
      const twoFactorMethods = settings.account.twoFactorMethods.map((m) =>
        m.method === action.payload.method ? { ...m, active: !m.active } : m,
      )
      return {
        ...state,
        adminSettings: {
          ...settings,
          account: { ...settings.account, twoFactorMethods },
        },
      }
    }

    case 'admin/saveOrganization': {
      const organization = { ...settings.organization, ...action.payload }
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: 'Updated organization settings',
      })
      return { ...state, adminSettings: { ...settings, organization } }
    }

    case 'admin/inviteUser': {
      const { firstName, lastName, email, role, projectAccess, silentInvite } = action.payload
      const status = userStatusFromInvite(silentInvite)
      const user: AdminUser = {
        id: newId('admin-user-inv'),
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        name: `${firstName.trim()} ${lastName.trim()}`,
        email: email.trim(),
        role,
        status,
        lastLoginAt: silentInvite ? Date.now() : 0,
        projectAccess,
      }
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Create',
        details: silentInvite
          ? `Silently created user ${user.name} (${user.email})`
          : `Invited user ${user.name} (${user.email})`,
      })
      return withUsers(state, [...settings.users, user], settings)
    }

    case 'admin/updateUser': {
      const { id, firstName, lastName, email, role, projectAccess } = action.payload
      const target = settings.users.find((u) => u.id === id)
      if (!target) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: `Updated user ${formatAdminUserName({ firstName, lastName, name: target.name })}`,
      })
      const users = settings.users.map((u) =>
        u.id === id
          ? {
              ...u,
              firstName: firstName.trim(),
              lastName: lastName.trim(),
              name: `${firstName.trim()} ${lastName.trim()}`,
              email: email.trim(),
              role,
              projectAccess,
            }
          : u,
      )
      return withUsers(state, users, settings)
    }

    case 'admin/disableUser': {
      const target = settings.users.find((u) => u.id === action.payload.id)
      if (!target || target.status === 'Disabled') return state
      if (isFinalEffectiveAdmin(settings.users, action.payload.id, BUILTIN_ROLE_LEVELS)) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: `Disabled user ${formatAdminUserName(target)}`,
      })
      const users = settings.users.map((u) =>
        u.id === action.payload.id ? { ...u, status: 'Disabled' as const } : u,
      )
      let nextState = withUsers(state, users, settings)
      if (nextState.currentActorUserId === action.payload.id) {
        const fallback = users.find((u) => u.status !== 'Disabled')
        if (fallback) nextState = { ...nextState, currentActorUserId: fallback.id }
      }
      return nextState
    }

    case 'admin/removeUser': {
      // Area M: permanent removal — distinct from Disable (which keeps the
      // record re-enableable). Reuses the same last-effective-admin guard.
      // Historical assignee/testedBy/audit-log references are NOT cascaded or
      // reassigned — they become orphaned display names by design.
      const target = settings.users.find((u) => u.id === action.payload.id)
      if (!target) return state
      if (isFinalEffectiveAdmin(settings.users, action.payload.id, BUILTIN_ROLE_LEVELS)) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Delete',
        details: `Removed user ${formatAdminUserName(target)} (permanent — historical references retained as plain names)`,
      })
      const users = settings.users.map((u) =>
        u.id === action.payload.id ? { ...u, status: 'Disabled' as const } : u,
      )
      let nextState = withUsers(state, users, settings)
      if (nextState.currentActorUserId === action.payload.id) {
        const fallback = users.find((u) => u.status !== 'Disabled') ?? users[0]
        if (fallback) nextState = { ...nextState, currentActorUserId: fallback.id }
      }
      return nextState
    }

    case 'admin/reactivateUser': {
      const target = settings.users.find((u) => u.id === action.payload.id)
      if (!target || target.status !== 'Disabled') return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: `Reactivated user ${formatAdminUserName(target)}`,
      })
      const users = settings.users.map((u) =>
        u.id === action.payload.id ? { ...u, status: 'Active' as const, lastLoginAt: Date.now() } : u,
      )
      return withUsers(state, users, settings)
    }

    case 'admin/updateUserRole': {
      const target = settings.users.find((u) => u.id === action.payload.id)
      if (!target) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: `Updated user role for ${formatAdminUserName(target)} to ${action.payload.role}`,
      })
      const users = settings.users.map((u) =>
        u.id === action.payload.id ? { ...u, role: action.payload.role } : u,
      )
      return withUsers(state, users, settings)
    }

    case 'admin/createRole': {
      const role: AdminRole = {
        id: action.server?.id ?? newId('role'),
        name: action.payload.name,
        description: action.payload.description,
        userCount: 0,
        isProjectLevel: action.payload.isProjectLevel,
        isBuiltIn: false,
        permissions: action.payload.permissions,
      }
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Create',
        details: `Created role ${role.name}`,
      })
      return {
        ...state,
        adminSettings: {
          ...settings,
          roles: [...settings.roles, role],
        },
      }
    }

    case 'admin/updateRole': {
      const existing = settings.roles.find((r) => r.id === action.payload.id)
      if (!existing) return state
      if (existing.isBuiltIn) {
        settings = appendAuditEntry(settings, {
          area: 'Settings',
          byUser,
          operation: 'Update',
          details: `Updated permissions for role ${existing.name}`,
        })
        return {
          ...state,
          adminSettings: {
            ...settings,
            roles: settings.roles.map((r) =>
              r.id === action.payload.id
                ? { ...r, permissions: action.payload.permissions }
                : r,
            ),
          },
        }
      }
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: `Updated role ${action.payload.name}`,
      })
      return {
        ...state,
        adminSettings: {
          ...settings,
          roles: settings.roles.map((r) =>
            r.id === action.payload.id
              ? {
                  ...r,
                  name: action.payload.name,
                  description: action.payload.description,
                  isProjectLevel: action.payload.isProjectLevel,
                  permissions: action.payload.permissions,
                }
              : r,
          ),
        },
      }
    }

    case 'admin/deleteRole': {
      const removed = settings.roles.find((r) => r.id === action.payload.id)
      if (!removed || removed.isBuiltIn) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Delete',
        details: `Deleted role ${removed.name}`,
      })
      return {
        ...state,
        adminSettings: {
          ...settings,
          roles: settings.roles.filter((r) => r.id !== action.payload.id),
        },
      }
    }

    case 'admin/addCustomField': {
      const field: AdminCustomField = { ...action.payload, id: newId('cf') }
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Create',
        details: `Added custom field ${field.name}`,
      })
      return {
        ...state,
        adminSettings: {
          ...settings,
          customFields: [field, ...settings.customFields],
        },
      }
    }

    case 'admin/updateCustomField': {
      const existing = settings.customFields.find((field) => field.id === action.payload.id)
      if (!existing) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Update',
        details: `Updated custom field ${action.payload.name}`,
      })
      const projectsById = Object.fromEntries(
        Object.entries(state.projectsById).map(([projectId, project]) => {
          const assigned =
            action.payload.projectIds === 'all' ||
            action.payload.projectIds.includes(projectId)
          return [
            projectId,
            assigned
              ? project
              : {
                  ...project,
                  activeCustomFieldIds: project.activeCustomFieldIds.filter(
                    (fieldId) => fieldId !== action.payload.id,
                  ),
                },
          ]
        }),
      )
      return {
        ...state,
        projectsById,
        adminSettings: {
          ...settings,
          customFields: settings.customFields.map((field) =>
            field.id === action.payload.id ? action.payload : field,
          ),
        },
      }
    }

    case 'admin/deleteCustomField': {
      const removed = settings.customFields.find((f) => f.id === action.payload.id)
      if (!removed) return state
      settings = appendAuditEntry(settings, {
        area: 'Settings',
        byUser,
        operation: 'Delete',
        details: `Deleted custom field ${removed.name}`,
      })
      return {
        ...state,
        projectsById: Object.fromEntries(
          Object.entries(state.projectsById).map(([projectId, project]) => [
            projectId,
            {
              ...project,
              activeCustomFieldIds: project.activeCustomFieldIds.filter(
                (fieldId) => fieldId !== action.payload.id,
              ),
            },
          ]),
        ),
        adminSettings: {
          ...settings,
          customFields: settings.customFields.filter((f) => f.id !== action.payload.id),
        },
      }
    }

    case 'admin/syncCustomFields': {
      // The API catalog is authoritative, including a successful empty list.
      // Project activation remains browser-local; only prune activations that
      // are no longer available because a field was deleted or unassigned.
      const availableByProject = new Map<string, Set<string>>()
      const oldFieldNameById = new Map(
        settings.customFields.map((field) => [field.id, field.name.trim().toLowerCase()]),
      )
      const serverIdByName = new Map(
        action.payload.fields.map((field) => [field.name.trim().toLowerCase(), field.id]),
      )
      const projectIdsToSync = action.payload.scopeProjectId
        ? [action.payload.scopeProjectId]
        : Object.keys(state.projectsById)
      for (const projectId of projectIdsToSync) {
        availableByProject.set(
          projectId,
          new Set(
            action.payload.fields
              .filter(
                (field) =>
                  field.projectIds === 'all' || field.projectIds.includes(projectId),
              )
              .map((field) => field.id),
          ),
        )
      }
      return {
        ...state,
        projectsById: Object.fromEntries(
          Object.entries(state.projectsById).map(([projectId, project]) => {
            if (
              action.payload.scopeProjectId &&
              projectId !== action.payload.scopeProjectId
            ) {
              return [projectId, project]
            }
            return [
              projectId,
              {
                ...project,
                activeCustomFieldIds: Array.from(
                  new Set(
                    project.activeCustomFieldIds
                      .map((fieldId) => {
                        if (action.payload.fields.some((field) => field.id === fieldId)) {
                          return fieldId
                        }
                        const oldName = oldFieldNameById.get(fieldId)
                        return oldName ? serverIdByName.get(oldName) : undefined
                      })
                      .filter(
                        (fieldId): fieldId is string =>
                          fieldId !== undefined &&
                          Boolean(availableByProject.get(projectId)?.has(fieldId)),
                      ),
                  ),
                ),
              },
            ]
          }),
        ),
        adminSettings: {
          ...settings,
          customFields: action.payload.fields,
        },
      }
    }

    case 'admin/addAuditEntry':
      return {
        ...state,
        adminSettings: appendAuditEntry(settings, action.payload, byUser),
      }

    default:
      return state
  }
}

export function isAdminAction(action: { type: string }): action is AdminAction {
  return action.type.startsWith('admin/')
}

/** v11 → v12: user access model, roles permissions, current actor. */
export function migrateUserAccessV12(state: DemoState): DemoState {
  const users = settingsUsersMigrate(state.adminSettings.users)
  const roles = migrateRoles(state.adminSettings.roles, users)
  const syncedRoles = syncRoleUserCounts(users, roles)

  return {
    ...state,
    currentActorUserId: state.currentActorUserId ?? SEED_ADMIN_USER_ID,
    adminSettings: {
      ...state.adminSettings,
      users,
      roles: syncedRoles,
    },
    schemaVersion: 12,
  }
}

function settingsUsersMigrate(raw: AdminUser[]): AdminUser[] {
  return raw.map((u) => {
    const legacy = u as AdminUser & { status?: string }
    const parts = (legacy.name ?? '').trim().split(/\s+/)
    const firstName = u.firstName ?? parts[0] ?? 'User'
    const lastName = u.lastName ?? parts.slice(1).join(' ') ?? ''
    let status = u.status ?? 'Active'
    if ((status as string) === 'Inactive') status = 'Disabled'
    return {
      ...u,
      firstName,
      lastName,
      name: u.name ?? `${firstName} ${lastName}`.trim(),
      projectAccess: u.projectAccess ?? ['__all__'],
      status,
    }
  })
}

function migrateRoles(existing: AdminRole[], _users: AdminUser[]): AdminRole[] {
  const legacy = existing as (AdminRole & { isOrgLevel?: boolean })[]
  const custom = legacy.filter((r) => !r.isBuiltIn && !ADMIN_USER_ROLES.includes(r.name as AdminUserRole))

  const builtIn = ADMIN_USER_ROLES.map((roleName, i) => {
    const meta = BUILTIN_ROLE_META[roleName]
    return {
      id: `admin-role-builtin-${i + 1}`,
      name: roleName,
      description: meta.description,
      userCount: 0,
      isProjectLevel: meta.isProjectLevel,
      isBuiltIn: true,
      permissions: { ...BUILTIN_ROLE_PERMISSIONS[roleName] },
    }
  })

  const migratedCustom = custom.map((r) => ({
    ...r,
    isProjectLevel: r.isProjectLevel ?? !(r.isOrgLevel ?? false),
    permissions: r.permissions ?? emptyPermissions(),
  }))

  return [...builtIn, ...migratedCustom]
}
