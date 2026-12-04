/**
 * Enterprise IAM / CAS config — dark by default.
 * Domain merge lives in @testlane/db/auth/sso-domain so invite branching
 * (packages/db) cannot drift from this list.
 */

import { isSsoManagedInviteEmail, resolveSsoDomains } from '@testlane/db/auth/sso-domain'

export type CasConfig = {
  enabled: boolean
  baseUrl: string
  serviceUrl: string
  loginPath: string
  validatePath: string
  logoutPath: string
  autoRedirect: boolean
  validateTimeoutMs: number
  /** Lowercased domains: baseline ∪ env SSO_DOMAINS. */
  ssoDomains: string[]
}

export type CasPublicConfig = {
  enabled: boolean
  autoRedirect: boolean
  loginUrl: string | null
  /** CAS single-logout URL; null when SSO disabled. */
  logoutUrl: string | null
  ssoDomains: string[]
}

const DISABLED_PUBLIC: CasPublicConfig = {
  enabled: false,
  autoRedirect: false,
  loginUrl: null,
  logoutUrl: null,
  ssoDomains: [],
}

function envBool(name: string, fallback = false): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes'
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}


/** Typed accessor — reads env on each call (no module-level cache). */
export function cfg(): CasConfig {
  const baseUrl = (process.env.CAS_BASE_URL ?? '').trim().replace(/\/+$/, '')
  const serviceUrl = (process.env.CAS_SERVICE_URL ?? '').trim()
  return {
    enabled: envBool('CAS_ENABLED', false),
    baseUrl,
    serviceUrl,
    loginPath: (process.env.CAS_LOGIN_PATH ?? '/cas/login').trim() || '/cas/login',
    validatePath:
      (process.env.CAS_VALIDATE_PATH ?? '/cas/p3/serviceValidate').trim() ||
      '/cas/p3/serviceValidate',
    logoutPath: (process.env.CAS_LOGOUT_PATH ?? '/cas/logout').trim() || '/cas/logout',
    autoRedirect: envBool('CAS_AUTO_REDIRECT', false),
    validateTimeoutMs: envInt('CAS_VALIDATE_TIMEOUT_MS', 5000),
    ssoDomains: resolveSsoDomains(),
  }
}

export class CasNotEnabledError extends Error {
  constructor(message = 'SSO is not enabled') {
    super(message)
    this.name = 'CasNotEnabledError'
  }
}

/** Kill-switch: every CAS method that talks to IAM starts here. */
export function assertEnabled(): CasConfig {
  const c = cfg()
  if (!c.enabled) throw new CasNotEnabledError('SSO is not enabled')
  if (!c.baseUrl || !c.serviceUrl) {
    throw new CasNotEnabledError('SSO is misconfigured')
  }
  return c
}

export function buildLoginUrl(c: CasConfig = cfg()): string {
  const path = c.loginPath.startsWith('/') ? c.loginPath : `/${c.loginPath}`
  const url = new URL(`${c.baseUrl}${path}`)
  url.searchParams.set('service', c.serviceUrl)
  return url.toString()
}

export function buildLogoutUrl(c: CasConfig = cfg()): string {
  const path = c.logoutPath.startsWith('/') ? c.logoutPath : `/${c.logoutPath}`
  const url = new URL(`${c.baseUrl}${path}`)
  url.searchParams.set('service', c.serviceUrl)
  return url.toString()
}

export function buildValidateUrl(ticket: string, c: CasConfig = cfg()): string {
  const path = c.validatePath.startsWith('/') ? c.validatePath : `/${c.validatePath}`
  const url = new URL(`${c.baseUrl}${path}`)
  url.searchParams.set('service', c.serviceUrl)
  url.searchParams.set('ticket', ticket)
  return url.toString()
}

/**
 * Public shape for Task 03 / invite UX. Inert when CAS is off — never leaks
 * loginUrl or domains while disabled.
 */
export function publicConfig(): CasPublicConfig {
  const c = cfg()
  if (!c.enabled || !c.baseUrl || !c.serviceUrl) {
    return { ...DISABLED_PUBLIC }
  }
  return {
    enabled: true,
    autoRedirect: c.autoRedirect,
    loginUrl: buildLoginUrl(c),
    logoutUrl: buildLogoutUrl(c),
    ssoDomains: [...c.ssoDomains],
  }
}

/**
 * Invite UX only (Task 05) — never login eligibility.
 * Requires CAS enabled + email domain in the merged SSO domain list.
 */
export function isSsoEmail(email: string): boolean {
  return isSsoManagedInviteEmail(email)
}
