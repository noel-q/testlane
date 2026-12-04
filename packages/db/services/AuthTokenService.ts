/**
 * AuthTokenService — hashed single-use invite / password-reset tokens (MAIL-2).
 *
 * Raw tokens are emailed; only sha256 hex is stored. Invite acceptance and
 * password-reset consumption share `consumeAuthToken` — same hash-and-consume
 * shape, distinguished only by the row's `purpose`.
 */

import { createHash, randomBytes } from 'node:crypto'
import bcryptjs from 'bcryptjs'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import {
  auditLog,
  authTokens,
  organisations,
  projectRoles,
  projects,
  roleDefinitions,
  users,
  type AuthTokenPurpose,
} from '../schema'
import { db } from '../src/index'
import { appBaseUrl } from '../src/app-url'
import { createId } from '../src/utils/id'
import { invalidatePasswordEpoch } from '../src/rbac/request-scope'
import { isOrgAdminLevel, isSuperAdminLevel } from '../src/rbac/assert-min-role'
import { publish as publishProvisioningEvent } from '../src/provisioning/provisioning-service'
import { enqueueEmail, normaliseEmail } from './EmailService'
import { renderEmailTemplate } from './email-templates'
import { DEMO_ADMIN_USER_ID, MIN_ADMIN_SET_PASSWORD_LENGTH, endPendingEmailChanges } from './UserService'
import { recordAudit } from './AuditService'

/** Invite links remain valid over a weekend. */
export const INVITE_TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7
/** Password-reset links expire after one day. */
export const PASSWORD_RESET_TOKEN_TTL_MS = 1000 * 60 * 60 * 24

const BCRYPT_COST = 12

export type AuthTokenServiceErrorCode =
  | 'INVALID_TOKEN'
  | 'TOKEN_USED'
  | 'TOKEN_EXPIRED'
  | 'INVALID_PASSWORD'
  | 'USER_NOT_FOUND'
  | 'BREAK_GLASS_PROTECTED'
  | 'ORG_INACTIVE'

export class AuthTokenServiceError extends Error {
  constructor(
    message: string,
    public readonly code: AuthTokenServiceErrorCode,
  ) {
    super(message)
    this.name = 'AuthTokenServiceError'
  }
}

/** sha256 hex of a raw link token: what the database keeps (also email change links, WI-139). */
export function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

/** A fresh raw link token, 32 random bytes as base64url. */
export function mintRawToken(): string {
  return randomBytes(32).toString('base64url')
}

export async function createAuthToken(input: {
  userId: string
  purpose: AuthTokenPurpose
}): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = mintRawToken()
  const ttl =
    input.purpose === 'invite' ? INVITE_TOKEN_TTL_MS : PASSWORD_RESET_TOKEN_TTL_MS
  const expiresAt = new Date(Date.now() + ttl)

  await db.insert(authTokens).values({
    id: createId(),
    userId: input.userId,
    tokenHash: hashToken(rawToken),
    purpose: input.purpose,
    expiresAt,
    usedAt: null,
  })

  return { rawToken, expiresAt }
}

/**
 * Mint an invite token and enqueue the invitation email. Returns the queue
 * status: `suppressed` means the address is on the suppression list and no
 * email will go out.
 */
export async function sendInviteEmail(input: {
  userId: string
  email: string
  name: string
  orgId: string
  actorId: string
}): Promise<{ status: 'queued' | 'suppressed' }> {
  const { rawToken } = await createAuthToken({
    userId: input.userId,
    purpose: 'invite',
  })
  const link = `${appBaseUrl()}/reset-password?token=${encodeURIComponent(rawToken)}&purpose=invite`
  const rendered = await renderEmailTemplate('auth.invite', {
    name: input.name,
    link,
    expiresInDays: 7,
  }, input.orgId)

  const { status } = await enqueueEmail({
    to: input.email,
    subject: rendered.subject,
    bodyText: rendered.bodyText,
    bodyHtml: rendered.bodyHtml,
    templateKey: 'auth.invite',
    orgId: input.orgId,
    relatedEntityType: 'user',
    relatedEntityId: input.userId,
    actorId: input.actorId,
  })
  return { status }
}

/** SSO-managed invite — no reset token, no temp password. Returns the queue status. */
export async function sendSsoInviteEmail(input: {
  userId: string
  email: string
  name: string
  orgId: string
  actorId: string
}): Promise<{ status: 'queued' | 'suppressed' }> {
  const loginUrl = `${appBaseUrl()}/login`
  const rendered = await renderEmailTemplate('auth.invite-sso', {
    name: input.name,
    loginUrl,
  }, input.orgId)
  const { status } = await enqueueEmail({
    to: input.email,
    subject: rendered.subject,
    bodyText: rendered.bodyText,
    bodyHtml: rendered.bodyHtml,
    templateKey: 'auth.invite-sso',
    orgId: input.orgId,
    relatedEntityType: 'user',
    relatedEntityId: input.userId,
    actorId: input.actorId,
  })
  return { status }
}

/**
 * End every unused invite token for a user (N-WI-2), so only the link minted
 * next works. A JS Date through drizzle, never SQL NOW(): consumeAuthToken
 * compares expiresAt with Date.now(), and a session-time-zone NOW() is off by
 * the zone offset. A second back, because the column rounds to whole seconds
 * and could otherwise leave a link alive for half a one.
 */
export async function endUnusedInviteTokens(userId: string): Promise<void> {
  await db
    .update(authTokens)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(
      and(
        eq(authTokens.userId, userId),
        eq(authTokens.purpose, 'invite'),
        isNull(authTokens.usedAt),
      ),
    )
}

/**
 * Request a password-reset email. Always resolves successfully from the
 * caller's perspective — does not reveal whether the email exists.
 */
export async function requestPasswordReset(input: {
  email: string
}): Promise<{ ok: true }> {
  const email = normaliseEmail(input.email)
  const [user] = await db
    .select({
      id: users.id,
      orgId: users.orgId,
      name: users.name,
      email: users.email,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)

  if (user?.isActive && user.id !== DEMO_ADMIN_USER_ID) {
    const { rawToken } = await createAuthToken({
      userId: user.id,
      purpose: 'password_reset',
    })
    const link = `${appBaseUrl()}/reset-password?token=${encodeURIComponent(rawToken)}`
    const rendered = await renderEmailTemplate('auth.password_reset', {
      name: user.name,
      link,
      expiresInHours: 24,
    }, user.orgId)

    await enqueueEmail({
      to: user.email,
      subject: rendered.subject,
      bodyText: rendered.bodyText,
      bodyHtml: rendered.bodyHtml,
      templateKey: 'auth.password_reset',
      orgId: user.orgId,
      relatedEntityType: 'user',
      relatedEntityId: user.id,
      actorId: null,
    })
  }

  return { ok: true }
}

/** The stored row for a raw token, or null. Reads only: never consumes, extends or logs it. */
async function findTokenRow(rawToken: string) {
  const [row] = await db
    .select({
      id: authTokens.id,
      userId: authTokens.userId,
      purpose: authTokens.purpose,
      expiresAt: authTokens.expiresAt,
      usedAt: authTokens.usedAt,
    })
    .from(authTokens)
    .where(eq(authTokens.tokenHash, hashToken(rawToken)))
    .limit(1)
  return row ?? null
}

function assertTokenUsable(row: { usedAt: Date | null; expiresAt: Date }): void {
  if (row.usedAt) {
    throw new AuthTokenServiceError(
      'This link has already been used.',
      'TOKEN_USED',
    )
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new AuthTokenServiceError('This link has expired.', 'TOKEN_EXPIRED')
  }
}

/** The token's user with what the invite and org checks need. */
async function findTokenUser(userId: string) {
  const [user] = await db
    .select({
      id: users.id,
      orgId: users.orgId,
      name: users.name,
      email: users.email,
      isActive: users.isActive,
      roleName: roleDefinitions.name,
      level: roleDefinitions.level,
      orgName: organisations.name,
      orgIsActive: organisations.isActive,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .innerJoin(organisations, eq(organisations.id, users.orgId))
    .where(eq(users.id, userId))
    .limit(1)
  return user ?? null
}

/**
 * BUG-261: a disabled user's links don't work, and answer like an expired one.
 * WI-109: an inactive org's users can't sign in (Super Admins exempt, as
 * verify-credentials.ts), so its invites are refused until it is reactivated.
 */
function assertUserCanUseLink(
  user: { isActive: boolean; level: number; orgIsActive: boolean },
  purpose: AuthTokenPurpose,
): void {
  if (!user.isActive) {
    throw new AuthTokenServiceError('This link has expired.', 'TOKEN_EXPIRED')
  }
  if (purpose === 'invite' && !user.orgIsActive && !isSuperAdminLevel(user.level)) {
    throw new AuthTokenServiceError(
      "This organisation isn't active in Testlane.",
      'ORG_INACTIVE',
    )
  }
}

/** Trimmed, with every run of whitespace as one space: two names equal under this aren't a name change. */
function comparableName(name: string): string {
  return name.trim().replace(/\s+/g, ' ')
}

export interface InviteDetails {
  email: string
  name: string
  orgName: string
  roleName: string
  /** 'all' when the role sees every project in the org (org admin level). */
  projectAccess: 'all' | string[]
  /** The actor of the newest invite or resend audit row; null when there is none. */
  invitedBy: string | null
  expiresAt: Date
}

/**
 * N-WI-3: what the Accept invitation page shows, read from an invite link's
 * token without consuming it. Only invite tokens answer: a reset token is
 * INVALID_TOKEN, so the page can't be used to learn an account's email.
 */
export async function getInviteDetails(rawToken: string): Promise<InviteDetails> {
  const row = await findTokenRow(rawToken)
  if (!row || row.purpose !== 'invite' || row.userId === DEMO_ADMIN_USER_ID) {
    throw new AuthTokenServiceError('This link is invalid.', 'INVALID_TOKEN')
  }
  assertTokenUsable(row)

  const user = await findTokenUser(row.userId)
  if (!user) {
    throw new AuthTokenServiceError('This link is invalid.', 'INVALID_TOKEN')
  }
  assertUserCanUseLink(user, row.purpose)

  let projectAccess: InviteDetails['projectAccess'] = 'all'
  if (!isOrgAdminLevel(user.level)) {
    // The listAccessibleProjectIds filter: the user's own org, active projects only.
    const rows = await db
      .select({ name: projects.name })
      .from(projects)
      .innerJoin(projectRoles, eq(projectRoles.projectId, projects.id))
      .where(
        and(
          eq(projects.orgId, user.orgId),
          eq(projects.status, 'active'),
          eq(projectRoles.userId, user.id),
        ),
      )
      .orderBy(asc(projects.name))
    projectAccess = rows.map((r) => r.name)
  }

  const [inviter] = await db
    .select({ name: users.name })
    .from(auditLog)
    .innerJoin(users, eq(users.id, auditLog.actorId))
    .where(
      and(
        eq(auditLog.entityType, 'user'),
        eq(auditLog.entityId, user.id),
        inArray(auditLog.action, ['user.invited', 'user.invite_resent']),
      ),
    )
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(1)

  return {
    email: user.email,
    name: user.name,
    orgName: user.orgName,
    roleName: user.roleName,
    projectAccess,
    invitedBy: inviter?.name ?? null,
    expiresAt: row.expiresAt,
  }
}

/**
 * Consume an invite or password-reset token and set a new password.
 * Unified path for both purposes — the row's purpose is not caller-selected.
 * `name` (N-WI-3) is applied only when accepting an invite.
 */
export async function consumeAuthToken(input: {
  rawToken: string
  newPassword: string
  name?: string
}): Promise<{ purpose: AuthTokenPurpose }> {
  if (input.newPassword.length < MIN_ADMIN_SET_PASSWORD_LENGTH) {
    throw new AuthTokenServiceError(
      `Password must be at least ${MIN_ADMIN_SET_PASSWORD_LENGTH} characters.`,
      'INVALID_PASSWORD',
    )
  }

  const row = await findTokenRow(input.rawToken)
  if (!row) {
    throw new AuthTokenServiceError('This link is invalid.', 'INVALID_TOKEN')
  }
  assertTokenUsable(row)
  if (row.userId === DEMO_ADMIN_USER_ID) {
    throw new AuthTokenServiceError(
      "This account's password is managed by the DEMO_USER_PASSWORD environment variable.",
      'BREAK_GLASS_PROTECTED',
    )
  }

  const target = await findTokenUser(row.userId)
  if (!target) {
    throw new AuthTokenServiceError('User not found.', 'USER_NOT_FOUND')
  }
  assertUserCanUseLink(target, row.purpose)

  const nextName = row.purpose === 'invite' ? input.name?.trim() : undefined
  // A difference only in whitespace isn't a change; a real change stores the trimmed input as typed.
  const nameChanged =
    nextName !== undefined && nextName.length > 0 && comparableName(nextName) !== comparableName(target.name)

  // Hashed before the transaction opens, so it isn't held open for the ~0.3 s a hash takes (WI-80).
  const passwordHash = await bcryptjs.hash(input.newPassword, BCRYPT_COST)
  const now = new Date()
  await db.transaction(async (tx) => {
    // Re-check unused inside the transaction, then stamp used_at.
    // (Do not eq()-compare usedAt to `now` afterwards — MySQL DATETIME drops ms.)
    const [unused] = await tx
      .select({ id: authTokens.id })
      .from(authTokens)
      .where(and(eq(authTokens.id, row.id), isNull(authTokens.usedAt)))
      .limit(1)
    if (!unused) {
      throw new AuthTokenServiceError(
        'This link has already been used.',
        'TOKEN_USED',
      )
    }

    await tx
      .update(authTokens)
      .set({ usedAt: now })
      .where(eq(authTokens.id, row.id))

    // BUG-261: never re-enables an account; a disabled user was refused above.
    await tx
      .update(users)
      .set({
        passwordHash,
        passwordChangedAt: now,
        passwordExpiryWarnedAt: null,
        passwordEpoch: sql`${users.passwordEpoch} + 1`,
        ...(nameChanged ? { name: nextName } : {}),
      })
      .where(eq(users.id, target.id))
    // WI-139: a new password ends a pending email change (only that: the user's other links stay as they were).
    await endPendingEmailChanges(tx, target.id)
  })

  invalidatePasswordEpoch(target.id)

  await recordAudit({
    orgId: target.orgId,
    entityType: 'user',
    entityId: target.id,
    action: 'user.password_changed',
    actorId: target.id,
    newValue: {
      viaToken: true,
      purpose: row.purpose,
      selfService: row.purpose === 'password_reset',
      ...(nameChanged ? { nameChanged: true } : {}),
    },
  })

  // IAM hears the corrected name, as updateOwnName does.
  if (nameChanged) {
    void publishProvisioningEvent({
      action: 'access.updated',
      user: { id: target.id, email: target.email, name: nextName },
      role: target.roleName,
    })
  }

  // Decision 3: confirmation only for reset-token consumption, not invite accept,
  // and never for admin-forced setUserPassword.
  if (row.purpose === 'password_reset') {
    const rendered = await renderEmailTemplate('auth.password_changed', {
      name: target.name,
      via: 'reset_link',
      changedAt: now,
    }, target.orgId)
    await enqueueEmail({
      to: target.email,
      subject: rendered.subject,
      bodyText: rendered.bodyText,
      bodyHtml: rendered.bodyHtml,
      templateKey: 'auth.password_changed',
      orgId: target.orgId,
      relatedEntityType: 'user',
      relatedEntityId: target.id,
      actorId: target.id,
    })
  }

  return { purpose: row.purpose }
}
