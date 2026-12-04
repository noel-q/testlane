import bcryptjs from 'bcryptjs'
import { eq, sql } from 'drizzle-orm'
import { organisations, roleDefinitions, users } from '../../schema'
import { getDb } from '../index'
import { recordAudit } from '../../services/AuditService'
import { ids } from '../seed/ids'
import { readCasEnabledFromEnv } from './sso-domain'
import { signInMetadata, type SignInContext } from './sign-in-context'

export { readCasEnabledFromEnv as readCasEnabledEnv } from './sso-domain'

/** Stable seed id — guard on this, not email (matches UserService). */
const DEMO_ADMIN_USER_ID = ids.users.demoAdmin

/** Password lifetime before sign-in is refused (MAIL-2c). */
export const PASSWORD_EXPIRY_MS = 1000 * 60 * 60 * 24 * 182 // ~6 months
/** Warn on sign-in this long before expiry. */
export const PASSWORD_EXPIRY_WARN_MS = 1000 * 60 * 60 * 24 * 14 // 14 days

export type VerifyCredentialsSuccess = {
  ok: true
  id: string
  orgId: string
  name: string
  email: string
  roleDefinitionId: string
  roleName: string
  passwordEpoch: number
  /** Days until expiry; null when not approaching / exempt. */
  passwordExpiresInDays: number | null
}

export type VerifyCredentialsFailure = {
  ok: false
  reason: 'invalid' | 'password_expired' | 'sso_enforced'
}

export type VerifyCredentialsResult = VerifyCredentialsSuccess | VerifyCredentialsFailure


export function isBreakGlassUserId(userId: string): boolean {
  return userId === DEMO_ADMIN_USER_ID
}

export type SsoPasswordGate =
  | { action: 'allow' }
  | { action: 'allow_break_glass' }
  | { action: 'reject'; reason: 'sso_enforced' }

/** Pure gate used by verifyCredentials — unit-tested without DB. */
export function evaluateSsoPasswordGate(
  casEnabled: boolean,
  userId: string,
): SsoPasswordGate {
  if (!casEnabled) return { action: 'allow' }
  if (isBreakGlassUserId(userId)) return { action: 'allow_break_glass' }
  return { action: 'reject', reason: 'sso_enforced' }
}

export function ssoEnforcedFailureMetadata(email: string) {
  return {
    method: 'password' as const,
    email,
    reason: 'sso_enforced' as const,
    failureReason:
      'Password login is disabled while SSO is enabled; this account must sign in via SSO',
  }
}

export function breakGlassGrantMetadata(email: string) {
  return {
    method: 'password' as const,
    email,
    breakGlass: true as const,
  }
}

function passwordAgeAnchor(passwordChangedAt: Date | null, createdAt: Date): Date {
  return passwordChangedAt ?? createdAt
}

export function isPasswordExpired(
  passwordChangedAt: Date | null,
  createdAt: Date,
  userId: string,
  now = new Date(),
): boolean {
  if (userId === DEMO_ADMIN_USER_ID) return false
  const anchor = passwordAgeAnchor(passwordChangedAt, createdAt)
  return now.getTime() - anchor.getTime() >= PASSWORD_EXPIRY_MS
}

export function passwordExpiresInDays(
  passwordChangedAt: Date | null,
  createdAt: Date,
  userId: string,
  now = new Date(),
): number | null {
  if (userId === DEMO_ADMIN_USER_ID) return null
  const anchor = passwordAgeAnchor(passwordChangedAt, createdAt)
  const expiresAt = anchor.getTime() + PASSWORD_EXPIRY_MS
  const remainingMs = expiresAt - now.getTime()
  if (remainingMs < 0) return 0
  if (remainingMs > PASSWORD_EXPIRY_WARN_MS) return null
  return Math.ceil(remainingMs / (1000 * 60 * 60 * 24))
}

type InspectOptions = {
  /** When false, skip audit_log writes (login-probe). Default true. */
  audit?: boolean
  /** WI-118: the sign-in's IP address and user agent, stored on its audit row. */
  requestContext?: SignInContext
}

/**
 * Verify a login attempt against the users table.
 *
 * Returns a discriminated result so authorize() / login-probe can surface
 * `password_expired` distinctly from bad credentials (MAIL-2c).
 * Never throws for invalid credentials.
 *
 * When CAS_ENABLED is true, only DEMO_ADMIN_USER_ID may password-login
 * (break-glass); every other account is rejected before the password hash check.
 *
 * AUDIT-16/17: records `user.login`/`user.login_failed` when `audit` is true
 * (default) and a real user row was found.
 */
export async function verifyCredentials(
  email: string,
  password: string,
  options: InspectOptions = {},
): Promise<VerifyCredentialsResult> {
  const audit = options.audit !== false
  const at = signInMetadata(options.requestContext)
  const [user] = await getDb()
    .select({
      id: users.id,
      orgId: users.orgId,
      name: users.name,
      email: users.email,
      roleDefinitionId: users.roleDefinitionId,
      roleName: roleDefinitions.name,
      // WI-109: an inactive org's users can't sign in (Super Admins exempt).
      isActive: sql<boolean>`${users.isActive} AND (${organisations.isActive} OR ${roleDefinitions.level} = 0)`.mapWith(Boolean),
      passwordHash: users.passwordHash,
      passwordEpoch: users.passwordEpoch,
      passwordChangedAt: users.passwordChangedAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .innerJoin(organisations, eq(organisations.id, users.orgId))
    .where(eq(users.email, email))
    .limit(1)

  if (!user) return { ok: false, reason: 'invalid' }

  if (!user.isActive) {
    if (audit) {
      await recordAudit({
        orgId: user.orgId,
        entityType: 'user',
        entityId: user.id,
        action: 'user.login_failed',
        actorId: user.id,
        metadata: { method: 'password', email, reason: 'inactive', ...at },
      })
    }
    return { ok: false, reason: 'invalid' }
  }
  if (!user.passwordHash) {
    if (audit) {
      await recordAudit({
        orgId: user.orgId,
        entityType: 'user',
        entityId: user.id,
        action: 'user.login_failed',
        actorId: user.id,
        metadata: { method: 'password', email, reason: 'no_password_set', ...at },
      })
    }
    return { ok: false, reason: 'invalid' }
  }

  // SSO break-glass enforcement — before bcrypt (fail fast). Dark when CAS_ENABLED unset/false.
  const ssoGate = evaluateSsoPasswordGate(readCasEnabledFromEnv(), user.id)
  if (ssoGate.action === 'reject') {
    if (audit) {
      await recordAudit({
        orgId: user.orgId,
        entityType: 'user',
        entityId: user.id,
        action: 'user.login_failed',
        actorId: user.id,
        metadata: { ...ssoEnforcedFailureMetadata(email), ...at },
      })
    }
    return { ok: false, reason: 'sso_enforced' }
  }

  // Async: compareSync at cost 12 blocks the event loop for ~0.3 s per attempt (BUG-184).
  const valid = await bcryptjs.compare(password, user.passwordHash)
  if (!valid) {
    if (audit) {
      await recordAudit({
        orgId: user.orgId,
        entityType: 'user',
        entityId: user.id,
        action: 'user.login_failed',
        actorId: user.id,
        metadata: { method: 'password', email, reason: 'wrong_password', ...at },
      })
    }
    return { ok: false, reason: 'invalid' }
  }

  if (isPasswordExpired(user.passwordChangedAt, user.createdAt, user.id)) {
    if (audit) {
      await recordAudit({
        orgId: user.orgId,
        entityType: 'user',
        entityId: user.id,
        action: 'user.login_failed',
        actorId: user.id,
        metadata: { method: 'password', email, reason: 'password_expired', ...at },
      })
    }
    return { ok: false, reason: 'password_expired' }
  }

  if (audit) {
    await recordAudit({
      orgId: user.orgId,
      entityType: 'user',
      entityId: user.id,
      action: 'user.login',
      actorId: user.id,
      metadata: {
        ...(ssoGate.action === 'allow_break_glass' ? breakGlassGrantMetadata(email) : { method: 'password' as const, email }),
        ...at,
      },
    })
  }

  return {
    ok: true,
    id: user.id,
    orgId: user.orgId,
    name: user.name,
    email: user.email,
    roleDefinitionId: user.roleDefinitionId,
    roleName: user.roleName,
    passwordEpoch: user.passwordEpoch,
    passwordExpiresInDays: passwordExpiresInDays(
      user.passwordChangedAt,
      user.createdAt,
      user.id,
    ),
  }
}
