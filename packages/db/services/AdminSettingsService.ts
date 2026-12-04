/**
 * AdminSettingsService.ts
 * Testlane — Service layer
 *
 * Org-scoped Admin-panel settings: role DEFINITIONS + API keys (new-tables
 * candidate, Phase G). Roles + API keys only this phase — automation stays
 * local (AdminAutomationSource/Field) and custom fields are out of scope
 * (mvp-custom-fields owns them).
 *
 * RBAC is org-admin-or-better (`role_definitions.level` <= 1), NOT
 * project-scoped — the Admin panel is a global/org-level surface, same as
 * UserService.ts. The permission check here is therefore a small local
 * `assertGlobalAdmin()` helper (now sharing `getActorOrgAccess`), not
 * `assertMinProjectRole()`. The actor's orgId is derived from the actor
 * row — the org scope is never taken from client input.
 *
 * Every mutation records an org-scoped audit_log row (projectId null, orgId set)
 * via AuditService.recordAudit — mirroring how the project-scoped services audit.
 *
 * Built-in role definitions (isBuiltIn=true) cannot be deleted or renamed;
 * their permission matrix is writable (Epic 12) by Super Admins only (WI-88).
 */

import { and, asc, count, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  apiKeyProjects,
  apiKeys,
  projectRoles,
  roleDefinitions,
  users,
  type NewRoleDefinition,
  type RolePermissionMap,
} from '../schema'
import { db } from '../src/index'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { CUSTOM_ROLE_LEVEL_PLACEHOLDER, normalizeRolePermissions, PERMISSION_KEYS } from '../src/rbac/permissions'
import { invalidateAllPermissions, runWithRbacScope } from '../src/rbac/request-scope'
import { AccessibleProjectsError, listAccessibleProjectIds } from '../src/rbac/accessible-projects'
import { isForeignKeyRestrictError, roleInUseMessage } from '../src/rbac/role-in-use'
import {
  ADMIN_MAX_LEVEL,
  assertOrgPermission,
  getActorOrgAccess,
  getEffectiveOrgPermissions,
  InsufficientPermissionsError,
  isOrgAdminLevel,
} from '../src/rbac/assert-min-role'
import { mintApiToken } from '../src/auth/api-token'
import {
  assertCanEditBuiltInRole,
  assertCanManageUser,
  assertCanEditRole,
  assertCanGrantPermissions,
  assertNoOwnPermissionRemoval,
  assertOutranksAdminTarget,
  rolesDecidingAccess,
} from '../src/rbac/assert-role-ceiling'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RoleDefinitionSummary {
  id: string
  name: string
  description: string | null
  isProjectLevel: boolean
  isBuiltIn: boolean
  level: number
  permissions: RolePermissionMap | null
  createdAt: Date
  updatedAt: Date
}

export interface CreateRoleDefinitionInput {
  actorId: string
  name: string
  description?: string | null
  isProjectLevel: boolean
  permissions: RolePermissionMap
}

export interface UpdateRoleDefinitionInput {
  actorId: string
  roleId: string
  patch: Partial<{
    name: string
    description: string | null
    isProjectLevel: boolean
    permissions: RolePermissionMap
  }>
}

export type ApiKeyStatus = 'active' | 'expired' | 'revoked'

/**
 * WI-188: what a key may do. `write`: everything its user may do (keys made before WI-188).
 * `read`: GET and HEAD only. `results`: only the public run-results endpoints (CI).
 */
export const API_KEY_ACCESS_LEVELS = ['write', 'read', 'results'] as const
export type ApiKeyAccess = (typeof API_KEY_ACCESS_LEVELS)[number]

/** WI-188: a project-limited key names 1 to this many projects. */
export const API_KEY_MAX_PROJECTS = 50

/** An API token as the Admin → API Keys screen lists it (WI-98): never the token itself. */
export interface ApiKeySummary {
  id: string
  name: string
  /** The user the token acts as. */
  userId: string
  /** `rly_` + 8 characters, for telling tokens apart. */
  tokenPrefix: string
  createdBy: string | null
  createdAt: Date
  expiresAt: Date | null
  revokedAt: Date | null
  revokedBy: string | null
  lastUsedAt: Date | null
  status: ApiKeyStatus
  /** WI-188: `write`, `read` or `results`; fixed at creation. */
  access: ApiKeyAccess
  /** WI-188: the projects a limited key reaches (deleted ones drop out); null = every project its user reaches. */
  projectIds: string[] | null
}

/** WI-188: the scope fields both create functions take. */
export interface ApiKeyScopeInput {
  /** Default `write`. */
  access?: ApiKeyAccess
  /** 1 to API_KEY_MAX_PROJECTS projects the key's user reaches; absent or null = all projects. */
  projectIds?: string[] | null
}

export interface CreateApiKeyInput extends ApiKeyScopeInput {
  actorId: string
  name: string
  /** The user the token acts as: the actor, or a user they can manage in their org. */
  userId: string
  /** Optional; must be in the future. */
  expiresAt?: Date | null
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type AdminRoleServiceErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'ROLE_NOT_FOUND'
  | 'DUPLICATE_ROLE_NAME'
  | 'BUILT_IN_IMMUTABLE'
  | 'ROLE_IN_USE'
  | 'IMPORT_ADMIN_ONLY'
  | 'PROJECT_DELETE_ADMIN_ONLY'
  | 'ORG_WIDE_FIELDS_ADMIN_ONLY'

export class AdminRoleServiceError extends Error {
  constructor(
    message: string,
    public readonly code: AdminRoleServiceErrorCode,
  ) {
    super(message)
    this.name = 'AdminRoleServiceError'
  }
}

export type AdminApiKeyServiceErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'API_KEY_NOT_FOUND'
  | 'USER_NOT_FOUND'
  | 'API_KEY_REVOKED'
  | 'INVALID_EXPIRY'
  | 'API_KEY_LIMIT'
  | 'API_KEY_PROJECT_NOT_ACCESSIBLE'
  | 'VALIDATION_ERROR'

export class AdminApiKeyServiceError extends Error {
  constructor(
    message: string,
    public readonly code: AdminApiKeyServiceErrorCode,
  ) {
    super(message)
    this.name = 'AdminApiKeyServiceError'
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Assert the actor is an active org admin (role_definitions.level <= 1) and
 * return their orgId. Throws with the caller-supplied error class so each
 * surface maps cleanly to its own INSUFFICIENT_PERMISSIONS code.
 */
async function assertGlobalAdmin(
  actorId: string,
  Err: typeof AdminRoleServiceError | typeof AdminApiKeyServiceError,
): Promise<{ orgId: string; level: number }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new Err('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }

  return { orgId: actor.orgId, level: actor.level }
}

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * BUG-161/FU-2: a role may carry only permissions the actor holds (Super Admins exempt). `actorPermissions`
 * is the actor's org role map, null for an inactive actor.
 */
function assertActorHoldsPermissions(
  actorPermissions: ReturnType<typeof normalizeRolePermissions> | null,
  actorLevel: number,
  rolePermissions: ReturnType<typeof normalizeRolePermissions>,
): void {
  if (!actorPermissions) {
    throw new AdminRoleServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  assertCanGrantPermissions(actorLevel, actorPermissions, rolePermissions)
}

/**
 * WI-88: the roles that decide the actor's access: their organisation role, plus project roles at or above
 * it (`level <=` the organisation role's level). A weaker project role never decides their access: the
 * winning role's map is used whole (`queryActorAccess` in assert-min-role.ts). Compared by level only.
 */
async function loadHeldRoleIds(actorId: string, client: DbOrTx = db): Promise<Set<string>> {
  const [actor] = await client
    .select({ roleDefinitionId: users.roleDefinitionId, level: roleDefinitions.level })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.id, actorId))
    .limit(1)
  if (!actor) return new Set()
  const projectRows = await client
    .selectDistinct({ roleDefinitionId: projectRoles.roleDefinitionId, level: roleDefinitions.level })
    .from(projectRoles)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, projectRoles.roleDefinitionId))
    .where(eq(projectRoles.userId, actorId))
  return rolesDecidingAccess(
    { id: actor.roleDefinitionId, level: actor.level },
    projectRows.map((r) => ({ id: r.roleDefinitionId, level: r.level })),
  )
}

/**
 * BUG-223: refuses with 409 ROLE_IN_USE while any user (any status; deactivated ones named as such) or
 * project membership holds the role. `always` refuses even when none is left (the foreign-key race).
 */
async function assertRoleNotInUse(roleId: string, roleName: string, always = false): Promise<void> {
  const [userRow] = await db
    .select({ n: count(), inactive: sql<number>`SUM(CASE WHEN ${users.isActive} THEN 0 ELSE 1 END)` })
    .from(users)
    .where(eq(users.roleDefinitionId, roleId))
  const [memberRow] = await db
    .select({ n: count() })
    .from(projectRoles)
    .where(eq(projectRoles.roleDefinitionId, roleId))
  const holders = {
    users: Number(userRow?.n ?? 0),
    deactivatedUsers: Number(userRow?.inactive ?? 0),
    memberships: Number(memberRow?.n ?? 0),
  }
  if (always || holders.users + holders.memberships > 0) {
    throw new AdminRoleServiceError(roleInUseMessage(roleName, holders), 'ROLE_IN_USE')
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

function toRoleSummary(row: typeof roleDefinitions.$inferSelect): RoleDefinitionSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isProjectLevel: row.isProjectLevel,
    isBuiltIn: row.isBuiltIn,
    level: row.level,
    permissions: normalizeRolePermissions(row.permissions),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function apiKeyStatus(row: { revokedAt: Date | null; expiresAt: Date | null }, now = new Date()): ApiKeyStatus {
  if (row.revokedAt) return 'revoked'
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return 'expired'
  return 'active'
}

function toApiKeySummary(row: typeof apiKeys.$inferSelect, projectIds: string[] | null): ApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    userId: row.userId,
    tokenPrefix: row.tokenPrefix,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
    lastUsedAt: row.lastUsedAt,
    status: apiKeyStatus(row),
    access: (API_KEY_ACCESS_LEVELS as readonly string[]).includes(row.access) ? (row.access as ApiKeyAccess) : 'write',
    projectIds: row.projectLimited ? projectIds : null,
  }
}

/** WI-188: summaries for many keys, with one query for every limited key's project rows. */
async function toApiKeySummaries(rows: Array<typeof apiKeys.$inferSelect>): Promise<ApiKeySummary[]> {
  const limited = rows.filter((row) => row.projectLimited).map((row) => row.id)
  const byKey = new Map<string, string[]>()
  if (limited.length > 0) {
    const links = await db
      .select({ apiKeyId: apiKeyProjects.apiKeyId, projectId: apiKeyProjects.projectId })
      .from(apiKeyProjects)
      .where(inArray(apiKeyProjects.apiKeyId, limited))
      .orderBy(asc(apiKeyProjects.projectId))
    for (const link of links) {
      const list = byKey.get(link.apiKeyId)
      if (list) list.push(link.projectId)
      else byKey.set(link.apiKeyId, [link.projectId])
    }
  }
  return rows.map((row) => toApiKeySummary(row, byKey.get(row.id) ?? []))
}

async function readApiKeySummary(keyId: string): Promise<ApiKeySummary> {
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, keyId)).limit(1)
  return (await toApiKeySummaries([row!]))[0]!
}

/**
 * WI-188 (D5): the access level and project list a new key asks for. Each project must be one the key's
 * **user** reaches in their home org (the key acts there, BUG-271), not the minting admin: active, in that
 * org, and the user an org admin or a member. 400 API_KEY_PROJECT_NOT_ACCESSIBLE otherwise.
 */
async function resolveApiKeyScope(
  userId: string,
  input: ApiKeyScopeInput,
): Promise<{ access: ApiKeyAccess; projectIds: string[] | null }> {
  const access = input.access ?? 'write'
  if (!(API_KEY_ACCESS_LEVELS as readonly string[]).includes(access)) {
    throw new AdminApiKeyServiceError('Access must be write, read or results.', 'VALIDATION_ERROR')
  }
  if (input.projectIds === undefined || input.projectIds === null) return { access, projectIds: null }
  const projectIds = input.projectIds
  if (projectIds.length < 1 || projectIds.length > API_KEY_MAX_PROJECTS) {
    throw new AdminApiKeyServiceError(`Choose 1 to ${API_KEY_MAX_PROJECTS} projects.`, 'VALIDATION_ERROR')
  }
  if (new Set(projectIds).size !== projectIds.length) {
    throw new AdminApiKeyServiceError('A project is listed twice.', 'VALIDATION_ERROR')
  }
  let reachable: string[]
  try {
    reachable = await runWithRbacScope(() => listAccessibleProjectIds(userId), { kind: 'home' })
  } catch (err) {
    if (err instanceof AccessibleProjectsError) reachable = []
    else throw err
  }
  const reach = new Set(reachable)
  const missing = projectIds.filter((id) => !reach.has(id)).length
  if (missing > 0) {
    throw new AdminApiKeyServiceError(
      `${missing} of the chosen projects can't be reached by the user this key acts as.`,
      'API_KEY_PROJECT_NOT_ACCESSIBLE',
    )
  }
  return { access, projectIds }
}

// ---------------------------------------------------------------------------
// Role definitions
// ---------------------------------------------------------------------------

export async function listRoleDefinitions(actorId: string): Promise<RoleDefinitionSummary[]> {
  const { orgId } = await assertGlobalAdmin(actorId, AdminRoleServiceError)

  // Built-in-first ordering (they're seeded first, in ADMIN_USER_ROLES order),
  // so the frontend match-by-name sync keeps a stable, familiar order.
  const rows = await db
    .select()
    .from(roleDefinitions)
    .where(eq(roleDefinitions.orgId, orgId))
    .orderBy(desc(roleDefinitions.isBuiltIn), asc(roleDefinitions.createdAt))

  return rows.map(toRoleSummary)
}

/**
 * Only Super Admin and Administrator roles can hold `import.write` (WI-90), `projects.delete` (WI-140) or
 * `customFields.orgWide` (WI-202). A custom role is always level 3, so the check is the level, not whether the role is
 * built in.
 */
function assertAdminOnlyKeysOnAdminRoles(permissions: ReturnType<typeof normalizeRolePermissions>, level: number): void {
  if (level <= ADMIN_MAX_LEVEL) return
  if (permissions['import.write'] === true) {
    throw new AdminRoleServiceError('Only Super Admin and Administrator roles can import.', 'IMPORT_ADMIN_ONLY')
  }
  if (permissions['projects.delete'] === true) {
    throw new AdminRoleServiceError(
      'Only Super Admin and Administrator roles can delete projects.',
      'PROJECT_DELETE_ADMIN_ONLY',
    )
  }
  if (permissions['customFields.orgWide'] === true) {
    throw new AdminRoleServiceError(
      'Only Super Admin and Administrator roles can manage custom fields for all projects.',
      'ORG_WIDE_FIELDS_ADMIN_ONLY',
    )
  }
}

export async function createRoleDefinition(
  input: CreateRoleDefinitionInput,
): Promise<RoleDefinitionSummary> {
  const { actorId, name, description, isProjectLevel, permissions } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId, AdminRoleServiceError)

  const newId = createId()
  const storedPermissions = normalizeRolePermissions(permissions)
  assertAdminOnlyKeysOnAdminRoles(storedPermissions, CUSTOM_ROLE_LEVEL_PLACEHOLDER)
  assertActorHoldsPermissions(await getEffectiveOrgPermissions(actorId), actorLevel, storedPermissions)
  const newRow: NewRoleDefinition = {
    id: newId,
    orgId,
    name,
    description: description ?? null,
    isProjectLevel,
    isBuiltIn: false,
    level: CUSTOM_ROLE_LEVEL_PLACEHOLDER,
    permissions: storedPermissions,
  }

  // BUG-182/FU-1: the role and its audit row, with what it can do, commit together.
  try {
    await db.transaction(async (tx) => {
      await tx.insert(roleDefinitions).values(newRow)
      await recordAudit(
        {
          orgId,
          entityType: 'role_definition',
          entityId: newId,
          action: 'role.created',
          actorId,
          newValue: { name, isProjectLevel, permissions: storedPermissions },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      throw new AdminRoleServiceError(
        'A role with this name already exists.',
        'DUPLICATE_ROLE_NAME',
      )
    }
    throw err
  }

  return {
    id: newId,
    name,
    description: description ?? null,
    isProjectLevel,
    isBuiltIn: false,
    level: CUSTOM_ROLE_LEVEL_PLACEHOLDER,
    permissions: storedPermissions,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

export async function updateRoleDefinition(
  input: UpdateRoleDefinitionInput,
): Promise<RoleDefinitionSummary> {
  const { actorId, roleId, patch } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId, AdminRoleServiceError)

  const nextPermissions = patch.permissions ? normalizeRolePermissions(patch.permissions) : null
  const normalisedPatch = nextPermissions ? { ...patch, permissions: nextPermissions } : patch

  // BUG-161/FU-3: every check runs on the locked role rows, so two edits of one role run one after
  // another and each audit row's "before" is what the last edit committed. BUG-311: the locks are taken
  // in one fixed order, as grants take theirs: the actor's user row (FOR SHARE), then the edited role and
  // the actor's own org role in id order, in one FOR UPDATE statement. Two edits can't then wait on each other.
  let unchanged: typeof roleDefinitions.$inferSelect | null = null
  try {
    await db.transaction(async (tx) => {
      const [actorRow] = await tx
        .select({ isActive: users.isActive, roleDefinitionId: users.roleDefinitionId })
        .from(users)
        .where(eq(users.id, actorId))
        .for('share')
      // Not filtered by org: the actor's own role may belong to their home org, not the effective one.
      const lockedRoles = await tx
        .select()
        .from(roleDefinitions)
        .where(inArray(roleDefinitions.id, [...new Set([roleId, ...(actorRow ? [actorRow.roleDefinitionId] : [])])]))
        .orderBy(asc(roleDefinitions.id))
        .for('update')
      const target = lockedRoles.find((r) => r.id === roleId && r.orgId === orgId)
      const actorRole = actorRow ? lockedRoles.find((r) => r.id === actorRow.roleDefinitionId) : undefined
      const actorPermissions = actorRow?.isActive && actorRole ? normalizeRolePermissions(actorRole.permissions) : null

      if (!target) {
        throw new AdminRoleServiceError('Role not found.', 'ROLE_NOT_FOUND')
      }
      // WI-43: only Super Admins edit the Super Admin role; nobody edits a role above their own.
      assertCanEditRole(actorLevel, target.level)
      // WI-88: only Super Admins change built-in roles at all; for them only the permissions can change.
      assertCanEditBuiltInRole(actorLevel, target.isBuiltIn)
      if (target.isBuiltIn) {
        const permOnly = Object.keys(patch).every((key) => key === 'permissions')
        if (!permOnly) {
          throw new AdminRoleServiceError(
            'Built-in roles can only have their permissions edited.',
            'BUILT_IN_IMMUTABLE',
          )
        }
      }

      if (nextPermissions) {
        assertAdminOnlyKeysOnAdminRoles(nextPermissions, target.level)
        assertActorHoldsPermissions(actorPermissions, actorLevel, nextPermissions)
        // WI-88: turning a permission off on a role that decides the actor's access would take it from them.
        assertNoOwnPermissionRemoval(
          await loadHeldRoleIds(actorId, tx),
          roleId,
          normalizeRolePermissions(target.permissions),
          nextPermissions,
        )
      }

      if (Object.keys(normalisedPatch).length === 0) {
        unchanged = target
        return
      }

      // BUG-182: the audit row carries the permissions before and after, plus the keys that changed,
      // and commits with the edit.
      const before = normalizeRolePermissions(target.permissions)
      const after = nextPermissions ?? before
      const granted = PERMISSION_KEYS.filter((key) => after[key] && !before[key])
      const revoked = PERMISSION_KEYS.filter((key) => before[key] && !after[key])

      await tx.update(roleDefinitions).set(normalisedPatch).where(eq(roleDefinitions.id, roleId))
      await recordAudit(
        {
          orgId,
          entityType: 'role_definition',
          entityId: roleId,
          action: 'role.updated',
          actorId,
          oldValue: { name: target.name, permissions: before },
          newValue: { name: normalisedPatch.name ?? target.name, permissions: after },
          metadata: { granted, revoked },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      throw new AdminRoleServiceError(
        'A role with this name already exists.',
        'DUPLICATE_ROLE_NAME',
      )
    }
    throw err
  }

  if (unchanged) return toRoleSummary(unchanged)

  invalidateAllPermissions()

  const [updated] = await db
    .select()
    .from(roleDefinitions)
    .where(eq(roleDefinitions.id, roleId))
    .limit(1)

  return toRoleSummary(updated)
}

export async function deleteRoleDefinition(input: {
  actorId: string
  roleId: string
}): Promise<{ id: string }> {
  const { actorId, roleId } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId, AdminRoleServiceError)

  const [target] = await db
    .select({
      id: roleDefinitions.id,
      name: roleDefinitions.name,
      isBuiltIn: roleDefinitions.isBuiltIn,
      level: roleDefinitions.level,
      isProjectLevel: roleDefinitions.isProjectLevel,
      permissions: roleDefinitions.permissions,
    })
    .from(roleDefinitions)
    .where(and(eq(roleDefinitions.id, roleId), eq(roleDefinitions.orgId, orgId)))
    .limit(1)

  if (!target) {
    throw new AdminRoleServiceError('Role not found.', 'ROLE_NOT_FOUND')
  }
  if (target.isBuiltIn) {
    throw new AdminRoleServiceError(
      'Built-in roles cannot be deleted.',
      'BUILT_IN_IMMUTABLE',
    )
  }
  assertCanEditRole(actorLevel, target.level)

  // BUG-223: users (any status) and project memberships still holding the role block the delete
  // (both foreign keys are ON DELETE RESTRICT), so say so instead of failing with a raw 500.
  await assertRoleNotInUse(roleId, target.name)
  // BUG-182/FU-1: the delete and its audit row, with what the role could do, commit together.
  try {
    await db.transaction(async (tx) => {
      await tx.delete(roleDefinitions).where(eq(roleDefinitions.id, roleId))
      await recordAudit(
        {
          orgId,
          entityType: 'role_definition',
          entityId: roleId,
          action: 'role.deleted',
          actorId,
          oldValue: {
            name: target.name,
            isProjectLevel: target.isProjectLevel,
            permissions: normalizeRolePermissions(target.permissions),
          },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    // A holder added between the check and the delete (MySQL errno 1451): same refusal.
    if (isForeignKeyRestrictError(err)) await assertRoleNotInUse(roleId, target.name, true)
    throw err
  }

  return { id: roleId }
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/** The org's API tokens, newest first (org admins). */
export async function listApiKeys(actorId: string): Promise<ApiKeySummary[]> {
  const { orgId } = await assertGlobalAdmin(actorId, AdminApiKeyServiceError)

  const rows = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.orgId, orgId))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))

  return toApiKeySummaries(rows)
}

/**
 * The target of a token: an active user of the actor's org (404 otherwise) whom the
 * actor may manage (403 ROLE_ABOVE_ACTOR: an Administrator can't act for a Super Admin).
 * An administrator target needs a strictly higher actor (BUG-270: a token acting as a
 * peer administrator is a takeover).
 */
async function assertApiKeyTarget(actor: { orgId: string; level: number }, userId: string): Promise<void> {
  const target = await getActorOrgAccess(userId)
  // The target's own org, not the org a Super Admin target may be working in (WI-109).
  if (!target || target.homeOrgId !== actor.orgId || !target.isActive) {
    throw new AdminApiKeyServiceError('User not found.', 'USER_NOT_FOUND')
  }
  assertCanManageUser(actor.level, target.level)
  assertOutranksAdminTarget(actor.level, target.level, {
    admin: 'Only a Super Admin can create an API token acting as an administrator.',
    superAdmin: "An API token can't be created acting as another Super Admin.",
  })
}

/**
 * WI-98 (R9): mint a token that acts as `userId`. Org admins only, for themselves or a
 * user they can manage (a Super Admin for anyone in the org). The raw token is in the
 * result once and stored nowhere: only its sha256 hash and a display prefix are kept,
 * and the audit row names the prefix, never the token.
 */
export async function createApiKey(input: CreateApiKeyInput): Promise<ApiKeySummary & { token: string }> {
  const { actorId, name } = input
  const actor = await assertGlobalAdmin(actorId, AdminApiKeyServiceError)
  if (input.userId !== actorId) await assertApiKeyTarget(actor, input.userId)
  const expiresAt = input.expiresAt ?? null
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    throw new AdminApiKeyServiceError('The expiry must be in the future.', 'INVALID_EXPIRY')
  }
  const scope = await resolveApiKeyScope(input.userId, input)

  const { raw, hash, prefix } = mintApiToken()
  const newId = createId()
  await db.transaction(async (tx) => {
    await tx.insert(apiKeys).values({
      id: newId,
      orgId: actor.orgId,
      name,
      userId: input.userId,
      tokenHash: hash,
      tokenPrefix: prefix,
      expiresAt,
      createdBy: actorId,
      access: scope.access,
      projectLimited: scope.projectIds !== null,
    })
    if (scope.projectIds) {
      await tx.insert(apiKeyProjects).values(scope.projectIds.map((projectId) => ({ apiKeyId: newId, projectId })))
    }
    await recordAudit(
      {
        orgId: actor.orgId,
        entityType: 'api_key',
        entityId: newId,
        action: 'api_key.created',
        actorId,
        newValue: {
          name,
          userId: input.userId,
          expiresAt: expiresAt?.toISOString() ?? null,
          tokenPrefix: prefix,
          access: scope.access,
          projectIds: scope.projectIds,
        },
      },
      tx,
    )
  })

  return { ...(await readApiKeySummary(newId)), token: raw }
}

/**
 * Revoke a token: an org admin who may manage the token's user, or the token's own
 * user. No hard delete; revoking twice is 409 API_KEY_REVOKED.
 */
export async function revokeApiKey(input: { actorId: string; keyId: string }): Promise<ApiKeySummary> {
  const { actorId, keyId } = input
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive) {
    throw new AdminApiKeyServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  const [row] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.orgId, actor.orgId)))
    .limit(1)
  if (!row) throw new AdminApiKeyServiceError('API key not found.', 'API_KEY_NOT_FOUND')

  if (row.userId !== actorId) {
    if (!isOrgAdminLevel(actor.level)) {
      throw new AdminApiKeyServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
    }
    const target = await getActorOrgAccess(row.userId)
    if (target) assertCanManageUser(actor.level, target.level)
  }
  return revokeApiKeyRow(row, actorId)
}

/**
 * The revoke itself, shared by Admin → API Keys and My Account (WI-110) so the two can't drift:
 * a conditional update on a live key, then the `api_key.revoked` audit row in the token's own org.
 * The caller has already found `row` and checked the actor may revoke it.
 */
async function revokeApiKeyRow(row: typeof apiKeys.$inferSelect, actorId: string): Promise<ApiKeySummary> {
  if (row.revokedAt) throw new AdminApiKeyServiceError('This API key is already revoked.', 'API_KEY_REVOKED')

  const now = new Date()
  await db.transaction(async (tx) => {
    // Only a live key: two revokes at once write one revoke and one audit row; the other is 409.
    const result = await tx
      .update(apiKeys)
      .set({ revokedAt: now, revokedBy: actorId })
      .where(and(eq(apiKeys.id, row.id), isNull(apiKeys.revokedAt)))
    const header = (Array.isArray(result) ? result[0] : result) as { affectedRows?: number } | undefined
    const changed = Number(header?.affectedRows ?? 0)
    if (changed !== 1) throw new AdminApiKeyServiceError('This API key is already revoked.', 'API_KEY_REVOKED')
    await recordAudit(
      {
        orgId: row.orgId,
        entityType: 'api_key',
        entityId: row.id,
        action: 'api_key.revoked',
        actorId,
        metadata: { name: row.name, userId: row.userId, tokenPrefix: row.tokenPrefix },
      },
      tx,
    )
  })

  return readApiKeySummary(row.id)
}

// ---------------------------------------------------------------------------
// Own API keys (WI-110: My Account)
// ---------------------------------------------------------------------------

/** At most this many active tokens (not revoked, not expired) act as one user, counted at create time. */
export const OWN_API_KEY_LIMIT = 10

const OWN_API_KEY_DENIED = "Your role can't create API keys. Ask your Testlane administrator."

/**
 * Every token that acts as the caller, newest first, whoever minted it (an admin may have made
 * one on Admin → API Keys). No permission needed: a user who lost Create own API keys still
 * sees and revokes theirs. Ownership is the scope, so no org filter.
 */
export async function listOwnApiKeys(actorId: string): Promise<ApiKeySummary[]> {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.userId, actorId))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))

  return toApiKeySummaries(rows)
}

/**
 * WI-110: mint a token that acts as the caller, and only the caller (there is no user id to pass).
 * Needs `apiKeys.create` on the org role; a project role never grants it. The row's org is the
 * caller's home org, not the org a Super Admin has switched to. At most OWN_API_KEY_LIMIT active
 * tokens act as one user: the count and insert run in one transaction that first locks the user's
 * row, so parallel creates can't pass together. The raw token is in the result once (WI-98's rules).
 */
export async function createOwnApiKey(input: {
  actorId: string
  name: string
  expiresAt?: Date | null
} & ApiKeyScopeInput): Promise<ApiKeySummary & { token: string }> {
  const { actorId, name } = input
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive) {
    throw new AdminApiKeyServiceError(OWN_API_KEY_DENIED, 'INSUFFICIENT_PERMISSIONS')
  }
  try {
    await assertOrgPermission(actorId, 'apiKeys', 'create')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      throw new AdminApiKeyServiceError(OWN_API_KEY_DENIED, 'INSUFFICIENT_PERMISSIONS')
    }
    throw err
  }
  const expiresAt = input.expiresAt ?? null
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    throw new AdminApiKeyServiceError('The expiry must be in the future.', 'INVALID_EXPIRY')
  }

  const scope = await resolveApiKeyScope(actorId, input)

  const orgId = actor.homeOrgId
  const { raw, hash, prefix } = mintApiToken()
  const newId = createId()
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${actorId} FOR UPDATE`)
    const now = new Date()
    const [{ active }] = await tx
      .select({ active: count() })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.userId, actorId),
          isNull(apiKeys.revokedAt),
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
        ),
      )
    if (Number(active) >= OWN_API_KEY_LIMIT) {
      throw new AdminApiKeyServiceError(
        `You already have ${OWN_API_KEY_LIMIT} active API keys. Revoke one to create another.`,
        'API_KEY_LIMIT',
      )
    }
    await tx.insert(apiKeys).values({
      id: newId,
      orgId,
      name,
      userId: actorId,
      tokenHash: hash,
      tokenPrefix: prefix,
      expiresAt,
      createdBy: actorId,
      access: scope.access,
      projectLimited: scope.projectIds !== null,
    })
    if (scope.projectIds) {
      await tx.insert(apiKeyProjects).values(scope.projectIds.map((projectId) => ({ apiKeyId: newId, projectId })))
    }
    await recordAudit(
      {
        orgId,
        entityType: 'api_key',
        entityId: newId,
        action: 'api_key.created',
        actorId,
        newValue: {
          name,
          userId: actorId,
          expiresAt: expiresAt?.toISOString() ?? null,
          tokenPrefix: prefix,
          access: scope.access,
          projectIds: scope.projectIds,
        },
      },
      tx,
    )
  })

  return { ...(await readApiKeySummary(newId)), token: raw }
}

/**
 * WI-110: revoke a token that acts as the caller. Any other id, including another user's real
 * token, is 404 (never 403: it mustn't confirm the key exists); there is no admin branch here.
 * Expired tokens can be revoked; an already revoked one is 409.
 */
export async function revokeOwnApiKey(input: { actorId: string; keyId: string }): Promise<ApiKeySummary> {
  const { actorId, keyId } = input
  const [row] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.userId, actorId)))
    .limit(1)
  if (!row) throw new AdminApiKeyServiceError('API key not found.', 'API_KEY_NOT_FOUND')

  return revokeApiKeyRow(row, actorId)
}
