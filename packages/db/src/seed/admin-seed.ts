/**
 * admin-seed.ts
 *
 * Seeds the Admin panel's org-scoped data (new-tables candidate, Phase G):
 *   - the 7 built-in role DEFINITIONS (isBuiltIn=true), and
 *   - the 8 demo API keys,
 * so the Admin panel shows real backed data on first login (matched into the
 * Admin Users/Roles pages fetch these rows from the API. API keys still
 * merge via SYNC_REAL_API_KEYS).
 *
 * The role names + permission maps here MUST stay aligned with the frontend's
 * apps/web/src/fresh/data/rbac.ts (ADMIN_USER_ROLES / BUILTIN_ROLE_PERMISSIONS /
 * BUILTIN_ROLE_META). @testlane/db cannot import from apps/web, so the built-in
 * role data is mirrored here deliberately (same accepted duplication as other
 * frontend-shape couplings on this branch — flagged, not silent). The API key
 * values mirror admin-initial-settings.ts's seedApiKeys().
 */

import { sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { roleDefinitions, type RolePermissionMap } from '../../schema'
import type * as schema from '../../schema'
import {
  BUILTIN_ROLE_LEVELS,
  BUILTIN_ROLE_PERMISSIONS,
  type AdminUserRole,
} from '../rbac/permissions'
import { ids } from './ids'

// Seeded from packages/db/src/rbac/permissions.ts (hierarchy-equivalent defaults).
const BUILTIN_ROLES: Array<{
  id: string
  name: AdminUserRole
  description: string
  isProjectLevel: boolean
  permissions: RolePermissionMap
}> = [
  {
    id: ids.roleDefinitions.owner,
    name: 'Super Admin',
    description: 'Built-in — Full organisation control.',
    isProjectLevel: false,
    permissions: BUILTIN_ROLE_PERMISSIONS['Super Admin'],
  },
  {
    id: ids.roleDefinitions.administrator,
    name: 'Administrator',
    description: 'Built-in — Includes all organisation permissions.',
    isProjectLevel: false,
    permissions: BUILTIN_ROLE_PERMISSIONS.Administrator,
  },
  {
    id: ids.roleDefinitions.projectAdmin,
    name: 'Project Administrator',
    description: 'Built-in — Administrator for a specific project.',
    isProjectLevel: true,
    permissions: BUILTIN_ROLE_PERMISSIONS['Project Administrator'],
  },
  {
    id: ids.roleDefinitions.editor,
    name: 'Editor',
    description: 'Built-in — Can manage test case folders and cases.',
    isProjectLevel: true,
    permissions: BUILTIN_ROLE_PERMISSIONS.Editor,
  },
  {
    id: ids.roleDefinitions.runManager,
    name: 'Run Manager',
    description: 'Built-in — Can manage and execute test runs.',
    isProjectLevel: true,
    permissions: BUILTIN_ROLE_PERMISSIONS['Run Manager'],
  },
  {
    id: ids.roleDefinitions.runExecutor,
    name: 'Run Executor',
    description: 'Built-in — Can execute test runs.',
    isProjectLevel: true,
    permissions: BUILTIN_ROLE_PERMISSIONS['Run Executor'],
  },
  {
    id: ids.roleDefinitions.viewer,
    name: 'Viewer',
    description: 'Built-in — Can view project data.',
    isProjectLevel: true,
    permissions: BUILTIN_ROLE_PERMISSIONS.Viewer,
  },
]

/**
 * The seven built-in role_definitions rows for an org (WI-109): same names, levels,
 * permissions and flags for every org. `idFn` maps each seed id to the row's id: the
 * seed keeps its fixed ids; a new organisation passes fresh ones.
 */
export function buildBuiltinRoleRows(
  orgId: string,
  idFn: (seedId: string) => string = (seedId) => seedId,
): Array<typeof roleDefinitions.$inferInsert> {
  return BUILTIN_ROLES.map((r) => ({
    id: idFn(r.id),
    orgId,
    name: r.name,
    description: r.description,
    isProjectLevel: r.isProjectLevel,
    isBuiltIn: true,
    level: BUILTIN_ROLE_LEVELS[r.name],
    permissions: r.permissions,
  }))
}

/** Built-in role_definitions only — call before inserting users so
 * `role_definition_id` FKs can be set on seed. */
export async function insertBuiltinRoleDefinitions(
  db: MySql2Database<typeof schema>,
): Promise<void> {
  // BUG-169: an upsert, so a full Workspace Reset that kept the built-in roles resets them to the seed's values.
  await db
    .insert(roleDefinitions)
    .values(buildBuiltinRoleRows(ids.org))
    .onDuplicateKeyUpdate({
      set: {
        name: sql.raw('values(`name`)'),
        description: sql.raw('values(`description`)'),
        isProjectLevel: sql.raw('values(`is_project_level`)'),
        isBuiltIn: sql.raw('values(`is_built_in`)'),
        level: sql.raw('values(`level`)'),
        permissions: sql.raw('values(`permissions`)'),
      },
    })
}

export async function insertAdminSeed(
  db: MySql2Database<typeof schema>,
): Promise<void> {
  await insertBuiltinRoleDefinitions(db)
}

/** Representative `role_definitions` id for each coarse global/project role. */
export const SEED_ROLE_DEFINITION_ID = {
  super_admin: ids.roleDefinitions.owner,
  admin: ids.roleDefinitions.administrator,
  contributor: ids.roleDefinitions.editor,
  viewer: ids.roleDefinitions.viewer,
} as const
