/**
 * UserService.ts
 * Testlane — Service layer
 *
 * User listing/creation/update, gated at org-admin level
 * (`role_definitions.level` <= 1). There is no per-project scope for a
 * user list — that's ProjectService's concern (project_roles) — so the
 * permission check here is a small local helper, not `assertMinProjectRole()`.
 */

import bcryptjs from 'bcryptjs'
import { and, eq, inArray, isNull, ne, notInArray, sql, type SQL } from 'drizzle-orm'
import {
  authTokens,
  emailChangeRequests,
  organisations,
  projectRoles,
  projects,
  roleDefinitions,
  runAssignees,
  testCases,
  testRunCases,
  testRuns,
  users,
} from '../schema'
import { assertBulkCasesAccess, bulkUpdateCases } from './TestCaseService'
import { bulkAssignRunCases, setRunAssignees } from './TestRunService'
import { generatePassword } from '../src/auth/generate-password'
import { ACCOUNT_FAILURE_LIMIT, assertNotLimited, clearLimit, recordFailure } from '../src/auth/rate-limit'
import { db } from '../src/index'
import { effectiveSupport, type SupportStanding } from '../src/support/contract'
import { ids } from '../src/seed/ids'
import { BREAK_GLASS_DISABLE_MESSAGE, breakGlassEditRefusal } from '../src/rbac/break-glass-edit'
import { createId } from '../src/utils/id'
import { avatarUrlFor } from '../src/storage/avatar-keys'
import { invalidatePasswordEpoch, invalidateRbac } from '../src/rbac/request-scope'
import {
  ADMIN_MAX_LEVEL,
  getActorOrgAccess,
  getEffectiveOrgPermissions,
  isOrgAdminLevel,
  isSuperAdminLevel,
  assertPermission,
} from '../src/rbac/assert-min-role'
import { logger } from '../src/logger'
import { findActiveCaseMovesOutOf, JobInProgressError } from '../src/bulk-jobs/job-guard'
import {
  assertCanGrantPermissions,
  assertCanGrantRole,
  assertCanManageUser,
  assertOutranksAdminTarget,
} from '../src/rbac/assert-role-ceiling'
import { TOKEN_ROLE_CEILING_LEVEL, normalizeRolePermissions } from '../src/rbac/permissions'
import { recordAudit } from './AuditService'
import { enqueueEmail } from './EmailService'
import { getOrganisation, type OrganisationSummary } from './OrganisationService'
import { renderEmailChangedNotice, renderEmailTemplate } from './email-templates'
import { publish as publishProvisioningEvent } from '../src/provisioning/provisioning-service'
import { actionForUserUpdate } from '../src/provisioning/provisioning-types'
import { planInviteAuthPath, type InviteAuthPath } from '../src/auth/sso-domain'

/** Stable seed id for the break-glass Testlane Admin account. Guard on this, not email. */
export const DEMO_ADMIN_USER_ID = ids.users.demoAdmin

/** Shared with self-service change and token-reset consumption (MAIL-2b/2). */
export const MIN_ADMIN_SET_PASSWORD_LENGTH = 12
const BCRYPT_COST = 12
const BREAK_GLASS_PASSWORD_MESSAGE =
  "This account's password is managed by the `DEMO_USER_PASSWORD` environment variable and cannot be changed here."
const BREAK_GLASS_EMAIL_MESSAGE = "The break-glass account's email can't be changed."
/**
 * BUG-279: one neutral answer for a taken address, whichever org has it, so the message never says
 * where the address is used. The refusal itself stays: one sign-in per address across Testlane.
 */
const EMAIL_TAKEN_MESSAGE = "This email can't be used. It may already belong to a Testlane account."
/** BUG-270: only a strictly higher role changes an administrator's email. */
const ADMIN_EMAIL_MESSAGES = {
  admin: "Only a Super Admin can change an administrator's email.",
  superAdmin: "A Super Admin's email can't be changed here.",
}
/** BUG-270: the same rule for an administrator's password and role. */
const ADMIN_PASSWORD_MESSAGES = {
  admin: "Only a Super Admin can set an administrator's password.",
  superAdmin: "A Super Admin's password can't be set here. They can use Forgot password.",
}
const ADMIN_ROLE_MESSAGES = {
  admin: "Only a Super Admin can change an administrator's role.",
  superAdmin: "A Super Admin's role can't be changed here.",
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UserSummary {
  id: string
  name: string
  email: string
  roleDefinitionId: string
  roleName: string
  isActive: boolean
  lastLoginAt: Date | null
  /** WI-119: where to fetch the user's profile photo (`/api/users/<id>/avatar?v=…`); null = initials. */
  avatarUrl: string | null
  /**
   * N-WI-22: support standing (the flag, or an active Super Admin as SE lead); null = not support staff. Only a
   * Super Admin sees other users' standing: `listUsers` and `withSupportFor` leave it out for anyone else.
   */
  support?: SupportStanding | null
}

/** A user's membership of one active project in their org (BUG-202). */
export interface UserProjectRole {
  projectId: string
  roleDefinitionId: string
}

/** `GET /api/users` row: the summary plus the user's project memberships (BUG-202). */
export interface UserListItem extends UserSummary {
  projectRoles: UserProjectRole[]
}

/** A level is a rank: a lower number is more power (`TOKEN_ROLE_CEILING_LEVEL`, rbac/permissions). */
function assertTokenRoleCeiling(viaApiToken: boolean | undefined, level: number, what: string): void {
  if (viaApiToken && level < TOKEN_ROLE_CEILING_LEVEL) {
    throw new UserServiceError(
      `An API token can ${what} only with a role at Project Administrator level or below; use a signed-in browser session for Administrator or Super Admin.`,
      'TOKEN_ROLE_CEILING',
    )
  }
}

export interface CreateUserInput {
  /** The request came with an API token: the token role ceiling applies. */
  viaApiToken?: boolean
  actorId: string
  /** Optional; when sent it must be the actor's own org (WI-52). The actor's org is always used. */
  orgId?: string
  email: string
  name: string
  roleDefinitionId: string
  /**
   * When true, create the account as usual (password or SSO invite path) but
   * do not enqueue any invitation email — Admin "Silent invite" checkbox.
   */
  silentInvite?: boolean
  /** WI-111: the user came from Invite from CSV; the audit row says so (`metadata.bulkInvite`). */
  bulkInvite?: boolean
  /**
   * WI-186: the user was made by an import for one of its users who wasn't in Testlane (Testiny's in-app import); the audit
   * row says so (`metadata.importSource`, `metadata.importSupplied`).
   */
  importSource?: 'testiny'
  /**
   * WI-186: create the account already deactivated (an import's former staff). Nothing is mailed (no invitation, and no
   * "account disabled" notice, which deactivating afterwards would send), and no access is granted downstream.
   */
  inactive?: boolean
}

export interface CreateUserResult {
  user: UserSummary
  /**
   * Plaintext, returned once, only when no invite email was queued (silent
   * invite, suppressed address, failed enqueue; N-BUG-1). Never for SSO invites.
   */
  temporaryPassword?: string
  /** `not_sent`: silent invite, or the enqueue failed. */
  inviteEmail: 'queued' | 'suppressed' | 'not_sent'
}

export interface SetUserPasswordInput {
  actorId: string
  userId: string
  /** Omitted → generate. Supplied → set verbatim (min 12 chars). */
  password?: string
}

export interface SetUserPasswordResult {
  user: UserSummary
  plaintextPassword: string
  mode: 'generated' | 'admin-supplied'
}

export interface UpdateUserInput {
  actorId: string
  userId: string
  patch: Partial<{
    name: string
    isActive: boolean
    roleDefinitionId: string
    /** WI-120: already trimmed and lowercased by the route's schema. */
    email: string
  }>
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type UserServiceErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'EMAIL_TAKEN'
  | 'USER_NOT_FOUND'
  | 'ROLE_NOT_FOUND'
  | 'LAST_ADMIN'
  | 'SELF_REMOVAL'
  | 'BREAK_GLASS_PROTECTED'
  | 'INVALID_PASSWORD'
  | 'WRONG_PASSWORD'
  | 'NON_SSO_EMAIL_WHILE_SSO_ENFORCED'
  | 'USER_INACTIVE'
  | 'ALREADY_SIGNED_IN'
  | 'TOKEN_ROLE_CEILING'
  | 'NO_TESTLANE_PASSWORD'
  /** BUG-331: Reassign's target isn't an active member of a project the user holds work in. */
  | 'ASSIGNEE_NOT_MEMBER'
  /** BUG-331: Reassign stopped part-way after its checks passed; what moved is recorded. */
  | 'REASSIGN_INCOMPLETE'

export class UserServiceError extends Error {
  constructor(
    message: string,
    public readonly code: UserServiceErrorCode,
  ) {
    super(message)
    this.name = 'UserServiceError'
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const USER_SUMMARY_COLUMNS = {
  id: users.id,
  name: users.name,
  email: users.email,
  roleDefinitionId: users.roleDefinitionId,
  roleName: roleDefinitions.name,
  isActive: users.isActive,
  lastLoginAt: users.lastLoginAt,
  avatarKey: users.avatarKey,
  supportTier: users.supportTier,
  supportLead: users.supportLead,
  roleLevel: roleDefinitions.level,
} as const

/** WI-119: the key never leaves the service; answers carry the read route instead. N-WI-22: `support` from the flag. */
function toUserSummary({
  avatarKey,
  supportTier,
  supportLead,
  roleLevel,
  ...row
}: { avatarKey: string | null; supportTier: 'sda' | 'se' | null; supportLead: boolean; roleLevel: number } & Omit<
  UserSummary,
  'avatarUrl' | 'support'
>): UserSummary {
  return {
    ...row,
    avatarUrl: avatarUrlFor(row.id, avatarKey),
    support: effectiveSupport({ isActive: row.isActive, roleLevel, supportTier, supportLead }),
  }
}

/** The actor is an active org admin (level <= 1); their effective org and level. */
export async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string; level: number }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new UserServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }

  return { orgId: actor.orgId, level: actor.level }
}

async function assertRoleDefinitionInOrg(
  orgId: string,
  roleDefinitionId: string | null | undefined,
): Promise<void> {
  if (!roleDefinitionId) return
  const [row] = await db
    .select({ id: roleDefinitions.id })
    .from(roleDefinitions)
    .where(and(eq(roleDefinitions.id, roleDefinitionId), eq(roleDefinitions.orgId, orgId)))
    .limit(1)
  if (!row) {
    throw new UserServiceError('Role not found.', 'ROLE_NOT_FOUND')
  }
}

async function assertBreakGlassPasswordReset(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive) {
    throw new UserServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }

  if (isSuperAdminLevel(actor.level)) {
    return { orgId: actor.orgId }
  }

  if (isOrgAdminLevel(actor.level)) {
    throw new UserServiceError(BREAK_GLASS_PASSWORD_MESSAGE, 'BREAK_GLASS_PROTECTED')
  }

  throw new UserServiceError(
    'Insufficient permissions for this action.',
    'INSUFFICIENT_PERMISSIONS',
  )
}

export function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

export async function getUserSummary(userId: string): Promise<UserSummary> {
  const [row] = await db
    .select(USER_SUMMARY_COLUMNS)
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.id, userId))
    .limit(1)
  return row ? toUserSummary(row) : row
}

/** Count active org members with Administrator-or-better (level <= 1), excluding one user. */
async function countOtherActiveAdmins(orgId: string, excludingUserId: string): Promise<number> {
  const rows = await db
    .select({ id: users.id, level: roleDefinitions.level })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(and(eq(users.orgId, orgId), eq(users.isActive, true), ne(users.id, excludingUserId)))

  return rows.filter((row) => row.level <= ADMIN_MAX_LEVEL).length
}

async function roleDefinitionLevel(roleDefinitionId: string): Promise<number | null> {
  const [row] = await db
    .select({ level: roleDefinitions.level })
    .from(roleDefinitions)
    .where(eq(roleDefinitions.id, roleDefinitionId))
    .limit(1)
  return row?.level ?? null
}

/** BUG-161/FU-2: granting an org role needs every permission it carries (Super Admins exempt). */
async function assertActorHoldsRolePermissions(
  actorId: string,
  actorLevel: number,
  roleDefinitionId: string,
): Promise<void> {
  const [role] = await db
    .select({ permissions: roleDefinitions.permissions })
    .from(roleDefinitions)
    .where(eq(roleDefinitions.id, roleDefinitionId))
    .limit(1)
  if (!role) throw new UserServiceError('Role not found.', 'ROLE_NOT_FOUND')
  const actorPermissions = await getEffectiveOrgPermissions(actorId)
  if (!actorPermissions) {
    throw new UserServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  assertCanGrantPermissions(actorLevel, actorPermissions, normalizeRolePermissions(role.permissions))
}

/**
 * WI-109: `createUser` into an org other than the actor's is allowed only for a Super Admin,
 * into an active org, with that org's built-in Administrator role. Anything else is WI-52's 403.
 */
async function assertSuperAdminInviteToOrg(actorLevel: number, orgId: string, roleDefinitionId: string): Promise<void> {
  const refuse = () =>
    new UserServiceError('Insufficient permissions for this organisation.', 'INSUFFICIENT_PERMISSIONS')
  if (!isSuperAdminLevel(actorLevel)) throw refuse()
  const [org] = await db
    .select({ id: organisations.id })
    .from(organisations)
    .where(and(eq(organisations.id, orgId), eq(organisations.isActive, true)))
    .limit(1)
  if (!org) throw refuse()
  const [adminRole] = await db
    .select({ id: roleDefinitions.id })
    .from(roleDefinitions)
    .where(
      and(
        eq(roleDefinitions.orgId, orgId),
        eq(roleDefinitions.name, 'Administrator'),
        eq(roleDefinitions.isBuiltIn, true),
      ),
    )
    .limit(1)
  if (!adminRole || adminRole.id !== roleDefinitionId) throw refuse()
}

async function requireRoleLevel(roleDefinitionId: string): Promise<number> {
  const level = await roleDefinitionLevel(roleDefinitionId)
  if (level === null) {
    throw new UserServiceError('Role not found.', 'ROLE_NOT_FOUND')
  }
  return level
}

/** The target's org level; a user of another org is not found (WI-52). */
async function requireUserOrgLevel(userId: string, orgId: string): Promise<number> {
  const access = await getActorOrgAccess(userId)
  // The target's own org: a Super Admin working in another org still belongs to their home org (WI-109).
  if (!access || access.homeOrgId !== orgId) {
    throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  }
  return access.level
}

// ---------------------------------------------------------------------------
// Service functions
// ---------------------------------------------------------------------------

export async function listUsers(actorId: string): Promise<UserListItem[]> {
  const { orgId, level } = await assertGlobalAdmin(actorId)
  // N-WI-22: who is support staff is a Super Admin's business (they set it); an org Administrator doesn't see it.
  const showSupport = isSuperAdminLevel(level)

  const rows = await db
    .select(USER_SUMMARY_COLUMNS)
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.orgId, orgId))

  // BUG-202: memberships on active projects of the actor's org (the rule
  // listAccessibleProjectIds uses), one query for the whole list.
  const memberships = await db
    .select({
      userId: projectRoles.userId,
      projectId: projectRoles.projectId,
      roleDefinitionId: projectRoles.roleDefinitionId,
    })
    .from(projectRoles)
    .innerJoin(projects, eq(projects.id, projectRoles.projectId))
    .where(and(eq(projects.orgId, orgId), eq(projects.status, 'active')))

  const byUser = new Map<string, UserProjectRole[]>()
  for (const m of memberships) {
    const list = byUser.get(m.userId)
    const entry = { projectId: m.projectId, roleDefinitionId: m.roleDefinitionId }
    if (list) list.push(entry)
    else byUser.set(m.userId, [entry])
  }

  return rows.map((row) => {
    const summary = toUserSummary(row)
    if (!showSupport) delete summary.support
    return { ...summary, projectRoles: byUser.get(row.id) ?? [] }
  })
}

/**
 * N-WI-22: a user summary as `actorId` may see it: `support` only for an active Super Admin (as `listUsers`).
 * For routes that answer with another user's summary (`PATCH /api/users/[userId]`, `POST /api/users`, `POST /api/users/[userId]/password`).
 */
export async function withSupportFor<T extends { support?: SupportStanding | null }>(actorId: string, summary: T): Promise<T> {
  const actor = await getActorOrgAccess(actorId)
  if (actor?.isActive && isSuperAdminLevel(actor.level)) return summary
  const { support: _hidden, ...rest } = summary
  void _hidden
  return rest as T
}

/**
 * An email as Testlane stores it: trimmed and lowercased (WI-120 for the email change; BUG-284 for the
 * single invite; WI-111 for the bulk invite). Existing mixed-case rows are left as they are.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * The user (any org) whose email matches, case-insensitively; one sign-in per address across Testlane.
 * `excludingUserId` leaves one user out (an email change checks everyone but the user being changed).
 */
export async function findUserIdByEmail(email: string, excludingUserId?: string): Promise<string | null> {
  // LOWER() on the column: stored emails may be mixed case, and the collation isn't guaranteed.
  const byEmail = sql`LOWER(${users.email}) = ${email.toLowerCase()}`
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(excludingUserId ? and(byEmail, ne(users.id, excludingUserId)) : byEmail)
    .limit(1)
  return row?.id ?? null
}

/** The taken-email refusal, one neutral message wherever the address is used (BUG-279). */
export function emailTakenError(): UserServiceError {
  return new UserServiceError(EMAIL_TAKEN_MESSAGE, 'EMAIL_TAKEN')
}

/**
 * Every check `createUser` runs before its insert, in its order (WI-111: the bulk invite's validate mode
 * runs the same ones per row): org admin, the WI-109 other-org exception, role in the org, role level,
 * token ceiling, grant ceiling, permissions held, SSO path. Throws the first refusal.
 */
export async function checkCreateUser(
  input: Pick<CreateUserInput, 'actorId' | 'orgId' | 'email' | 'roleDefinitionId' | 'viaApiToken'>,
): Promise<{ orgId: string; roleLevel: number; invitePath: InviteAuthPath }> {
  const { actorId, email, roleDefinitionId } = input
  const actor = await assertGlobalAdmin(actorId)
  // WI-52: the org is the actor's, never the request's. WI-109: one exception, a Super Admin
  // inviting another active org's first Administrator (that org's built-in Administrator role).
  let orgId = actor.orgId
  if (input.orgId !== undefined && input.orgId !== orgId) {
    await assertSuperAdminInviteToOrg(actor.level, input.orgId, roleDefinitionId)
    orgId = input.orgId
  }
  await assertRoleDefinitionInOrg(orgId, roleDefinitionId)
  if (!roleDefinitionId) {
    throw new UserServiceError('Role not found.', 'ROLE_NOT_FOUND')
  }
  const roleLevel = await requireRoleLevel(roleDefinitionId)
  assertTokenRoleCeiling(input.viaApiToken, roleLevel, 'create users')
  assertCanGrantRole(actor.level, roleLevel)
  await assertActorHoldsRolePermissions(actorId, actor.level, roleDefinitionId)

  const invitePath = planInviteAuthPath(email)
  if (invitePath === 'reject_non_sso') {
    throw new UserServiceError(
      'While SSO is enabled, only emails on the configured SSO domains can be invited. A password-only account would have no working sign-in path.',
      'NON_SSO_EMAIL_WHILE_SSO_ENFORCED',
    )
  }
  return { orgId, roleLevel, invitePath }
}

export async function createUser(input: CreateUserInput): Promise<CreateUserResult> {
  const { actorId, name, roleDefinitionId } = input
  // BUG-284: checked, stored, audited, mailed and sent to IAM lowercased, as the bulk invite and the email change.
  const email = normalizeEmail(input.email)
  const inactive = input.inactive === true
  const silentInvite = input.silentInvite === true || inactive
  const { orgId, invitePath } = await checkCreateUser({ ...input, email })

  const ssoInvite = invitePath === 'sso'
  const temporaryPassword = ssoInvite ? undefined : generatePassword()
  // Async (WI-111): a bulk chunk of 25 yields to other requests between rounds.
  const passwordHash = ssoInvite ? null : await bcryptjs.hash(temporaryPassword as string, BCRYPT_COST)
  const newUserId = createId()

  try {
    await db.insert(users).values({
      id: newUserId,
      orgId,
      email,
      name,
      roleDefinitionId,
      isActive: !inactive,
      passwordHash,
    })
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      throw new UserServiceError(EMAIL_TAKEN_MESSAGE, 'EMAIL_TAKEN')
    }
    throw err
  }

  await recordAudit({
    orgId,
    entityType: 'user',
    entityId: newUserId,
    action: 'user.invited',
    actorId,
    newValue: { email, name, roleDefinitionId },
    metadata: {
      method: ssoInvite ? 'sso' : 'password',
      ...(silentInvite ? { silentInvite: true } : {}),
      ...(input.bulkInvite ? { bulkInvite: true } : {}),
      ...(input.importSource ? { importSource: input.importSource, importSupplied: ['email', 'name'] } : {}),
      ...(inactive ? { inactive: true } : {}),
    },
  })

  // Silent invite: account is created, but neither password nor SSO invite mail is sent.
  let inviteEmail: CreateUserResult['inviteEmail'] = 'not_sent'
  if (!silentInvite) {
    try {
      const tokens = await import('./AuthTokenService')
      if (ssoInvite) {
        inviteEmail = (
          await tokens.sendSsoInviteEmail({
            userId: newUserId,
            email,
            name,
            orgId,
            actorId,
          })
        ).status
      } else {
        inviteEmail = (
          await tokens.sendInviteEmail({
            userId: newUserId,
            email,
            name,
            orgId,
            actorId,
          })
        ).status
      }
    } catch (err) {
      console.error('[createUser] invite email enqueue failed; plaintext fallback remains', err)
    }
  }

  const created = await getUserSummary(newUserId)
  // An account created deactivated (WI-186) has no access to grant.
  if (!inactive) {
    void publishProvisioningEvent({
      action: 'access.granted',
      user: { id: newUserId, email, name },
      role: created.roleName,
    })
  }

  // N-BUG-1: the password leaves the server only when no invite email was queued.
  return {
    user: created,
    temporaryPassword: inviteEmail === 'queued' ? undefined : temporaryPassword,
    inviteEmail,
  }
}

/**
 * Admin password set/regenerate. Two modes, one function:
 * - `password` omitted → mint a fresh random value
 * - `password` supplied → set it verbatim (min 12 chars)
 *
 * Bumps `password_epoch` so existing JWTs fail the resolveSessionActor check
 * (within the request-scope TTL window — see MAIL-2a). Inactive accounts are
 * allowed (so a password can be set before reactivation).
 */
export async function setUserPassword(input: SetUserPasswordInput): Promise<SetUserPasswordResult> {
  const { actorId, userId, password } = input
  const isBreakGlass = userId === DEMO_ADMIN_USER_ID
  const { orgId, actorLevel } = isBreakGlass
    ? { ...(await assertBreakGlassPasswordReset(actorId)), actorLevel: null as number | null }
    : await assertGlobalAdmin(actorId).then((actor) => ({
        orgId: actor.orgId,
        actorLevel: actor.level,
      }))

  const [target] = await db
    .select({ id: users.id, email: users.email, roleDefinitionId: users.roleDefinitionId })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.orgId, orgId)))
    .limit(1)
  if (!target) {
    throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  }

  if (actorLevel !== null) {
    const targetLevel = await requireRoleLevel(target.roleDefinitionId)
    assertCanManageUser(actorLevel, targetLevel)
    // BUG-270: setting a peer administrator's password would sign the actor in as them. Your own is exempt.
    if (actorId !== userId) assertOutranksAdminTarget(actorLevel, targetLevel, ADMIN_PASSWORD_MESSAGES)
  }

  let plaintextPassword: string
  let mode: 'generated' | 'admin-supplied'
  if (password === undefined) {
    mode = 'generated'
    plaintextPassword = generatePassword()
  } else {
    mode = 'admin-supplied'
    if (password.length < MIN_ADMIN_SET_PASSWORD_LENGTH) {
      throw new UserServiceError(
        `Password must be at least ${MIN_ADMIN_SET_PASSWORD_LENGTH} characters.`,
        'INVALID_PASSWORD',
      )
    }
    plaintextPassword = password
  }

  // Hashed before the transaction opens, so it isn't held open for the hash.
  const passwordHash = await bcryptjs.hash(plaintextPassword, BCRYPT_COST)
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        passwordHash,
        passwordChangedAt: new Date(),
        passwordExpiryWarnedAt: null,
        passwordEpoch: sql`${users.passwordEpoch} + 1`,
      })
      .where(eq(users.id, userId))
    // WI-139: a new password ends a pending email change.
    await endPendingEmailChanges(tx, userId)
  })

  invalidatePasswordEpoch(userId)

  await recordAudit({
    orgId,
    entityType: 'user',
    entityId: userId,
    action: isBreakGlass ? 'user.break_glass_password_reset' : 'user.password_changed',
    actorId,
    newValue: isBreakGlass
      ? { targetEmail: target.email, mode, self: actorId === userId }
      : { mode, self: actorId === userId },
  })

  return { user: await getUserSummary(userId), plaintextPassword, mode }
}

/**
 * The caller's own profile for `GET /api/me` (WI-90): one users ⟗ role_definitions read. No permission check,
 * since it is the caller's own row.
 */
/**
 * `/api/me`'s profile. `orgId` is the effective org (WI-109; the home org for everyone who
 * hasn't switched), `homeOrgId` the user's own, `org` the effective org's id, slug and name.
 */
export async function getUserProfile(userId: string): Promise<{
  id: string
  name: string
  email: string
  orgId: string
  homeOrgId: string
  isSuperAdmin: boolean
  org: OrganisationSummary | null
  roleName: string
  roleLevel: number
  /** BUG-209: the user's own (home) org role id, read on every call, so a role change shows at once. */
  roleDefinitionId: string
  isActive: boolean
  /** BUG-234: whether the account has a Testlane password (SSO invites have none). Never the hash. */
  hasPassword: boolean
  /** WI-119: where to fetch the user's own profile photo; null = initials. */
  avatarUrl: string | null
  /** N-WI-22: support standing; null = not support staff. */
  support: SupportStanding | null
} | null> {
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      roleName: roleDefinitions.name,
      roleLevel: roleDefinitions.level,
      roleDefinitionId: users.roleDefinitionId,
      isActive: users.isActive,
      hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`.mapWith((v: unknown) => Number(v) === 1 || v === true),
      avatarKey: users.avatarKey,
      supportTier: users.supportTier,
      supportLead: users.supportLead,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.id, userId))
    .limit(1)
  if (!row) return null
  const access = await getActorOrgAccess(userId)
  if (!access) return null
  const { avatarKey, supportTier, supportLead, ...profile } = row
  return {
    ...profile,
    support: effectiveSupport({ isActive: access.isActive, roleLevel: row.roleLevel, supportTier, supportLead }),
    avatarUrl: avatarUrlFor(row.id, avatarKey),
    orgId: access.orgId,
    homeOrgId: access.homeOrgId,
    isSuperAdmin: access.isSuperAdmin,
    org: await getOrganisation(access.orgId),
  }
}

/**
 * WI-117: any signed-in, active user changes their own display name (`users.name`). No permission
 * key: none covers your own profile, and `users.edit` is the admin key for other people. The same
 * name writes nothing. Audited as `user.name_changed`; IAM hears the new name, as an admin rename
 * does (`updateUser`).
 */
export async function updateOwnName(input: { actorId: string; name: string }): Promise<{ id: string; name: string }> {
  const name = input.name.trim()
  const [target] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      orgId: users.orgId,
      isActive: users.isActive,
      roleName: roleDefinitions.name,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.id, input.actorId))
    .limit(1)
  if (!target || !target.isActive) throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  if (name === target.name) return { id: target.id, name }

  await db.transaction(async (tx) => {
    await tx.update(users).set({ name }).where(eq(users.id, target.id))
    await recordAudit(
      {
        orgId: target.orgId,
        entityType: 'user',
        entityId: target.id,
        action: 'user.name_changed',
        actorId: target.id,
        oldValue: { name: target.name },
        newValue: { name },
        metadata: { selfService: true },
      },
      tx,
    )
  })

  void publishProvisioningEvent({
    action: 'access.updated',
    user: { id: target.id, email: target.email, name },
    role: target.roleName,
  })
  return { id: target.id, name }
}

/** Current password_epoch for session checks. Returns null if the user is gone. */
export async function getUserPasswordEpoch(userId: string): Promise<number | null> {
  const [row] = await db
    .select({ passwordEpoch: users.passwordEpoch })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row ? row.passwordEpoch : null
}

/**
 * Session-authenticated self-service password change (MAIL-2b).
 * Verifies the current password, sets the new hash, bumps epoch, stamps
 * password_changed_at. Distinguishes from admin-forced resets in audit metadata.
 */
export async function changeOwnPassword(input: {
  actorId: string
  currentPassword: string
  newPassword: string
}): Promise<{ passwordEpoch: number }> {
  const { actorId, currentPassword, newPassword } = input

  if (actorId === DEMO_ADMIN_USER_ID) {
    throw new UserServiceError(BREAK_GLASS_PASSWORD_MESSAGE, 'BREAK_GLASS_PROTECTED')
  }

  if (newPassword.length < MIN_ADMIN_SET_PASSWORD_LENGTH) {
    throw new UserServiceError(
      `Password must be at least ${MIN_ADMIN_SET_PASSWORD_LENGTH} characters.`,
      'INVALID_PASSWORD',
    )
  }

  const [target] = await db
    .select({
      id: users.id,
      orgId: users.orgId,
      name: users.name,
      email: users.email,
      passwordHash: users.passwordHash,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.id, actorId))
    .limit(1)

  if (!target || !target.isActive) {
    throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  }
  // BUG-234: an SSO account has no Testlane password to change. Refused before the limiter, so these
  // attempts never count as wrong passwords.
  if (!target.passwordHash) {
    throw new UserServiceError('This account signs in with single sign-on and has no Testlane password to change.', 'NO_TESTLANE_PASSWORD')
  }
  // BUG-184: failed current-password checks are limited like sign-in; RateLimitError → 429.
  const limitKey = `pwchange:acct:${actorId}`
  assertNotLimited(limitKey, ACCOUNT_FAILURE_LIMIT)
  if (!target.passwordHash || !(await bcryptjs.compare(currentPassword, target.passwordHash))) {
    recordFailure(limitKey)
    throw new UserServiceError('Current password is incorrect.', 'WRONG_PASSWORD')
  }
  clearLimit(limitKey)

  const changedAt = new Date()
  const passwordHash = await bcryptjs.hash(newPassword, BCRYPT_COST)
  // BUG-218: the new epoch goes back to the route, which re-issues this session's cookie with it, so
  // only the other sessions end. The audit row commits with the change.
  const passwordEpoch = await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        passwordHash,
        passwordChangedAt: changedAt,
        passwordExpiryWarnedAt: null,
        passwordEpoch: sql`${users.passwordEpoch} + 1`,
      })
      .where(eq(users.id, actorId))
    // WI-139: a new password ends a pending email change.
    await endPendingEmailChanges(tx, actorId)
    const [row] = await tx
      .select({ passwordEpoch: users.passwordEpoch })
      .from(users)
      .where(eq(users.id, actorId))
      .limit(1)
    await recordAudit(
      {
        orgId: target.orgId,
        entityType: 'user',
        entityId: actorId,
        action: 'user.password_changed',
        actorId,
        newValue: { selfService: true },
      },
      tx,
    )
    return row.passwordEpoch
  })

  invalidatePasswordEpoch(actorId)

  // The change has committed: a mail failure is logged (never the address) and can't answer an error.
  try {
    const rendered = await renderEmailTemplate('auth.password_changed', {
      name: target.name,
      via: 'self_service',
      changedAt,
    }, target.orgId)
    await enqueueEmail({
      to: target.email,
      subject: rendered.subject,
      bodyText: rendered.bodyText,
      bodyHtml: rendered.bodyHtml,
      templateKey: 'auth.password_changed',
      orgId: target.orgId,
      relatedEntityType: 'user',
      relatedEntityId: actorId,
      actorId,
    })
  } catch (error) {
    console.error('[changeOwnPassword] confirmation email could not be queued', {
      userId: actorId,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  return { passwordEpoch }
}

export async function updateUser(input: UpdateUserInput): Promise<UserSummary> {
  const { actorId, userId, patch } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId)

  const [target] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      roleDefinitionId: users.roleDefinitionId,
      isActive: users.isActive,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.orgId, orgId)))
    .limit(1)

  if (!target) {
    throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  }

  await assertRoleDefinitionInOrg(orgId, patch.roleDefinitionId)

  // BUG-201: a Super Admin may change Testlane Admin's role and name; nobody may disable it.
  const refusal = breakGlassEditRefusal({ userId, actorLevel, patch })
  if (refusal !== null) {
    throw new UserServiceError(refusal, 'BREAK_GLASS_PROTECTED')
  }

  const resolvedPatch = { ...patch }

  const targetLevel = (await roleDefinitionLevel(target.roleDefinitionId)) ?? ADMIN_MAX_LEVEL
  assertCanManageUser(actorLevel, targetLevel)
  let nextLevel = targetLevel
  if (patch.roleDefinitionId) {
    // BUG-270: demote → change email → promote would sidestep the email rule. Same role id is no change.
    if (patch.roleDefinitionId !== target.roleDefinitionId && userId !== actorId) {
      assertOutranksAdminTarget(actorLevel, targetLevel, ADMIN_ROLE_MESSAGES)
    }
    nextLevel = await requireRoleLevel(patch.roleDefinitionId)
    assertCanGrantRole(actorLevel, nextLevel)
    await assertActorHoldsRolePermissions(actorId, actorLevel, patch.roleDefinitionId)
  }

  const isDemotingOrDeactivating =
    nextLevel > ADMIN_MAX_LEVEL || patch.isActive === false

  if (isDemotingOrDeactivating && targetLevel <= ADMIN_MAX_LEVEL) {
    const otherAdmins = await countOtherActiveAdmins(orgId, userId)
    if (otherAdmins === 0) {
      throw new UserServiceError(
        'Cannot demote or deactivate the last active admin.',
        'LAST_ADMIN',
      )
    }
  }

  // WI-120: an email equal to the stored one is not a change.
  const nextEmail = patch.email !== undefined && patch.email !== target.email ? patch.email : undefined
  delete resolvedPatch.email
  if (nextEmail !== undefined) {
    await assertEmailChangeAllowed({ actorId, userId, email: nextEmail, actorLevel, targetLevel })
    resolvedPatch.email = nextEmail
  }
  const nameChanged = patch.name !== undefined && patch.name !== target.name

  const becomingDisabled = patch.isActive === false && target.isActive === true

  const roleChanged = patch.roleDefinitionId !== undefined && patch.roleDefinitionId !== target.roleDefinitionId
  const changes: string[] = []
  if (roleChanged) changes.push('role_updated')
  if (patch.isActive === false) changes.push('disabled')
  if (patch.isActive === true) changes.push('enabled')

  try {
    await db.transaction(async (tx) => {
      // An unchanged email leaves nothing to write, and an empty SET is an error.
      // A disable or an email change ends the user's sessions everywhere (BUG-270).
      if (Object.keys(resolvedPatch).length > 0 || becomingDisabled) {
        await tx.update(users).set(
          nextEmail !== undefined || becomingDisabled
            ? { ...resolvedPatch, passwordEpoch: sql`${users.passwordEpoch} + 1` }
            : resolvedPatch,
        ).where(eq(users.id, userId))
      }

      // Links mailed to the old address stop working (WI-120), and so do a disabled
      // user's, for good: re-enabling them doesn't revive the links (BUG-261).
      if (nextEmail !== undefined || becomingDisabled) {
        await endUnusedAuthLinks(tx, userId)
      }

      if (nextEmail !== undefined) {
        await recordAudit(
          {
            orgId,
            entityType: 'user',
            entityId: userId,
            action: 'user.email_changed',
            actorId,
            oldValue: { email: target.email },
            newValue: { email: nextEmail },
          },
          tx,
        )
      }

      // BUG-238: a rename by an admin (or an API token) is audited too.
      if (nameChanged) {
        await recordAudit(
          {
            orgId,
            entityType: 'user',
            entityId: userId,
            action: 'user.name_changed',
            actorId,
            oldValue: { name: target.name },
            newValue: { name: patch.name },
          },
          tx,
        )
      }

      // BUG-297: the role and active-state row commits with the change, and holds only those
      // two fields (the email and name have their own rows above).
      if (changes.length > 0) {
        await recordAudit(
          {
            orgId,
            entityType: 'user',
            entityId: userId,
            action: `user.${changes.join('_')}`,
            actorId,
            oldValue: {
              roleDefinitionId: target.roleDefinitionId,
              ...(patch.isActive !== undefined ? { isActive: target.isActive } : {}),
            },
            newValue: {
              ...(roleChanged ? { roleDefinitionId: patch.roleDefinitionId } : {}),
              ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
            },
          },
          tx,
        )
      }
    })
  } catch (err) {
    // Two admins giving the same address at once: the unique index decides.
    if (nextEmail !== undefined && isDuplicateKeyError(err)) {
      throw new UserServiceError(EMAIL_TAKEN_MESSAGE, 'EMAIL_TAKEN')
    }
    throw err
  }

  if (nextEmail !== undefined || becomingDisabled) {
    invalidatePasswordEpoch(userId)
  }

  if (patch.roleDefinitionId !== undefined || patch.isActive !== undefined) {
    invalidateRbac(userId)
  }

  // BUG-290: the change has committed, so mail is best-effort from here: a failure is logged
  // (never the address) and the save still answers success.
  if (becomingDisabled) {
    try {
      const rendered = await renderEmailTemplate('auth.account_disabled', {
        name: target.name,
      }, orgId)
      await enqueueEmail({
        to: target.email,
        subject: rendered.subject,
        bodyText: rendered.bodyText,
        bodyHtml: rendered.bodyHtml,
        templateKey: 'auth.account_disabled',
        orgId,
        relatedEntityType: 'user',
        relatedEntityId: userId,
        actorId,
      })
    } catch (error) {
      console.error('[updateUser] account-disabled email could not be queued', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // BUG-270: tell the old address, so a change nobody expected is seen at once. Not for a user who
  // never signed in: that is an invite typo, and the old address may be a stranger's.
  if (nextEmail !== undefined && target.lastLoginAt !== null) {
    try {
      const [actor] = await db.select({ name: users.name }).from(users).where(eq(users.id, actorId)).limit(1)
      const rendered = renderEmailChangedNotice({
        name: target.name,
        oldEmail: target.email,
        newEmail: nextEmail,
        actorName: actor?.name ?? 'an administrator',
        changedAt: new Date(),
      })
      await enqueueEmail({
        to: target.email,
        ...rendered,
        templateKey: 'auth.email_changed',
        orgId,
        relatedEntityType: 'user',
        relatedEntityId: userId,
        actorId,
      })
    } catch (error) {
      console.error('[updateUser] email-changed notice could not be queued', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  void publishProvisioningEvent({
    action: actionForUserUpdate(becomingDisabled),
    user: {
      id: userId,
      // The email just saved: IAM must hear the new one (WI-120).
      email: nextEmail ?? target.email,
      name: patch.name ?? target.name,
    },
    role: (await getUserSummary(userId)).roleName,
  })

  return getUserSummary(userId)
}

/**
 * WI-120: who may give a user which email. Runs after the level ceiling; the order is break-glass,
 * own email, rank (BUG-270: an administrator's email needs a strictly higher role), SSO domain, then
 * unique across Testlane (any org, case-insensitive). The rank check comes before the SSO and taken
 * checks so a refused actor learns nothing about the address.
 */
async function assertEmailChangeAllowed(input: {
  actorId: string
  userId: string
  email: string
  actorLevel: number
  targetLevel: number
}): Promise<void> {
  const { actorId, userId, email, actorLevel, targetLevel } = input
  if (userId === DEMO_ADMIN_USER_ID) {
    throw new UserServiceError(BREAK_GLASS_EMAIL_MESSAGE, 'BREAK_GLASS_PROTECTED')
  }
  if (actorId === userId) {
    throw new UserServiceError(
      'Change your own email on My Account.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  assertOutranksAdminTarget(actorLevel, targetLevel, ADMIN_EMAIL_MESSAGES)
  if (planInviteAuthPath(email) === 'reject_non_sso') {
    throw new UserServiceError(
      "While SSO is enabled, a user's email must be on one of the SSO domains.",
      'NON_SSO_EMAIL_WHILE_SSO_ENFORCED',
    )
  }
  if (await findUserIdByEmail(email, userId)) throw emailTakenError()
}

/**
 * End a user's unused invite and reset links, and their pending email change links (WI-139), so a
 * stale link can't undo an admin's correction. A JS Date, never SQL NOW(): see
 * endUnusedInviteTokens (AuthTokenService.ts) for why. A second back, because the
 * column rounds to whole seconds and could otherwise leave a link alive for half a one.
 */
export async function endUnusedAuthLinks(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string): Promise<void> {
  await tx
    .update(authTokens)
    .set({ expiresAt: endedAt() })
    .where(
      and(
        eq(authTokens.userId, userId),
        inArray(authTokens.purpose, ['invite', 'password_reset']),
        isNull(authTokens.usedAt),
      ),
    )
  await endPendingEmailChanges(tx, userId)
}

/**
 * End a user's unused email change requests only (WI-139). Every password write calls it, so the
 * old-address notice's "change your password" stops a link someone else asked for; the reset-link
 * consume uses this rather than endUnusedAuthLinks, so it leaves the user's other links as they were.
 */
export async function endPendingEmailChanges(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string): Promise<void> {
  await tx
    .update(emailChangeRequests)
    .set({ expiresAt: endedAt() })
    .where(and(eq(emailChangeRequests.userId, userId), isNull(emailChangeRequests.usedAt)))
}

/** A second back: see endUnusedAuthLinks. */
function endedAt(): Date {
  return new Date(Date.now() - 1000)
}

function assertBreakGlassUserNotDeactivated(userId: string): void {
  if (userId === DEMO_ADMIN_USER_ID) {
    throw new UserServiceError(BREAK_GLASS_DISABLE_MESSAGE, 'BREAK_GLASS_PROTECTED')
  }
}

/**
 * Remove a user — deactivates the account while retaining all historical
 * attribution (audit rows, assignments, execution records). Distinct from
 * Disable only in audit action (`user.removed` vs `user.disabled`).
 */
export async function deleteUser(input: { actorId: string; userId: string }): Promise<void> {
  const { actorId, userId } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId)

  if (actorId === userId) {
    throw new UserServiceError('You cannot remove your own account.', 'SELF_REMOVAL')
  }

  assertBreakGlassUserNotDeactivated(userId)

  const [target] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      roleDefinitionId: users.roleDefinitionId,
      isActive: users.isActive,
    })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.orgId, orgId)))
    .limit(1)

  if (!target) {
    throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  }

  const targetLevel = (await roleDefinitionLevel(target.roleDefinitionId)) ?? ADMIN_MAX_LEVEL
  assertCanManageUser(actorLevel, targetLevel)
  if (targetLevel <= ADMIN_MAX_LEVEL) {
    const otherAdmins = await countOtherActiveAdmins(orgId, userId)
    if (otherAdmins === 0) {
      throw new UserServiceError('Cannot remove the last active admin.', 'LAST_ADMIN')
    }
  }

  const removedAudit = {
    orgId,
    entityType: 'user',
    entityId: userId,
    action: 'user.removed',
    actorId,
    oldValue: { name: target.name, email: target.email, roleDefinitionId: target.roleDefinitionId },
    newValue: { isActive: false },
  }

  if (target.isActive) {
    await db.transaction(async (tx) => {
      await tx.update(users).set({
        isActive: false,
        passwordEpoch: sql`${users.passwordEpoch} + 1`,
      }).where(eq(users.id, userId))
      // Removing disables the account: its unused links end too (BUG-261).
      await endUnusedAuthLinks(tx, userId)
      // BUG-297: the row commits with the deactivation.
      await recordAudit(removedAudit, tx)
    })
    invalidateRbac(userId)
    invalidatePasswordEpoch(userId)
  } else {
    // Already inactive: nothing to update, the row is still written, as before.
    await recordAudit(removedAudit)
  }

  void publishProvisioningEvent({
    action: actionForUserUpdate(true),
    user: { id: userId, email: target.email, name: target.name },
  })
}

// ---------------------------------------------------------------------------
// Reassignment (SN-15 / audit-attribution task 03)
// ---------------------------------------------------------------------------

const REASSIGN_CHUNK = 1000

export interface ReassignmentResult {
  libraryCasesReassigned: number
  /**
   * BUG-408: library cases that stay with the user (in an archived or deleting project, or in the case Recycle Bin).
   * BUG-418: counted from the same read that picks the cases to move.
   */
  libraryCasesKept: number
  runCasesReassigned: number
  runMembershipsReassigned: number
  /** BUG-418: run cases that stay with the user, every kept reason (as the preview's `runCaseKeptCount`). */
  runCasesKept: number
  /** BUG-418: team slots that stay with the user, every kept reason (as the preview's `runMembershipKeptCount`). */
  runMembershipsKept: number
  /**
   * BUG-333 (D4): Closed (`sealed`) and Archived (`archived`) runs where the user holds run cases; they keep them. The
   * name is kept for existing clients. A run whose only link is a team slot isn't listed, nor is a run in an archived or
   * deleting project (BUG-408) or in the Recycle Bin: those are in `runCasesKept` only (BUG-418).
   */
  skippedSealedRuns: Array<{ runId: string; caseCount: number; status: 'sealed' | 'archived' }>
}

export interface UserHoldingsSummary {
  /** BUG-408: library cases the reassign moves (movable library cases). */
  libraryCaseCount: number
  /** BUG-408: library cases that stay with the user (archived or deleting projects, or the case Recycle Bin). */
  libraryCaseKeptCount: number
  /** BUG-334: run cases in runs the reassign moves (task-01's movable runs). */
  runCaseCount: number
  /** BUG-334: team slots in runs the reassign moves. */
  runMembershipCount: number
  /**
   * BUG-334: run cases that stay with the user (Closed, Archived, Recycle Bin or still building runs, and BUG-408 any run
   * in an archived or deleting project).
   */
  runCaseKeptCount: number
  /** BUG-334: team slots that stay with the user, in the same runs. */
  runMembershipKeptCount: number
}

/**
 * BUG-333, BUG-335 (D1, D2), BUG-408: the one definition of a run, and of a library case, whose work a reassign moves,
 * shared by the check, the preview and the move. Closed (`sealed`) and Archived runs are history and keep the original
 * user, both their run cases and their team; runs in the Recycle Bin, or still being built (archived with `recycled_at`
 * set), are read-only. Everything else (Active, and the vestigial `stalled`) moves. Work in a project that isn't
 * `active` (archived or deleting) stays too, runs and library cases alike: every role is refused there
 * (`queryActorAccess`), so it is left out rather than checked; and library cases in the case Recycle Bin stay, as
 * Recycle Bin runs do (archived library cases not in the bin still move).
 */
const KEPT_RUN_STATUSES = ['sealed', 'archived'] as const
type KeptRunStatus = (typeof KEPT_RUN_STATUSES)[number]
const isKeptRunStatus = (status: string): status is KeptRunStatus => (KEPT_RUN_STATUSES as readonly string[]).includes(status)

/** BUG-408: the column names an `active` project; `status = 'active'`, never "not archived", as `queryActorAccess`. */
function inActiveProjectSql(projectIdColumn: typeof testRuns.projectId | typeof testCases.projectId): SQL {
  return inArray(projectIdColumn, db.select({ id: projects.id }).from(projects).where(eq(projects.status, 'active')))
}

function movableRunSql(): SQL {
  return and(
    isNull(testRuns.recycledAt),
    notInArray(testRuns.status, [...KEPT_RUN_STATUSES]),
    inActiveProjectSql(testRuns.projectId),
  ) as SQL
}

function movableLibraryCaseSql(): SQL {
  return and(isNull(testCases.recycledAt), inActiveProjectSql(testCases.projectId)) as SQL
}

/** BUG-408: the user's library cases, all and movable, in one pass (the preview's count). */
async function countLibraryCases(userId: string): Promise<{ total: number; movable: number }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)`,
      movable: sql<number>`COALESCE(SUM(CASE WHEN ${movableLibraryCaseSql()} THEN 1 ELSE 0 END), 0)`,
    })
    .from(testCases)
    // WI-116: a case a job is still building isn't the user's yet.
    .where(and(eq(testCases.assignedTo, userId), isNull(testCases.buildingJobId)))
  return { total: Number(row?.total ?? 0), movable: Number(row?.movable ?? 0) }
}

export async function getUserHoldings(input: {
  actorId: string
  userId: string
}): Promise<UserHoldingsSummary> {
  const { actorId, userId } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId)
  assertCanManageUser(actorLevel, await requireUserOrgLevel(userId, orgId))

  const library = await countLibraryCases(userId)

  // BUG-334: each count over one table joined to its run (no fan-out), split by the movable-run predicate.
  const [runCaseRow] = await db
    .select({
      total: sql<number>`count(*)`,
      movable: sql<number>`COALESCE(SUM(CASE WHEN ${movableRunSql()} THEN 1 ELSE 0 END), 0)`,
    })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .where(eq(testRunCases.assignedTo, userId))

  const [membershipRow] = await db
    .select({
      total: sql<number>`count(*)`,
      movable: sql<number>`COALESCE(SUM(CASE WHEN ${movableRunSql()} THEN 1 ELSE 0 END), 0)`,
    })
    .from(runAssignees)
    .innerJoin(testRuns, eq(testRuns.id, runAssignees.testRunId))
    .where(eq(runAssignees.userId, userId))

  const runCaseCount = Number(runCaseRow?.movable ?? 0)
  const runMembershipCount = Number(membershipRow?.movable ?? 0)
  return {
    libraryCaseCount: library.movable,
    libraryCaseKeptCount: library.total - library.movable,
    runCaseCount,
    runMembershipCount,
    runCaseKeptCount: Number(runCaseRow?.total ?? 0) - runCaseCount,
    runMembershipKeptCount: Number(membershipRow?.total ?? 0) - runMembershipCount,
  }
}

/** BUG-331: the move steps of a reassign, in order. */
export type ReassignStep = 'library' | 'runCases' | 'memberships'

/**
 * BUG-331: everything the move steps would check, before anything moves: the actor's permissions in each project the
 * user holds movable work in (thrown as they are), then (BUG-419) no cross-project move job running out of a project
 * where the user holds library cases, then the target's membership of all of them (one error naming every project it
 * is missing from). Reads project ids only, never the case rows.
 */
async function assertReassignPossible(actorId: string, fromUserId: string, toUserId: string): Promise<void> {
  const distinct = (rows: Array<{ projectId: string }>) => rows.map((r) => r.projectId)
  const libraryProjects = distinct(
    await db
      .selectDistinct({ projectId: testCases.projectId })
      .from(testCases)
      .where(and(eq(testCases.assignedTo, fromUserId), movableLibraryCaseSql())),
  )
  const runCaseProjects = distinct(
    await db
      .selectDistinct({ projectId: testRuns.projectId })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .where(and(eq(testRunCases.assignedTo, fromUserId), movableRunSql())),
  )
  const teamProjects = distinct(
    await db
      .selectDistinct({ projectId: testRuns.projectId })
      .from(runAssignees)
      .innerJoin(testRuns, eq(testRuns.id, runAssignees.testRunId))
      .where(and(eq(runAssignees.userId, fromUserId), movableRunSql())),
  )
  // The checks bulkUpdateCases, bulkAssignRunCases and setRunAssignees make, in the same terms.
  for (const projectId of libraryProjects) await assertBulkCasesAccess(actorId, projectId, 'assign')
  for (const projectId of runCaseProjects) await assertPermission(actorId, projectId, 'testRuns', 'execute')
  for (const projectId of teamProjects) await assertPermission(actorId, projectId, 'testRuns', 'edit')

  // BUG-419 (testlane-shared.mdc §1): not while a cross-project move job is moving cases out of a project where the user
  // holds library cases; they may change project under the Reassign. Nothing has moved, and no audit row is written.
  const moving = await findActiveCaseMovesOutOf(libraryProjects)
  if (moving.length > 0) {
    const movingKeys = (await db.select({ slug: projects.slug }).from(projects).where(inArray(projects.id, moving)))
      .map((p) => p.slug.toUpperCase())
      .sort()
    throw new JobInProgressError(
      `A background move of test cases in ${movingKeys.join(', ')} is still running. Try again when it finishes.`,
    )
  }

  const affected = [...new Set([...libraryProjects, ...runCaseProjects, ...teamProjects])]
  if (affected.length === 0) return
  // The target was checked active by the caller; here, a project_roles row in each project (assertAssignableMember).
  const memberOf = new Set(
    (
      await db
        .select({ projectId: projectRoles.projectId })
        .from(projectRoles)
        .where(and(eq(projectRoles.userId, toUserId), inArray(projectRoles.projectId, affected)))
    ).map((r) => r.projectId),
  )
  const missing = affected.filter((id) => !memberOf.has(id))
  if (missing.length === 0) return
  const keys = (await db.select({ slug: projects.slug }).from(projects).where(inArray(projects.id, missing)))
    .map((p) => p.slug.toUpperCase())
    .sort()
  throw new UserServiceError(
    `The target user is not an active member of: ${keys.join(', ')}. Add them to those projects first, then reassign.`,
    'ASSIGNEE_NOT_MEMBER',
  )
}

/**
 * Move a removed user's forward-looking work to another active user (SN-15). Not one transaction (BUG-331, Riley
 * 2026-10-30): a user can hold up to 125,000 cases across projects, moved in chunks, each step in its own transaction.
 * Instead it checks first (nothing moves on a refusal), and a failure after the check writes the `user.reassigned` row
 * with what moved (`partial: true`) and answers REASSIGN_INCOMPLETE; moved work is no longer the user's, so running it
 * again finishes the rest. `hooks` is a test seam only: the route never passes it.
 */
export async function reassignUserHoldings(
  input: {
    actorId: string
    fromUserId: string
    toUserId: string
  },
  hooks?: { beforeStep?: (step: ReassignStep) => Promise<void> },
): Promise<ReassignmentResult> {
  const { actorId, fromUserId, toUserId } = input
  const { orgId, level: actorLevel } = await assertGlobalAdmin(actorId)
  assertCanManageUser(actorLevel, await requireUserOrgLevel(fromUserId, orgId))

  if (fromUserId === toUserId) {
    throw new UserServiceError('Source and target user must differ.', 'USER_NOT_FOUND')
  }

  const [targetUser] = await db
    .select({ id: users.id, isActive: users.isActive })
    .from(users)
    .where(and(eq(users.id, toUserId), eq(users.orgId, orgId)))
    .limit(1)
  if (!targetUser?.isActive) {
    throw new UserServiceError('Target user must be an active account.', 'USER_NOT_FOUND')
  }

  await assertReassignPossible(actorId, fromUserId, toUserId)

  // BUG-418: each kept count is set from the read of its own step, so a failure before that read reports 0 for it.
  const result: ReassignmentResult = {
    libraryCasesReassigned: 0,
    libraryCasesKept: 0,
    runCasesReassigned: 0,
    runMembershipsReassigned: 0,
    runCasesKept: 0,
    runMembershipsKept: 0,
    skippedSealedRuns: [],
  }
  let step: ReassignStep = 'library'
  let failedProjectId: string | undefined
  let failedRunId: string | undefined

  try {
    await hooks?.beforeStep?.('library')
    // BUG-418: every library case the user holds, flagged movable or not by the movable-library-case predicate (not
    // the case Recycle Bin, not a project that isn't active, BUG-408). One read decides both what moves and what is
    // counted kept, so a project archived or restored meanwhile is counted once. Only ids and project ids are kept.
    const libraryRows = await db
      .select({
        id: testCases.id,
        projectId: testCases.projectId,
        movable: sql<number>`CASE WHEN ${movableLibraryCaseSql()} THEN 1 ELSE 0 END`,
      })
      .from(testCases)
      // WI-116: a case a job is still building isn't the user's yet (not moved, not counted kept).
      .where(and(eq(testCases.assignedTo, fromUserId), isNull(testCases.buildingJobId)))

    const libraryByProject = new Map<string, string[]>()
    for (const row of libraryRows) {
      if (Number(row.movable) !== 1) {
        result.libraryCasesKept += 1
        continue
      }
      const list = libraryByProject.get(row.projectId) ?? []
      list.push(row.id)
      libraryByProject.set(row.projectId, list)
    }

    for (const [projectId, ids] of libraryByProject) {
      failedProjectId = projectId
      for (let i = 0; i < ids.length; i += REASSIGN_CHUNK) {
        const chunk = ids.slice(i, i + REASSIGN_CHUNK)
        await bulkUpdateCases({
          actorId,
          projectId,
          caseIds: chunk,
          action: 'assign',
          assignedTo: toUserId,
        })
        result.libraryCasesReassigned += chunk.length
      }
    }

    step = 'runCases'
    failedProjectId = undefined
    await hooks?.beforeStep?.('runCases')
    // BUG-418: every run case the user holds, in one read by `assigned_to` (BUG-412: no second scan), flagged by the
    // movable-run predicate. Only `movable` rows are written; the rest stay with the user and are counted kept:
    // Closed and Archived runs (BUG-333), Recycle Bin and still-building runs (read-only, BUG-203), and runs in an
    // archived or deleting project (BUG-408). `listed` marks the Closed and Archived runs of active projects not in the
    // Recycle Bin, which the result names (`skippedSealedRuns`).
    const runCaseRows = await db
      .select({
        id: testRunCases.id,
        runId: testRunCases.testRunId,
        projectId: testRuns.projectId,
        status: testRuns.status,
        movable: sql<number>`CASE WHEN ${movableRunSql()} THEN 1 ELSE 0 END`,
        listed: sql<number>`CASE WHEN ${and(
          isNull(testRuns.recycledAt),
          inArray(testRuns.status, [...KEPT_RUN_STATUSES]),
          inActiveProjectSql(testRuns.projectId),
        )} THEN 1 ELSE 0 END`,
      })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .where(eq(testRunCases.assignedTo, fromUserId))

    const runCaseGroups = new Map<string, { projectId: string; ids: string[] }>()
    const listedRuns = new Map<string, { status: KeptRunStatus; caseCount: number }>()
    for (const row of runCaseRows) {
      if (Number(row.movable) !== 1) {
        result.runCasesKept += 1
        if (Number(row.listed) === 1 && isKeptRunStatus(row.status)) {
          const listed = listedRuns.get(row.runId) ?? { status: row.status, caseCount: 0 }
          listed.caseCount += 1
          listedRuns.set(row.runId, listed)
        }
        continue
      }
      let group = runCaseGroups.get(row.runId)
      if (!group) {
        group = { projectId: row.projectId, ids: [] }
        runCaseGroups.set(row.runId, group)
      }
      group.ids.push(row.id)
    }
    for (const [runId, listed] of listedRuns) {
      result.skippedSealedRuns.push({ runId, caseCount: listed.caseCount, status: listed.status })
    }

    for (const [runId, group] of runCaseGroups) {
      failedProjectId = group.projectId
      failedRunId = runId
      for (let i = 0; i < group.ids.length; i += REASSIGN_CHUNK) {
        const chunk = group.ids.slice(i, i + REASSIGN_CHUNK)
        await bulkAssignRunCases({
          actorId,
          projectId: group.projectId,
          runId,
          testRunCaseIds: chunk,
          assignedTo: toUserId,
        })
        result.runCasesReassigned += chunk.length
      }
    }

    step = 'memberships'
    failedProjectId = undefined
    failedRunId = undefined
    await hooks?.beforeStep?.('memberships')
    // BUG-418: every team slot the user holds, flagged by the movable-run predicate. BUG-335: only movable runs' teams
    // change: a Closed or Archived run's team keeps the original user, as its cases do (and BUG-408, a run in a project
    // that isn't active; and Recycle Bin or still-building runs); those slots are counted kept.
    const membershipRows = await db
      .select({
        runId: runAssignees.testRunId,
        projectId: testRuns.projectId,
        movable: sql<number>`CASE WHEN ${movableRunSql()} THEN 1 ELSE 0 END`,
      })
      .from(runAssignees)
      .innerJoin(testRuns, eq(testRuns.id, runAssignees.testRunId))
      .where(eq(runAssignees.userId, fromUserId))

    for (const row of membershipRows) {
      if (Number(row.movable) !== 1) {
        result.runMembershipsKept += 1
        continue
      }
      failedProjectId = row.projectId
      failedRunId = row.runId
      const current = await db
        .select({ userId: runAssignees.userId })
        .from(runAssignees)
        .where(eq(runAssignees.testRunId, row.runId))
      const nextIds = current
        .map((r) => r.userId)
        .filter((id) => id !== fromUserId)
      if (!nextIds.includes(toUserId)) nextIds.push(toUserId)
      await setRunAssignees({
        actorId,
        projectId: row.projectId,
        runId: row.runId,
        assigneeIds: nextIds,
        // BUG-332: only the target is validated; the other members (a disabled co-member included) stay as they are.
        validateOnlyAdded: true,
      })
      result.runMembershipsReassigned += 1
    }
  } catch (err) {
    // BUG-331: the summary row is written even so, with what moved, then the admin is told in the same words.
    const reason = err instanceof Error ? err.message : String(err)
    try {
      await recordAudit({
        orgId,
        entityType: 'user',
        entityId: fromUserId,
        action: 'user.reassigned',
        actorId,
        newValue: {
          toUserId,
          ...result,
          partial: true,
          failedStep: step,
          ...(failedProjectId ? { failedProjectId } : {}),
          ...(failedRunId ? { failedRunId } : {}),
          error: reason,
        },
      })
    } catch (auditErr) {
      // Best effort: never masks the original failure.
      logger.error('[UserService] could not record a partial reassign', {
        fromUserId,
        toUserId,
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      })
    }
    throw new UserServiceError(
      `Reassigned ${result.libraryCasesReassigned} library cases, ${result.runCasesReassigned} run cases and ${result.runMembershipsReassigned} team memberships, then stopped: ${reason}. Run Reassign again to finish; what already moved stays moved.`,
      'REASSIGN_INCOMPLETE',
    )
  }

  await recordAudit({
    orgId,
    entityType: 'user',
    entityId: fromUserId,
    action: 'user.reassigned',
    actorId,
    newValue: { toUserId, ...result },
  })

  return result
}

// ---------------------------------------------------------------------------
// Sign-in stamp and resend invite (N-BUG-2, N-WI-2)
// ---------------------------------------------------------------------------

/**
 * Stamp `last_login_at` on a successful sign-in (NextAuth `events.signIn`,
 * both providers). Never throws: a failed stamp must not block a sign-in.
 */
export async function recordUserSignIn(userId: string): Promise<void> {
  try {
    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId))
  } catch (err) {
    console.error('[recordUserSignIn] could not stamp last_login_at', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

export interface ResendInviteResult {
  inviteEmail: 'queued' | 'suppressed'
}

/**
 * Send the invite again to an active user who has never signed in (N-WI-2).
 * Same permission as inviting and Password: global admin plus the role
 * ceiling. Password invites end every unused invite token first, so only the
 * newest link works; SSO invites have no token.
 */
export async function resendInvite(input: {
  actorId: string
  userId: string
  /** The request came with an API token: the token role ceiling applies to the invitee's role. */
  viaApiToken?: boolean
}): Promise<ResendInviteResult> {
  const { actorId, userId } = input
  const actor = await assertGlobalAdmin(actorId)

  const [target] = await db
    .select({
      id: users.id,
      orgId: users.orgId,
      email: users.email,
      name: users.name,
      isActive: users.isActive,
      lastLoginAt: users.lastLoginAt,
      roleDefinitionId: users.roleDefinitionId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (!target || target.orgId !== actor.orgId) {
    throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
  }

  const targetLevel = await requireRoleLevel(target.roleDefinitionId)
  assertTokenRoleCeiling(input.viaApiToken, targetLevel, 'resend invites')
  assertCanManageUser(actor.level, targetLevel)

  if (target.id === DEMO_ADMIN_USER_ID) {
    throw new UserServiceError(
      'The break-glass account has no invite to resend.',
      'BREAK_GLASS_PROTECTED',
    )
  }
  if (!target.isActive) {
    throw new UserServiceError(
      'This user is disabled. Reactivate them before resending the invite.',
      'USER_INACTIVE',
    )
  }
  if (target.lastLoginAt) {
    throw new UserServiceError(
      'This user has already signed in, so there is no invite to resend.',
      'ALREADY_SIGNED_IN',
    )
  }

  const invitePath = planInviteAuthPath(target.email)
  if (invitePath === 'reject_non_sso') {
    throw new UserServiceError(
      'While SSO is enabled, only emails on the configured SSO domains can be invited. A password-only account would have no working sign-in path.',
      'NON_SSO_EMAIL_WHILE_SSO_ENFORCED',
    )
  }

  const tokens = await import('./AuthTokenService')
  const mail = {
    userId: target.id,
    email: target.email,
    name: target.name,
    orgId: target.orgId,
    actorId,
  }
  let inviteEmail: 'queued' | 'suppressed'
  if (invitePath === 'sso') {
    inviteEmail = (await tokens.sendSsoInviteEmail(mail)).status
  } else {
    await tokens.endUnusedInviteTokens(target.id)
    inviteEmail = (await tokens.sendInviteEmail(mail)).status
  }

  await recordAudit({
    orgId: target.orgId,
    entityType: 'user',
    entityId: target.id,
    action: 'user.invite_resent',
    actorId,
    newValue: { email: target.email, method: invitePath === 'sso' ? 'sso' : 'password' },
    metadata: { inviteEmail },
  })

  return { inviteEmail }
}
