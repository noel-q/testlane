/**
 * EmailChangeService — a user changes their own sign-in email (WI-139).
 *
 * The request proves the current password and mails a one-time link to the new address; nothing
 * changes until that link is confirmed. The confirm makes the change, ends every session of the
 * account, tells the old address, writes the Audit Trail and tells IAM. Nobody learns from either
 * step whether an address already has a Testlane account (E5): a taken address answers like a sent one.
 *
 * Pending changes live in `email_change_requests`, not `auth_tokens`: every `auth_tokens` purpose
 * sets a password (`consumeAuthToken`).
 */

import bcryptjs from 'bcryptjs'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { emailChangeRequests, users } from '../schema'
import { db } from '../src/index'
import { appBaseUrl } from '../src/app-url'
import { createId } from '../src/utils/id'
import { invalidatePasswordEpoch } from '../src/rbac/request-scope'
import { ACCOUNT_FAILURE_LIMIT, assertNotLimited, assertWithinRateLimit, clearLimit, recordFailure } from '../src/auth/rate-limit'
import { planInviteAuthPath } from '../src/auth/sso-domain'
import { publish as publishProvisioningEvent } from '../src/provisioning/provisioning-service'
import { actionForUserUpdate } from '../src/provisioning/provisioning-types'
import { recordAudit } from './AuditService'
import { hashToken, mintRawToken } from './AuthTokenService'
import { enqueueEmail } from './EmailService'
import {
  renderEmailChangeConfirmation,
  renderEmailChangedNotice,
  renderEmailChangeRequestedNotice,
} from './email-templates'
import {
  DEMO_ADMIN_USER_ID,
  emailTakenError,
  endUnusedAuthLinks,
  findUserIdByEmail,
  getUserSummary,
  isDuplicateKeyError,
  normalizeEmail,
} from './UserService'

/** Confirmation links work for one day. */
export const EMAIL_CHANGE_TTL_HOURS = 24
const EMAIL_CHANGE_TTL_MS = 1000 * 60 * 60 * EMAIL_CHANGE_TTL_HOURS

const SSO_ONLY_MESSAGE = 'Your sign-in email comes from Enterprise SSO. Ask your Testlane administrator to change it.'

export type EmailChangeServiceErrorCode =
  | 'BREAK_GLASS_PROTECTED'
  | 'USER_NOT_FOUND'
  | 'NO_TESTLANE_PASSWORD'
  | 'WRONG_PASSWORD'
  | 'SAME_EMAIL'
  | 'NON_SSO_EMAIL_WHILE_SSO_ENFORCED'
  | 'MAIL_UNAVAILABLE'
  | 'INVALID_TOKEN'
  | 'TOKEN_USED'
  | 'TOKEN_EXPIRED'

export class EmailChangeServiceError extends Error {
  constructor(
    message: string,
    public readonly code: EmailChangeServiceErrorCode,
  ) {
    super(message)
    this.name = 'EmailChangeServiceError'
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A user as both steps check them. */
async function findAccount(userId: string) {
  const [row] = await db
    .select({
      id: users.id,
      orgId: users.orgId,
      name: users.name,
      email: users.email,
      passwordHash: users.passwordHash,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row ?? null
}

/** E1: the break-glass account and SSO-only accounts can't change their email here. */
function assertCanChangeOwnEmail(user: { id: string; passwordHash: string | null }): void {
  if (user.id === DEMO_ADMIN_USER_ID) {
    throw new EmailChangeServiceError("The break-glass account's email can't be changed.", 'BREAK_GLASS_PROTECTED')
  }
  if (!user.passwordHash) {
    throw new EmailChangeServiceError(SSO_ONLY_MESSAGE, 'NO_TESTLANE_PASSWORD')
  }
}

/** While SSO is enforced, an address off the SSO domains is refused. Depends only on the domain. */
function assertSsoDomainRule(email: string): void {
  if (planInviteAuthPath(email) === 'reject_non_sso') {
    throw new EmailChangeServiceError(
      "While SSO is enabled, a user's email must be on one of the SSO domains.",
      'NON_SSO_EMAIL_WHILE_SSO_ENFORCED',
    )
  }
}

/** End a user's unused requests, so only the link minted next works (E3). A JS Date, as endUnusedAuthLinks. */
async function endUnusedRequests(tx: Tx | typeof db, userId: string): Promise<void> {
  await tx
    .update(emailChangeRequests)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(and(eq(emailChangeRequests.userId, userId), isNull(emailChangeRequests.usedAt)))
}

function affectedRows(result: unknown): number {
  const header = (Array.isArray(result) ? result[0] : result) as { affectedRows?: number } | undefined
  return Number(header?.affectedRows ?? 0)
}

/**
 * Ask to change your own sign-in email (E1-E6, E8). `newEmail` comes trimmed and lowercased from the
 * route's schema. Resolves with nothing whether a link went out or the address was taken, so the
 * caller can't tell the two apart.
 */
export async function requestOwnEmailChange(input: {
  actorId: string
  currentPassword: string
  newEmail: string
}): Promise<void> {
  const { actorId, currentPassword } = input
  const newEmail = normalizeEmail(input.newEmail)

  if (actorId === DEMO_ADMIN_USER_ID) {
    throw new EmailChangeServiceError("The break-glass account's email can't be changed.", 'BREAK_GLASS_PROTECTED')
  }
  const user = await findAccount(actorId)
  if (!user || !user.isActive) {
    throw new EmailChangeServiceError('User not found.', 'USER_NOT_FOUND')
  }
  // Refused before the limiters, as the password change (BUG-234): never counts as a wrong password.
  assertCanChangeOwnEmail(user)

  // E2: every request counts, then failed password checks have their own counter. RateLimitError → 429.
  assertWithinRateLimit(`emailchange:req:${actorId}`)
  const limitKey = `emailchange:acct:${actorId}`
  assertNotLimited(limitKey, ACCOUNT_FAILURE_LIMIT)
  if (!(await bcryptjs.compare(currentPassword, user.passwordHash!))) {
    recordFailure(limitKey)
    throw new EmailChangeServiceError('Current password is incorrect.', 'WRONG_PASSWORD')
  }
  clearLimit(limitKey)

  if (newEmail === normalizeEmail(user.email)) {
    throw new EmailChangeServiceError("That's already your sign-in email.", 'SAME_EMAIL')
  }
  assertSsoDomainRule(newEmail)
  // E5: a taken address answers as if sent; no row, no mail, no audit row.
  if (await findUserIdByEmail(newEmail, actorId)) return

  const rawToken = mintRawToken()
  const requestId = createId()
  await db.transaction(async (tx) => {
    await endUnusedRequests(tx, actorId)
    await tx.insert(emailChangeRequests).values({
      id: requestId,
      userId: actorId,
      newEmail,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS),
      usedAt: null,
    })
  })

  // The link is the request's purpose: if it can't be queued, the row ends and the caller hears so.
  // `suppressed` (a bounced address) counts as sent: the user can try another address.
  try {
    const rendered = renderEmailChangeConfirmation({
      name: user.name,
      newEmail,
      link: `${appBaseUrl()}/confirm-email?token=${encodeURIComponent(rawToken)}`,
      expiresInHours: EMAIL_CHANGE_TTL_HOURS,
    })
    await enqueueEmail({
      to: newEmail,
      ...rendered,
      templateKey: 'auth.email_change_confirm',
      orgId: user.orgId,
      relatedEntityType: 'user',
      relatedEntityId: actorId,
      actorId,
    })
  } catch (error) {
    await endUnusedRequests(db, actorId)
    console.error('[requestOwnEmailChange] confirmation email could not be queued', {
      userId: actorId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new EmailChangeServiceError("We couldn't send the confirmation email. Try again later.", 'MAIL_UNAVAILABLE')
  }

  await recordAudit({
    orgId: user.orgId,
    entityType: 'user',
    entityId: actorId,
    action: 'user.email_change_requested',
    actorId,
    newValue: { email: newEmail },
  })

  // E6: the old address hears at once. Best-effort: logged without the address, never an error.
  try {
    const rendered = renderEmailChangeRequestedNotice({
      name: user.name,
      newEmail,
      expiresInHours: EMAIL_CHANGE_TTL_HOURS,
    })
    await enqueueEmail({
      to: user.email,
      ...rendered,
      templateKey: 'auth.email_change_requested',
      orgId: user.orgId,
      relatedEntityType: 'user',
      relatedEntityId: actorId,
      actorId,
    })
  } catch (error) {
    console.error('[requestOwnEmailChange] email-change-requested notice could not be queued', {
      userId: actorId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Confirm an email change from the link (E3, E5, E7-E9). Needs no session: the token is the proof.
 * The change, the epoch bump (every session ends), the links ending and the audit row commit together.
 */
export async function confirmOwnEmailChange(input: { rawToken: string }): Promise<{ email: string }> {
  const [request] = await db
    .select({
      id: emailChangeRequests.id,
      userId: emailChangeRequests.userId,
      newEmail: emailChangeRequests.newEmail,
      expiresAt: emailChangeRequests.expiresAt,
      usedAt: emailChangeRequests.usedAt,
    })
    .from(emailChangeRequests)
    .where(eq(emailChangeRequests.tokenHash, hashToken(input.rawToken)))
    .limit(1)

  if (!request) {
    throw new EmailChangeServiceError('This link is invalid.', 'INVALID_TOKEN')
  }
  if (request.usedAt) {
    throw new EmailChangeServiceError('This link has already been used.', 'TOKEN_USED')
  }
  if (request.expiresAt.getTime() <= Date.now()) {
    throw new EmailChangeServiceError('This link has expired.', 'TOKEN_EXPIRED')
  }

  const user = await findAccount(request.userId)
  // A disabled user's links answer like an expired one (BUG-261).
  if (!user || !user.isActive) {
    throw new EmailChangeServiceError('This link has expired.', 'TOKEN_EXPIRED')
  }
  assertCanChangeOwnEmail(user)
  const newEmail = request.newEmail
  assertSsoDomainRule(newEmail)
  if (await findUserIdByEmail(newEmail, user.id)) throw emailTakenError()

  const changedAt = new Date()
  try {
    await db.transaction(async (tx) => {
      // Single use, even when two confirms race: only one stamps the row.
      const stamped = await tx
        .update(emailChangeRequests)
        .set({ usedAt: changedAt })
        .where(and(eq(emailChangeRequests.id, request.id), isNull(emailChangeRequests.usedAt)))
      if (affectedRows(stamped) !== 1) {
        throw new EmailChangeServiceError('This link has already been used.', 'TOKEN_USED')
      }
      await tx
        .update(users)
        .set({ email: newEmail, passwordEpoch: sql`${users.passwordEpoch} + 1` })
        .where(eq(users.id, user.id))
      // The user's other email change links and unused invite and reset links end (E7).
      await endUnusedAuthLinks(tx, user.id)
      await recordAudit(
        {
          orgId: user.orgId,
          entityType: 'user',
          entityId: user.id,
          action: 'user.email_changed',
          actorId: user.id,
          oldValue: { email: user.email },
          newValue: { email: newEmail, selfService: true },
        },
        tx,
      )
    })
  } catch (err) {
    // Taken between the check and the write: the unique index decides.
    if (isDuplicateKeyError(err)) throw emailTakenError()
    throw err
  }

  invalidatePasswordEpoch(user.id)

  // E6: the BUG-270 notice to the old address, "by you". Best-effort after the commit.
  try {
    const rendered = renderEmailChangedNotice({
      name: user.name,
      oldEmail: user.email,
      newEmail,
      actorName: user.name,
      changedAt,
      bySelf: true,
    })
    await enqueueEmail({
      to: user.email,
      ...rendered,
      templateKey: 'auth.email_changed',
      orgId: user.orgId,
      relatedEntityType: 'user',
      relatedEntityId: user.id,
      actorId: user.id,
    })
  } catch (error) {
    console.error('[confirmOwnEmailChange] email-changed notice could not be queued', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  // E9: IAM hears the new address, as after an admin's change (WI-120).
  void publishProvisioningEvent({
    action: actionForUserUpdate(false),
    user: { id: user.id, email: newEmail, name: user.name },
    role: (await getUserSummary(user.id)).roleName,
  })

  return { email: newEmail }
}
