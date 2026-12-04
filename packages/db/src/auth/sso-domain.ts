/**
 * SSO domain helpers for invite branching (IAM-05).
 * Pure — no DB. Shared so apps/web cas-config and packages/db createUser
 * cannot drift. Never use these lists for login eligibility (Model B).
 */

/**
 * PLACEHOLDER baseline. Testlane ships with no real identity provider: this single example domain stands in for
 * the organisation's own email domain(s). Set the real ones through `SSO_DOMAINS` (JSON array) when enabling CAS.
 */
export const BASELINE_SSO_DOMAINS = ['example.com'] as const

/** Same bool rule as CAS_ENABLED / PROVISIONING_SYNC_ENABLED. */
export function readCasEnabledFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.CAS_ENABLED
  if (raw === undefined || raw === '') return false
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes'
}

export function parseSsoDomainsJson(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      .map((d) => d.trim().toLowerCase())
  } catch {
    return []
  }
}

/** Baseline ∪ extras; extras never remove a baseline domain. */
export function mergeSsoDomains(extra: string[]): string[] {
  const set = new Set<string>()
  for (const d of BASELINE_SSO_DOMAINS) set.add(d.toLowerCase())
  for (const d of extra) {
    const n = d.trim().toLowerCase()
    if (n) set.add(n)
  }
  return [...set]
}

export function resolveSsoDomains(env: NodeJS.ProcessEnv = process.env): string[] {
  return mergeSsoDomains(parseSsoDomainsJson(env.SSO_DOMAINS))
}

export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@')
  if (at < 0) return null
  const domain = email.slice(at + 1).trim().toLowerCase()
  return domain.length > 0 ? domain : null
}

export function isSsoEmailDomain(email: string, ssoDomains: string[]): boolean {
  const domain = emailDomain(email)
  if (!domain) return false
  return ssoDomains.includes(domain)
}

/**
 * Invite UX only — never login eligibility.
 * False when CAS is off.
 */
export function isSsoManagedInviteEmail(
  email: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!readCasEnabledFromEnv(env)) return false
  return isSsoEmailDomain(email, resolveSsoDomains(env))
}

export type InviteAuthPath = 'password' | 'sso' | 'reject_non_sso'

/** createUser() branching — unit-tested without DB. */
export function planInviteAuthPath(
  email: string,
  env: NodeJS.ProcessEnv = process.env,
): InviteAuthPath {
  if (!readCasEnabledFromEnv(env)) return 'password'
  if (isSsoEmailDomain(email, resolveSsoDomains(env))) return 'sso'
  return 'reject_non_sso'
}
