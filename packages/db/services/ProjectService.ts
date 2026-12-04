/**
 * ProjectService.ts
 * Testlane — Service layer
 *
 * Project listing/creation and project-role assignment. Reuses
 * `assertMinProjectRole()` from `../src/rbac/assert-min-role` directly —
 * role hierarchy math is not reimplemented here.
 */

import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import { projectRoles, projects, roleDefinitions, users } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import {
  assertPermission,
  getActorOrgAccess,
  getEffectivePermissions,
  getEffectiveProjectLevel,
  isOrgAdminLevel,
  projectRoleWins,
} from '../src/rbac/assert-min-role'
import {
  assertCanGrantPermissions,
  assertCanGrantRole,
  assertCanManageUser,
  RoleAboveActorError,
} from '../src/rbac/assert-role-ceiling'
import { TOKEN_ROLE_CEILING_LEVEL, normalizeRolePermissions, type RolePermissions } from '../src/rbac/permissions'
import { lookupBuiltinRoleDefinitionId } from '../src/rbac/lookup-builtin-role'
import { listAccessibleProjectIds } from '../src/rbac/accessible-projects'
import { invalidateRbac } from '../src/rbac/request-scope'
import { createId } from '../src/utils/id'
import { avatarUrlFor } from '../src/storage/avatar-keys'
import {
  assertImportWrite,
  externalRefAuditMetadata,
  isDuplicateKeyOn,
  readExternalRef,
  type ExistingFlag,
  type ExternalRef,
} from '../src/import/import-fields'
import { pickAuditOldValue, recordAudit } from './AuditService'
import { assignFieldsToNewProject } from './CustomFieldService'
import {
  buildDefectIntakeAddress,
  generateDefectIntakeToken,
  resolveReplyDomain,
} from './EmailService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProjectSummary {
  id: string
  slug: string
  name: string
  description: string | null
  status: string
  /** Project-scoped policy overrides (mvp-completion task-03). */
  settings?: Record<string, string> | null
  /** WI-90: the importer's source id; null for a project not created by an import. */
  externalSource: string | null
  externalId: string | null
  /** WI-90: true for a project an import created (the import delete, WI-91, relies on it). */
  createdByImport: boolean
}

export interface CreateProjectInput {
  actorId: string
  /** Optional (WI-109): absent means the actor's effective org; present must equal it. */
  orgId?: string
  slug: string
  name: string
  description?: string
  /** WI-90: import-only; needs the import permission. */
  externalSource?: string
  externalId?: string
}

export interface AssignProjectRoleInput {
  /** The request came with an API token: the token role ceiling applies to the granted role. */
  viaApiToken?: boolean
  actorId: string
  projectId: string
  userId: string
  roleDefinitionId: string
}

export interface ProjectMemberSummary {
  id: string
  name: string
  email: string
  role: string
  isActive: boolean
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ProjectServiceErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'DUPLICATE_SLUG'
  | 'PROJECT_NOT_FOUND'
  | 'ROLE_NOT_FOUND'
  | 'USER_NOT_FOUND'
  | 'DEFECT_INTAKE_UNAVAILABLE'
  | 'TOKEN_ROLE_CEILING'
  | 'LAST_PROJECT_MANAGER'
  | 'PROJECT_NOT_ACTIVE'

export class ProjectServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ProjectServiceErrorCode,
  ) {
    super(message)
    this.name = 'ProjectServiceError'
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const PROJECT_SUMMARY_COLUMNS = {
  id: projects.id,
  slug: projects.slug,
  name: projects.name,
  description: projects.description,
  status: projects.status,
  settings: projects.settings,
  externalSource: projects.externalSource,
  externalId: projects.externalId,
  createdByImport: projects.createdByImport,
} as const

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

/**
 * BUG-321: a taken key says which kind of project holds it, since an archived or deleting project
 * appears in no list the user is looking at. Read with the plain `db`, after the failed write.
 * BUG-420: with `revealStatus: false` the plain message is given whatever holds the key, for a caller who
 * can't see archived projects (clone, for anyone but an organisation admin).
 * The code stays DUPLICATE_SLUG (409): the importer keys on it.
 */
export async function duplicateSlugMessage(
  orgId: string,
  slug: string,
  options: { revealStatus: boolean },
): Promise<string> {
  const key = slug.toUpperCase()
  const plain = `A project with the key ${key} already exists.`
  if (!options.revealStatus) return plain
  const [holder] = await db
    .select({ status: projects.status })
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.slug, slug)))
    .limit(1)
  switch (holder?.status) {
    case 'archived':
      return `The key ${key} belongs to an archived project. An Administrator can restore it from Admin › Projects (Archived), or choose another key.`
    case 'deleting':
      return `The key ${key} belongs to a project that is being deleted. Choose another key, or try again when the delete has finished.`
    default:
      // 'active', or the holder went between the write and this read.
      return plain
  }
}

async function duplicateSlugError(
  orgId: string,
  slug: string,
  options: { revealStatus: boolean },
): Promise<ProjectServiceError> {
  return new ProjectServiceError(await duplicateSlugMessage(orgId, slug, options), 'DUPLICATE_SLUG')
}

async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new ProjectServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }

  return { orgId: actor.orgId }
}

// ---------------------------------------------------------------------------
// Service functions
// ---------------------------------------------------------------------------

/**
 * super_admin/admin (org role_definitions.level <= 1) see every active project in the org.
 * Everyone else sees only projects they hold a `project_roles` row for.
 *
 * Note: `ProjectSwitcher.tsx` still reads a static/local project list today —
 * wiring it to this function is deferred to a later phase, once there's more
 * than one backend-wired module to switch between meaningfully.
 */
export async function listProjects(actorId: string, filter?: { externalRef?: ExternalRef }): Promise<ProjectSummary[]> {
  let ids: string[]
  try {
    ids = await listAccessibleProjectIds(actorId)
  } catch {
    throw new ProjectServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  if (ids.length === 0) return []
  const ref = filter?.externalRef
  return db
    .select(PROJECT_SUMMARY_COLUMNS)
    .from(projects)
    .where(
      ref
        ? and(inArray(projects.id, ids), eq(projects.externalSource, ref.externalSource), eq(projects.externalId, ref.externalId))
        : inArray(projects.id, ids),
    )
}

/**
 * WI-90: the org's project with this external ID, or undefined. WI-102: a match that
 * isn't active (archived, or being deleted) is refused, never handed back for the
 * importer to resume into a project nobody can reach.
 */
async function findProjectByExternalRef(orgId: string, ref: ExternalRef): Promise<ProjectSummary | undefined> {
  const [row] = await db
    .select(PROJECT_SUMMARY_COLUMNS)
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.externalSource, ref.externalSource), eq(projects.externalId, ref.externalId)))
    .limit(1)
  if (row && row.status !== 'active') {
    throw new ProjectServiceError(
      'A project with this external ID exists but is archived or being deleted; restore it or wait for the delete to finish.',
      'PROJECT_NOT_ACTIVE',
    )
  }
  return row
}

/**
 * Users with a `project_roles` row for this project — the candidate pool for
 * run-level assignment (Task 9 extension) and any other "assign to a project
 * member" picker. viewer+ may list (assigning is a separate, higher-gated
 * write elsewhere); this endpoint is read-only.
 */
export async function listProjectMembers(
  actorId: string,
  projectId: string,
  options?: { includeInactive?: boolean },
): Promise<ProjectMemberSummary[]> {
  await assertPermission(actorId, projectId, 'projects', 'view')

  const conditions = [eq(projectRoles.projectId, projectId)]
  if (!options?.includeInactive) {
    conditions.push(eq(users.isActive, true))
  }

  return db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: roleDefinitions.name,
      isActive: users.isActive,
    })
    .from(projectRoles)
    .innerJoin(users, eq(users.id, projectRoles.userId))
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, projectRoles.roleDefinitionId))
    .where(and(...conditions))
    .orderBy(users.name)
}

export async function createProject(input: CreateProjectInput): Promise<ProjectSummary & ExistingFlag> {
  const { actorId, slug, name, description } = input
  const actor = await assertGlobalAdmin(actorId)
  // WI-109: the org is the actor's effective org; a body orgId must match it.
  const orgId = actor.orgId
  if (input.orgId !== undefined && input.orgId !== orgId) {
    throw new ProjectServiceError(
      'Insufficient permissions for this organisation.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  // WI-90: a create re-sent with the same external ID returns the project it made (the pair wins over the slug).
  const ref = readExternalRef(input)
  if (ref) {
    await assertImportWrite(actorId)
    const found = await findProjectByExternalRef(orgId, ref)
    if (found) return { ...found, existing: true }
  }

  const newProjectId = createId()
  const creator = await loadMemberIdentity(actorId)

  try {
    await db.transaction(async (tx) => {
      const adminRoleId = await lookupBuiltinRoleDefinitionId(orgId, 'Administrator')
      await tx.insert(projects).values({
        id: newProjectId,
        orgId,
        slug,
        name,
        description: description ?? null,
        status: 'active',
        createdBy: actorId,
        ...(ref ? { ...ref, createdByImport: true } : {}),
      })
      await tx.insert(projectRoles).values({
        id: createId(),
        projectId: newProjectId,
        userId: actorId,
        roleDefinitionId: adminRoleId,
        grantedBy: actorId,
      })
      await assignFieldsToNewProject(tx, { orgId, projectId: newProjectId })
      await recordAudit(
        {
          orgId,
          projectId: newProjectId,
          entityType: 'project',
          entityId: newProjectId,
          action: 'project.created',
          actorId,
          newValue: ref ? { slug, name, createdByImport: true } : { slug, name },
          ...(ref ? { metadata: externalRefAuditMetadata(undefined, ref) } : {}),
        },
        tx,
      )
      // BUG-182/FU-1: the creator's Administrator grant is in the trail like any other grant.
      await recordAudit(
        {
          orgId,
          projectId: newProjectId,
          entityType: 'project_member',
          entityId: actorId,
          action: 'project_member.added',
          actorId,
          oldValue: null,
          newValue: { roleDefinitionId: adminRoleId, roleName: 'Administrator' },
          metadata: creator,
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (ref && isDuplicateKeyOn(err, 'project_org_external_unique')) {
      const found = await findProjectByExternalRef(orgId, ref)
      if (found) return { ...found, existing: true }
    }
    if (isDuplicateKeyError(err)) {
      throw await duplicateSlugError(orgId, slug, { revealStatus: true })
    }
    throw err
  }

  const [row] = await db
    .select(PROJECT_SUMMARY_COLUMNS)
    .from(projects)
    .where(eq(projects.id, newProjectId))
    .limit(1)

  return row
}

export async function assignProjectRole(input: AssignProjectRoleInput): Promise<void> {
  const { actorId, projectId, userId, roleDefinitionId } = input

  await assertPermission(actorId, projectId, 'projects', 'edit')

  const [project] = await db
    .select({ id: projects.id, orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)

  if (!project) {
    throw new ProjectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }

  const [role] = await db
    .select({
      id: roleDefinitions.id,
      orgId: roleDefinitions.orgId,
      name: roleDefinitions.name,
      level: roleDefinitions.level,
      permissions: roleDefinitions.permissions,
    })
    .from(roleDefinitions)
    .where(eq(roleDefinitions.id, roleDefinitionId))
    .limit(1)

  if (!role || role.orgId !== project.orgId) {
    throw new ProjectServiceError('Role not found.', 'ROLE_NOT_FOUND')
  }
  // Same ceiling as user creation: a token grants at most Project Administrator.
  if (input.viaApiToken && role.level < TOKEN_ROLE_CEILING_LEVEL) {
    throw new ProjectServiceError(
      'An API token can grant project roles only at Project Administrator level or below; use a signed-in browser session for Administrator or Super Admin.',
      'TOKEN_ROLE_CEILING',
    )
  }

  const actorLevel = await getEffectiveProjectLevel(actorId, projectId)
  if (actorLevel === null) {
    throw new ProjectServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  assertCanGrantRole(actorLevel, role.level)
  // BUG-161/FU-2: a custom role sits at level 3 whatever it holds, so also refuse granting any
  // permission the actor doesn't hold on this project (Super Admins exempt).
  const actorPermissions = await getEffectivePermissions(actorId, projectId)
  if (!actorPermissions) {
    throw new ProjectServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  assertCanGrantPermissions(actorLevel, actorPermissions, normalizeRolePermissions(role.permissions))

  const target = await getActorOrgAccess(userId)
  // BUG-251: only a user of the project's org, or a Super Admin (who works in any org), can be a member.
  if (!target || (!target.isSuperAdmin && target.homeOrgId !== project.orgId)) {
    throw new ProjectServiceError('User not found.', 'USER_NOT_FOUND')
  }
  const targetLevel = (await getEffectiveProjectLevel(userId, projectId)) ?? target.level
  assertCanManageUser(actorLevel, targetLevel)

  // WI-126: a non-admin doesn't leave the project without a manager. Fast refusal; the count
  // inside the transaction decides (BUG-267).
  if (!(await isOrgAdminActor(actorId))) {
    await assertKeepsAManager(db, projectId, {
      userId,
      role: { level: role.level, permissions: normalizeRolePermissions(role.permissions) },
    })
  }

  const member = await loadMemberIdentity(userId)

  // BUG-182: the grant and its audit row commit together. Re-assigning the same role writes nothing.
  const changed = await db.transaction(async (tx) => {
    // BUG-267: every member write on the project queues here, so the count below sees the last one's result.
    await lockProject(tx, projectId)
    // BUG-161/FU-3: the checks above were the fast refusal; these decide, on the roles as committed.
    const rights = await loadGrantRights(tx, actorId, projectId, roleDefinitionId)
    assertCanGrantRole(rights.actorLevel, rights.role.level)
    assertCanGrantPermissions(rights.actorLevel, rights.actorPermissions, rights.role.permissions)
    const previous = await loadMembership(tx, projectId, userId)
    if (previous?.roleDefinitionId === roleDefinitionId) return false
    if (!rights.actorIsOrgAdmin) await assertKeepsAManager(tx, projectId, { userId, role: rights.role })
    await tx
      .insert(projectRoles)
      .values({
        id: createId(),
        projectId,
        userId,
        roleDefinitionId,
        grantedBy: actorId,
      })
      .onDuplicateKeyUpdate({ set: { roleDefinitionId, grantedBy: actorId } })
    await recordAudit(
      {
        orgId: project.orgId,
        projectId,
        entityType: 'project_member',
        entityId: userId,
        action: previous ? 'project_member.role_changed' : 'project_member.added',
        actorId,
        oldValue: previous,
        newValue: { roleDefinitionId, roleName: role.name },
        metadata: member,
      },
      tx,
    )
    return true
  })

  if (changed) invalidateRbac(userId, projectId)
}

/** The user's current role on the project, for the audit row's old value (BUG-182). */
async function loadMembership(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
  userId: string,
): Promise<{ roleDefinitionId: string; roleName: string } | null> {
  const [row] = await tx
    .select({ roleDefinitionId: projectRoles.roleDefinitionId, roleName: roleDefinitions.name })
    .from(projectRoles)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, projectRoles.roleDefinitionId))
    .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.userId, userId)))
    .limit(1)
  return row ?? null
}

/** Name and email, so the audit entry still reads well after the user is deactivated (BUG-182). */
export async function loadMemberIdentity(userId: string): Promise<{ userName: string; userEmail: string }> {
  const [row] = await db
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return { userName: row?.name ?? '', userEmail: row?.email ?? '' }
}

export async function unassignProjectRole(input: {
  actorId: string
  projectId: string
  userId: string
}): Promise<void> {
  const { actorId, projectId, userId } = input
  await assertPermission(actorId, projectId, 'projects', 'edit')

  const actorLevel = await getEffectiveProjectLevel(actorId, projectId)
  if (actorLevel === null) {
    throw new ProjectServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  const target = await getActorOrgAccess(userId)
  if (!target) {
    throw new ProjectServiceError('User not found.', 'USER_NOT_FOUND')
  }
  const targetLevel = (await getEffectiveProjectLevel(userId, projectId)) ?? target.level
  assertCanManageUser(actorLevel, targetLevel)

  // WI-126: a non-admin doesn't leave the project without a manager. Fast refusal; the count
  // inside the transaction decides (BUG-267).
  const actorIsOrgAdmin = await isOrgAdminActor(actorId)
  const change: MemberChange = { userId, role: null }
  if (!actorIsOrgAdmin) await assertKeepsAManager(db, projectId, change)

  const member = await loadMemberIdentity(userId)

  // BUG-182: the removal and its audit row commit together. A user with no role writes nothing.
  const removed = await db.transaction(async (tx) => {
    // BUG-267: every member write on the project queues here, so the count below sees the last one's result.
    const project = await lockProject(tx, projectId)
    const previous = await loadMembership(tx, projectId, userId)
    if (!previous) return false
    if (!actorIsOrgAdmin) await assertKeepsAManager(tx, projectId, change)
    await tx
      .delete(projectRoles)
      .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.userId, userId)))
    await recordAudit(
      {
        orgId: project.orgId,
        projectId,
        entityType: 'project_member',
        entityId: userId,
        action: 'project_member.removed',
        actorId,
        oldValue: previous,
        newValue: null,
        metadata: member,
      },
      tx,
    )
    return true
  })

  if (removed) invalidateRbac(userId, projectId)
}

// ---------------------------------------------------------------------------
// Members for Project Administrators (WI-126)
// ---------------------------------------------------------------------------

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A project role as the last-manager count weighs it. */
interface WeighedRole {
  level: number
  permissions: RolePermissions
}

/** A member with both their roles, for the last-manager count (BUG-267). */
interface RosterMember {
  userId: string
  isActive: boolean
  orgRole: WeighedRole
  /** Null for a user who isn't a member yet. */
  projectRole: WeighedRole | null
}

/** The write being checked: the user's new project role, or null for a removal. */
interface MemberChange {
  userId: string
  role: WeighedRole | null
}

const rosterOrgRole = alias(roleDefinitions, 'roster_org_role')
const rosterProjectRole = alias(roleDefinitions, 'roster_project_role')

/**
 * BUG-267: the first statement of every member write's transaction. Locks the project row, so
 * writes on one project run one after another and each counts managers after the last commit.
 */
async function lockProject(tx: DbOrTx, projectId: string): Promise<{ orgId: string }> {
  const [row] = await tx
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('update')
  if (!row) throw new ProjectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  return row
}

/** Every member of the project with both roles' levels and permissions, in one read on `client`. */
async function loadProjectRoster(client: DbOrTx, projectId: string): Promise<RosterMember[]> {
  const rows = await client
    .select({
      userId: projectRoles.userId,
      isActive: users.isActive,
      orgLevel: rosterOrgRole.level,
      orgPermissions: rosterOrgRole.permissions,
      projectLevel: rosterProjectRole.level,
      projectPermissions: rosterProjectRole.permissions,
    })
    .from(projectRoles)
    .innerJoin(users, eq(users.id, projectRoles.userId))
    .innerJoin(rosterOrgRole, eq(rosterOrgRole.id, users.roleDefinitionId))
    .innerJoin(rosterProjectRole, eq(rosterProjectRole.id, projectRoles.roleDefinitionId))
    .where(eq(projectRoles.projectId, projectId))
  return rows.map((row) => ({
    userId: row.userId,
    isActive: row.isActive,
    orgRole: { level: row.orgLevel, permissions: normalizeRolePermissions(row.orgPermissions) },
    projectRole: { level: row.projectLevel, permissions: normalizeRolePermissions(row.projectPermissions) },
  }))
}

/** A user who isn't on the roster, with their org role only. */
async function loadNonMember(client: DbOrTx, userId: string): Promise<RosterMember | null> {
  const [row] = await client
    .select({ isActive: users.isActive, level: rosterOrgRole.level, permissions: rosterOrgRole.permissions })
    .from(users)
    .innerJoin(rosterOrgRole, eq(rosterOrgRole.id, users.roleDefinitionId))
    .where(eq(users.id, userId))
    .limit(1)
  if (!row) return null
  return {
    userId,
    isActive: row.isActive,
    orgRole: { level: row.level, permissions: normalizeRolePermissions(row.permissions) },
    projectRole: null,
  }
}

/**
 * Edit projects with this project role (or none), by `queryActorAccess`'s winner rule. With no
 * project role only an org admin reaches the project.
 */
function editsProject(orgRole: WeighedRole, projectRole: WeighedRole | null): boolean {
  if (!projectRole) return isOrgAdminLevel(orgRole.level) && orgRole.permissions['projects.edit'] === true
  const winner = projectRoleWins(orgRole.level, projectRole.level) ? projectRole : orgRole
  return winner.permissions['projects.edit'] === true
}

/**
 * WI-126 and BUG-267: how many active members who are not org admins will have Edit projects
 * after `change`. Org admins reach every project without a role, so they don't count.
 */
function countManagersAfter(roster: RosterMember[], change: MemberChange): number {
  let managers = 0
  for (const member of roster) {
    if (!member.isActive || isOrgAdminLevel(member.orgRole.level)) continue
    const projectRole = member.userId === change.userId ? change.role : member.projectRole
    if (editsProject(member.orgRole, projectRole)) managers += 1
  }
  return managers
}

const LAST_PROJECT_MANAGER_MESSAGE =
  "You're the only member who can manage this project. Give someone else a role that can edit the project first."

/**
 * Refuse a write by a non-admin that leaves the project with no manager. Inside a member write's
 * transaction `client` is its `tx`, read after `lockProject`; never the RBAC cache (BUG-267).
 */
async function assertKeepsAManager(client: DbOrTx, projectId: string, change: MemberChange): Promise<void> {
  const roster = await loadProjectRoster(client, projectId)
  if (change.role && !roster.some((member) => member.userId === change.userId)) {
    const joining = await loadNonMember(client, change.userId)
    if (joining) roster.push(joining)
  }
  if (countManagersAfter(roster, change) === 0) {
    throw new ProjectServiceError(LAST_PROJECT_MANAGER_MESSAGE, 'LAST_PROJECT_MANAGER')
  }
}

/**
 * BUG-161/FU-3: the actor's grant rights on the project and the role being granted, as committed.
 * Runs in a grant's transaction right after `lockProject`. The actor's `users` row and the role
 * definitions are locking reads, so a concurrent edit of those roles waits for the grant (or the
 * grant for it) and the checks see the latest committed rows. Never the RBAC cache.
 */
async function loadGrantRights(
  tx: DbOrTx,
  actorId: string,
  projectId: string,
  roleDefinitionId: string,
): Promise<{ actorLevel: number; actorPermissions: RolePermissions; actorIsOrgAdmin: boolean; role: WeighedRole }> {
  const noAccess = () => new ProjectServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  const [actor] = await tx
    .select({ isActive: users.isActive, roleDefinitionId: users.roleDefinitionId })
    .from(users)
    .where(eq(users.id, actorId))
    .for('share')
  if (!actor?.isActive) throw noAccess()
  // A plain read: lockProject already queues every member write on the project.
  const [membership] = await tx
    .select({ roleDefinitionId: projectRoles.roleDefinitionId })
    .from(projectRoles)
    .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.userId, actorId)))
    .limit(1)
  const ids = [...new Set([actor.roleDefinitionId, membership?.roleDefinitionId ?? actor.roleDefinitionId, roleDefinitionId])]
  // One statement, in id order, so two grants lock the same rows in the same order.
  const rows = await tx
    .select({ id: roleDefinitions.id, level: roleDefinitions.level, permissions: roleDefinitions.permissions })
    .from(roleDefinitions)
    .where(inArray(roleDefinitions.id, ids))
    .orderBy(asc(roleDefinitions.id))
    .for('share')
  const byId = new Map(
    rows.map((row) => [row.id, { level: row.level, permissions: normalizeRolePermissions(row.permissions) }]),
  )
  const role = byId.get(roleDefinitionId)
  if (!role) throw new ProjectServiceError('Role not found.', 'ROLE_NOT_FOUND')
  const orgRole = byId.get(actor.roleDefinitionId)
  const projectRole = membership ? (byId.get(membership.roleDefinitionId) ?? null) : null
  // queryActorAccess's rule: members and org admins reach the project; the winning role's permissions apply.
  if (!orgRole || (!projectRole && !isOrgAdminLevel(orgRole.level))) throw noAccess()
  const winner = projectRole && projectRoleWins(orgRole.level, projectRole.level) ? projectRole : orgRole
  // BUG-309: the pre-check's Edit projects, again on the committed roles (a parallel demotion refuses the grant).
  if (winner.permissions['projects.edit'] !== true) throw noAccess()
  return {
    actorLevel: Math.min(orgRole.level, projectRole?.level ?? Number.POSITIVE_INFINITY),
    actorPermissions: winner.permissions,
    actorIsOrgAdmin: isOrgAdminLevel(orgRole.level),
    role,
  }
}

/** Org admins are exempt from the last-manager guard (WI-126). */
async function isOrgAdminActor(actorId: string): Promise<boolean> {
  const actor = await getActorOrgAccess(actorId)
  return actor !== null && isOrgAdminLevel(actor.level)
}

/** The project's org, after the Edit projects check every member read and write starts with. */
async function loadManagedProject(actorId: string, projectId: string): Promise<{ orgId: string; actorLevel: number }> {
  await assertPermission(actorId, projectId, 'projects', 'edit')
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) throw new ProjectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  const actorLevel = await getEffectiveProjectLevel(actorId, projectId)
  if (actorLevel === null) {
    throw new ProjectServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  return { orgId: project.orgId, actorLevel }
}

export interface ManagedProjectMember {
  id: string
  name: string
  email: string
  isActive: boolean
  roleDefinitionId: string
  roleName: string
  orgRoleName: string
  /** WI-119: where to fetch the member's profile photo; null = initials. */
  avatarUrl: string | null
  isSelf: boolean
  /** The `assertCanManageUser` rule: the member's effective level here is at or below the actor's. */
  manageable: boolean
}

export interface AssignableProjectRole {
  id: string
  name: string
  level: number
  isBuiltIn: boolean
  /** The role's permissions include Edit projects. */
  canManageProject: boolean
  /** The actor would still have Edit projects with this as their own project role (BUG-267). */
  keepsActorManaging: boolean
}

export interface ProjectMembersForManagement {
  members: ManagedProjectMember[]
  assignableRoles: AssignableProjectRole[]
  /** The last-manager guard would refuse the actor removing themselves. */
  actorIsLastManager: boolean
}

/**
 * WI-126: the project's members with what the actor may change, and the roles the actor may give
 * there, for the Members tab on Project settings. Edit projects on the project, as the writes.
 */
export async function listProjectMembersForManagement(input: {
  actorId: string
  projectId: string
  viaApiToken?: boolean
}): Promise<ProjectMembersForManagement> {
  const { actorId, projectId } = input
  const { orgId, actorLevel } = await loadManagedProject(actorId, projectId)
  const actorPermissions = await getEffectivePermissions(actorId, projectId)
  if (!actorPermissions) {
    throw new ProjectServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }

  const projectRole = alias(roleDefinitions, 'member_project_role')
  const orgRole = alias(roleDefinitions, 'member_org_role')
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      isActive: users.isActive,
      roleDefinitionId: projectRoles.roleDefinitionId,
      roleName: projectRole.name,
      orgRoleName: orgRole.name,
      effectiveLevel: sql<number>`LEAST(${orgRole.level}, ${projectRole.level})`.mapWith(Number),
      avatarKey: users.avatarKey,
    })
    .from(projectRoles)
    .innerJoin(users, eq(users.id, projectRoles.userId))
    .innerJoin(projectRole, eq(projectRole.id, projectRoles.roleDefinitionId))
    .innerJoin(orgRole, eq(orgRole.id, users.roleDefinitionId))
    .where(eq(projectRoles.projectId, projectId))
    .orderBy(asc(users.name), asc(users.id))

  const members = rows.map(({ effectiveLevel, avatarKey, ...row }) => ({
    ...row,
    avatarUrl: avatarUrlFor(row.id, avatarKey),
    isSelf: row.id === actorId,
    manageable: effectiveLevel >= actorLevel,
  }))

  const roles = await db
    .select({
      id: roleDefinitions.id,
      name: roleDefinitions.name,
      level: roleDefinitions.level,
      isBuiltIn: roleDefinitions.isBuiltIn,
      permissions: roleDefinitions.permissions,
    })
    .from(roleDefinitions)
    .where(eq(roleDefinitions.orgId, orgId))
  const roster = await loadProjectRoster(db, projectId)
  const actor = roster.find((member) => member.userId === actorId) ?? (await loadNonMember(db, actorId))
  const assignableRoles: AssignableProjectRole[] = []
  for (const role of roles) {
    if (input.viaApiToken && role.level < TOKEN_ROLE_CEILING_LEVEL) continue
    const permissions = normalizeRolePermissions(role.permissions)
    try {
      // The same checks as assignProjectRole; a refusal leaves the role out.
      assertCanGrantRole(actorLevel, role.level)
      assertCanGrantPermissions(actorLevel, actorPermissions, permissions)
    } catch (err) {
      if (err instanceof RoleAboveActorError) continue
      throw err
    }
    assignableRoles.push({
      id: role.id,
      name: role.name,
      level: role.level,
      isBuiltIn: Boolean(role.isBuiltIn),
      canManageProject: permissions['projects.edit'] === true,
      keepsActorManaging: actor !== null && editsProject(actor.orgRole, { level: role.level, permissions }),
    })
  }
  // Built-in first by level, then custom by name.
  assignableRoles.sort((a, b) =>
    a.isBuiltIn !== b.isBuiltIn ? (a.isBuiltIn ? -1 : 1) : a.isBuiltIn ? a.level - b.level : a.name.localeCompare(b.name),
  )

  // Removing themselves would be refused (the guard's own count, on the same roster).
  const actorIsLastManager =
    actor !== null &&
    !isOrgAdminLevel(actor.orgRole.level) &&
    countManagersAfter(roster, { userId: actorId, role: null }) === 0

  return { members, assignableRoles, actorIsLastManager }
}

/**
 * WI-126: users the actor could add to the project: active, in the project's org, not already
 * members, at or below the actor's level, matching `q` in name or email. Name and email only.
 */
export async function searchProjectMemberCandidates(input: {
  actorId: string
  projectId: string
  q: string
  limit: number
}): Promise<Array<{ id: string; name: string; email: string }>> {
  const { actorId, projectId } = input
  const { orgId, actorLevel } = await loadManagedProject(actorId, projectId)

  const orgRole = alias(roleDefinitions, 'candidate_org_role')
  const conditions = [
    eq(users.orgId, orgId),
    eq(users.isActive, true),
    sql`${orgRole.level} >= ${actorLevel}`,
    sql`NOT EXISTS (SELECT 1 FROM ${projectRoles} WHERE ${projectRoles.projectId} = ${projectId} AND ${projectRoles.userId} = ${users.id})`,
  ]
  const q = input.q.trim()
  if (q.length > 0) {
    // `\ % _` taken literally, case-insensitive (caseKeywordCondition's rule).
    const like = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`.toLowerCase()
    conditions.push(sql`(LOWER(${users.name}) LIKE ${like} OR LOWER(${users.email}) LIKE ${like})`)
  }
  return db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .innerJoin(orgRole, eq(orgRole.id, users.roleDefinitionId))
    .where(and(...conditions))
    .orderBy(asc(users.name), asc(users.id))
    .limit(input.limit)
}

/**
 * Persist project-scoped policy settings (mvp-completion task-03).
 * Identity fields (slug/name/description) are updated via `renameProject`, not here.
 * BUG-351: the keys sent are merged over the stored ones (keys not sent are kept, stored keys outside today's
 * four too); `inherit` clears an override. Nothing sent, or nothing changed, writes nothing and records no audit
 * row. The read and the write run under a lock on the project row, so two saves of different keys both land.
 */
export async function updateProjectSettings(input: {
  actorId: string
  projectId: string
  settings: Record<string, string>
}): Promise<ProjectSummary> {
  const { actorId, projectId, settings } = input
  await assertPermission(actorId, projectId, 'projects', 'edit')

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: projects.id, orgId: projects.orgId, settings: projects.settings })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update')
    if (!existing) {
      throw new ProjectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
    }

    const stored: Record<string, string> = existing.settings ?? {}
    const merged: Record<string, string> = { ...stored, ...settings }
    if (isDeepStrictEqual(merged, stored)) return

    await tx.update(projects).set({ settings: merged }).where(eq(projects.id, projectId))

    await recordAudit(
      {
        orgId: existing.orgId,
        projectId,
        entityType: 'project',
        entityId: projectId,
        action: 'project.updated',
        actorId,
        oldValue: { settings: existing.settings ?? null },
        newValue: { settings: merged },
      },
      tx,
    )
  })

  const [row] = await db
    .select(PROJECT_SUMMARY_COLUMNS)
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  return row
}

/**
 * Mail Phase 4c — return `defect+<token>@domain` for a project, minting the
 * opaque token on first access. Lazy (no backfill) so archived/unused projects
 * never allocate a token. Requires project admin+ (same gate as settings write).
 */
export async function ensureProjectDefectIntakeAddress(input: {
  actorId: string
  projectId: string
}): Promise<{ address: string; token: string; minted: boolean }> {
  const { actorId, projectId } = input
  await assertPermission(actorId, projectId, 'projects', 'edit')

  const domain = resolveReplyDomain()
  if (!domain) {
    throw new ProjectServiceError(
      'Defect intake domain is not configured (MAIL_REPLY_DOMAIN / MAIL_REPLY_TO / MAIL_FROM).',
      'DEFECT_INTAKE_UNAVAILABLE',
    )
  }

  const [existing] = await db
    .select({
      id: projects.id,
      defectIntakeToken: projects.defectIntakeToken,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!existing) {
    throw new ProjectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }

  if (existing.defectIntakeToken) {
    return {
      address: buildDefectIntakeAddress(existing.defectIntakeToken, domain),
      token: existing.defectIntakeToken,
      minted: false,
    }
  }

  // Retry on unique collision (astronomically rare with 18-byte tokens).
  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generateDefectIntakeToken()
    try {
      await db
        .update(projects)
        .set({ defectIntakeToken: token })
        .where(and(eq(projects.id, projectId), isNull(projects.defectIntakeToken)))
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        logger.warn('[ProjectService] defect intake token collision; retrying', {
          projectId,
          attempt,
        })
        continue
      }
      throw err
    }

    const [again] = await db
      .select({ defectIntakeToken: projects.defectIntakeToken })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)

    if (again?.defectIntakeToken) {
      return {
        address: buildDefectIntakeAddress(again.defectIntakeToken, domain),
        token: again.defectIntakeToken,
        minted: again.defectIntakeToken === token,
      }
    }
  }

  throw new ProjectServiceError(
    'Could not mint a defect intake token.',
    'DEFECT_INTAKE_UNAVAILABLE',
  )
}

/**
 * Update project identity (slug/name/description). Requires project `admin` (or
 * higher) — renaming the URL key is an administrative act, not a contributor one.
 * Global create uses assertGlobalAdmin because it allocates a new org-wide slug;
 * this path is scoped to an existing project membership, matching settings.
 */
export async function renameProject(input: {
  actorId: string
  projectId: string
  slug: string
  name: string
  description?: string | null
}): Promise<ProjectSummary> {
  const { actorId, projectId, slug, name, description } = input
  await assertPermission(actorId, projectId, 'projects', 'edit')

  const [existing] = await db
    .select({
      id: projects.id,
      orgId: projects.orgId,
      slug: projects.slug,
      name: projects.name,
      description: projects.description,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!existing) {
    throw new ProjectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }

  try {
    await db
      .update(projects)
      .set({
        slug,
        name,
        description: description === undefined ? existing.description : description,
      })
      .where(eq(projects.id, projectId))
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      throw await duplicateSlugError(existing.orgId, slug, { revealStatus: true })
    }
    throw err
  }

  await recordAudit({
    orgId: existing.orgId,
    projectId,
    entityType: 'project',
    entityId: projectId,
    action: 'project.renamed',
    actorId,
    oldValue: { slug: existing.slug, name: existing.name, description: existing.description },
    newValue: {
      slug,
      name,
      description: description === undefined ? existing.description : description,
    },
  })

  const [row] = await db
    .select(PROJECT_SUMMARY_COLUMNS)
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)

  return row
}
