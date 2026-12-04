import { eq, sql } from 'drizzle-orm'
import { organisations, roleDefinitions, users } from '../../schema'
import { getDb } from '../index'
import { recordAudit } from '../../services/AuditService'
import { signInMetadata, type SignInContext } from './sign-in-context'

export type ResolveCasUserSuccess = {
  ok: true
  id: string
  orgId: string
  name: string
  email: string
  roleDefinitionId: string
  roleName: string
  passwordEpoch: number
  /** Always null for SSO — password expiry does not apply. */
  passwordExpiresInDays: null
}

export type ResolveCasUserFailure = {
  ok: false
  reason: 'user_not_found' | 'user_inactive'
  email: string
}

export type ResolveCasUserResult = ResolveCasUserSuccess | ResolveCasUserFailure

/**
 * Authorize an IAM-validated identity against Testlane's users table (Model B).
 * No auto-create. Email must already be lowercased by the caller.
 */
export async function resolveCasUserByEmail(email: string, requestContext?: SignInContext): Promise<ResolveCasUserResult> {
  const normalized = email.trim().toLowerCase()
  // WI-118: the sign-in's IP address and user agent on every row this writes.
  const at = signInMetadata(requestContext)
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
      passwordEpoch: users.passwordEpoch,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .innerJoin(organisations, eq(organisations.id, users.orgId))
    .where(eq(users.email, normalized))
    .limit(1)

  if (!user) {
    await recordAudit({
      entityType: 'user',
      entityId: 'unknown',
      action: 'user.login_failed',
      actorId: null,
      metadata: {
        method: 'sso',
        email: normalized,
        reason: 'user_not_found',
        failureReason: `SSO identity has no Testlane account (email=${normalized})`,
        ...at,
      },
    })
    return { ok: false, reason: 'user_not_found', email: normalized }
  }

  if (!user.isActive) {
    await recordAudit({
      orgId: user.orgId,
      entityType: 'user',
      entityId: user.id,
      action: 'user.login_failed',
      actorId: user.id,
      metadata: {
        method: 'sso',
        email: normalized,
        reason: 'inactive',
        failureReason: `SSO identity matches an inactive Testlane account (email=${normalized})`,
        ...at,
      },
    })
    return { ok: false, reason: 'user_inactive', email: normalized }
  }

  await recordAudit({
    orgId: user.orgId,
    entityType: 'user',
    entityId: user.id,
    action: 'user.login',
    actorId: user.id,
    metadata: { method: 'sso', email: normalized, ...at },
  })

  return {
    ok: true,
    id: user.id,
    orgId: user.orgId,
    name: user.name,
    email: user.email,
    roleDefinitionId: user.roleDefinitionId,
    roleName: user.roleName,
    passwordEpoch: user.passwordEpoch,
    passwordExpiresInDays: null,
  }
}
