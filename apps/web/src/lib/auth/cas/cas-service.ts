/**
 * CAS ticket validation + NextAuth authorize helper.
 * XML parse lives in ./cas-parse (pure); user lookup in @testlane/db.
 */

import { signInMetadata, type SignInContext } from '@testlane/db/auth/sign-in-context'
import {
  CAS_XML_MAX_BYTES,
  parseServiceValidate,
  stripCommentsAndCdata,
  type CasParseFailureReason,
  type CasParseResult,
} from './cas-parse'
import {
  assertEnabled,
  buildValidateUrl,
  CasNotEnabledError,
} from './cas-config'

export { CAS_XML_MAX_BYTES, parseServiceValidate, stripCommentsAndCdata }
export type { CasParseFailureReason, CasParseResult }

export type CasValidateFailureReason =
  | CasParseFailureReason
  | 'disabled'
  | 'empty_ticket'
  | 'network'
  | 'http_error'
  | 'timeout'

export type CasValidationResult =
  | { ok: true; email: string; username: string }
  | { ok: false; reason: CasValidateFailureReason }

export type CasAuthFailureReason =
  | CasValidateFailureReason
  | 'user_not_found'
  | 'user_inactive'

export type CasAuthResult =
  | {
      ok: true
      id: string
      orgId: string
      name: string
      email: string
      roleDefinitionId: string
      roleName: string
      passwordEpoch: number
      passwordExpiresInDays: null
    }
  | { ok: false; reason: CasAuthFailureReason; email?: string }

/** Part 4–style precise messages — never opaque codes like `sso:unknown`. */
export function casFailureReasonMessage(
  reason: CasValidateFailureReason,
  email?: string,
): string {
  switch (reason) {
    case 'disabled':
      return 'SSO is not enabled'
    case 'empty_ticket':
      return 'CAS ticket missing or empty'
    case 'network':
      return 'CAS serviceValidate network error'
    case 'http_error':
      return 'CAS serviceValidate returned an HTTP error'
    case 'timeout':
      return 'CAS serviceValidate timed out'
    case 'empty_input':
      return 'CAS serviceValidate response was empty'
    case 'oversized':
      return 'CAS serviceValidate response exceeded size limit'
    case 'no_success':
      return 'CAS ticket validation failed (no authenticationSuccess)'
    case 'multiple_success':
      return 'CAS assertion rejected: multiple authenticationSuccess blocks'
    case 'has_failure':
      return 'CAS ticket validation failed (authenticationFailure present)'
    case 'multiple_user':
      return 'CAS assertion rejected: multiple cas:user nodes'
    case 'missing_user':
      return 'CAS assertion rejected: missing cas:user'
    case 'missing_email':
      return email
        ? `CAS assertion rejected: no email in cas:user or attributes (username=${email})`
        : 'CAS assertion rejected: no email in cas:user or attributes'
    case 'malformed':
      return 'CAS assertion rejected: malformed authenticationSuccess'
    default: {
      const _exhaustive: never = reason
      return `CAS authentication failed (${_exhaustive as string})`
    }
  }
}

async function auditCasTicketFailure(
  reason: CasValidateFailureReason,
  email?: string,
  requestContext?: SignInContext,
): Promise<void> {
  // Dynamic import keeps validateTicket/parse free of drizzle for unit tests.
  const { recordAudit } = await import('@testlane/db/services/audit')
  await recordAudit({
    entityType: 'user',
    entityId: 'unknown',
    action: 'user.login_failed',
    actorId: null,
    metadata: {
      method: 'sso',
      ...(email ? { email } : {}),
      reason,
      failureReason: casFailureReasonMessage(reason, email),
      ...signInMetadata(requestContext),
    },
  })
}

/**
 * Server-to-server ticket validation against CAS serviceValidate.
 */
export async function validateTicket(ticket: string): Promise<CasValidationResult> {
  const trimmed = typeof ticket === 'string' ? ticket.trim() : ''
  if (!trimmed) return { ok: false, reason: 'empty_ticket' }

  let c
  try {
    c = assertEnabled()
  } catch (err) {
    if (err instanceof CasNotEnabledError) return { ok: false, reason: 'disabled' }
    throw err
  }

  const url = buildValidateUrl(trimmed, c)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), c.validateTimeoutMs)

  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/xml, text/xml, */*' },
      redirect: 'error',
    })
    if (!res.ok) return { ok: false, reason: 'http_error' }
    const xml = await res.text()
    const parsed = parseServiceValidate(xml)
    if (!parsed.ok) return parsed
    return { ok: true, email: parsed.email, username: parsed.username }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, reason: 'timeout' }
    }
    return { ok: false, reason: 'network' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Full CAS sign-in path for the NextAuth `cas` CredentialsProvider:
 * validate ticket → lookup active user by lowercased email → audit → same shape as password login.
 * No auto-create. Every failure branch writes user.login_failed with a precise failureReason.
 */
export async function authenticateCasTicket(ticket: string, requestContext?: SignInContext): Promise<CasAuthResult> {
  const validated = await validateTicket(ticket)
  if (!validated.ok) {
    await auditCasTicketFailure(validated.reason, undefined, requestContext)
    return { ok: false, reason: validated.reason }
  }

  // Dynamic import keeps the pure validate/parse path free of drizzle for unit tests.
  const { resolveCasUserByEmail } = await import('@testlane/db/auth/resolve-cas-user')
  const resolved = await resolveCasUserByEmail(validated.email, requestContext)
  if (!resolved.ok) {
    // resolveCasUserByEmail already audited with Part 4–style failureReason.
    return { ok: false, reason: resolved.reason, email: resolved.email }
  }

  return {
    ok: true,
    id: resolved.id,
    orgId: resolved.orgId,
    name: resolved.name,
    email: resolved.email,
    roleDefinitionId: resolved.roleDefinitionId,
    roleName: resolved.roleName,
    passwordEpoch: resolved.passwordEpoch,
    passwordExpiresInDays: null,
  }
}
