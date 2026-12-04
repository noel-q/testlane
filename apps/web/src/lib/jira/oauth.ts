/**
 * WI-75: Atlassian service-account OAuth 2.0 (client credentials, 2LO) and Cloud ID lookup.
 * Access tokens live only in this per-process cache: never stored, logged or returned.
 */
import { createHash } from 'node:crypto'
import { describeFetchFailure, JiraError } from './errors'

type FetchFn = typeof fetch
type OAuthAuth = { clientId: string; clientSecret: string }

/** Constants, never taken from a request: a stored secret only ever goes to these hosts. */
export const ATLASSIAN_TOKEN_URL = 'https://auth.atlassian.com/oauth/token'
export const ATLASSIAN_API_GATEWAY = 'https://api.atlassian.com'

/** Cloud ID used in mock mode (`TESTLANE_JIRA_USE_MOCK=1`) when the gateway is needed and none is known. */
export const MOCK_JIRA_CLOUD_ID = '00000000-0000-0000-0000-00000000mock'

export function jiraGatewayBaseUrl(cloudId: string): string {
  return `${ATLASSIAN_API_GATEWAY}/ex/jira/${encodeURIComponent(cloudId.trim())}`
}

/** Renew this long before Atlassian's expiry (tokens last 60 minutes). */
const EXPIRY_MARGIN_MS = 60_000
/** A 401 on a token issued less than this long ago isn't an expiry (a wrong Cloud ID, a missing scope): no refresh. */
export const FRESH_TOKEN_MS = 60_000
/** A failed token request is remembered this long, so a wrong secret or an outage isn't retried on every list load. */
const FAILURE_TTL_MS = 30_000

type IssuedToken = { token: string; issuedAt: number }

const tokens = new Map<string, IssuedToken & { expiresAt: number }>()
const inflight = new Map<string, Promise<IssuedToken>>()
const failures = new Map<string, { error: JiraError; until: number }>()

function cacheKey(auth: OAuthAuth): string {
  return createHash('sha256').update(`${auth.clientId}:${auth.clientSecret}`).digest('hex')
}

/** Strip the credential from anything Atlassian echoes back. */
function scrub(text: string, auth: OAuthAuth): string {
  let out = text
  for (const value of [auth.clientSecret, auth.clientId]) {
    if (value) out = out.split(value).join('[redacted]')
  }
  return out
}

async function requestToken(auth: OAuthAuth, fetchFn: FetchFn): Promise<{ token: string; expiresIn: number }> {
  let res: Response
  try {
    res = await fetchFn(ATLASSIAN_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: auth.clientId,
        client_secret: auth.clientSecret,
      }).toString(),
    })
  } catch (err) {
    throw new JiraError(
      `Could not reach Atlassian's sign-in service: ${describeFetchFailure(err)}. Check that this Testlane process can make outbound HTTPS requests to auth.atlassian.com.`,
      'JIRA_CONNECTION_FAILED',
    )
  }
  if (!res.ok) {
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      let detail = `HTTP ${res.status}`
      try {
        const body = (await res.json()) as { error?: string; error_description?: string }
        detail = body.error_description || body.error || detail
      } catch {
        // keep the status
      }
      throw new JiraError(`Jira OAuth sign-in failed: ${scrub(detail, auth)}`, 'JIRA_AUTH_FAILED', res.status)
    }
    throw new JiraError(
      `Atlassian's sign-in service is unavailable (HTTP ${res.status}). Try again shortly.`,
      'JIRA_CONNECTION_FAILED',
      res.status,
    )
  }
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number }
  if (!body.access_token) {
    throw new JiraError('Jira OAuth sign-in returned no access token.', 'JIRA_AUTH_FAILED', res.status)
  }
  const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600
  return { token: body.access_token, expiresIn }
}

/**
 * A cached access token for this client, or a new one. Concurrent callers (refreshes included)
 * share one request; a failure is remembered for 30 seconds.
 */
export async function getJiraOAuthAccessToken(
  auth: OAuthAuth,
  fetchFn: FetchFn = fetch,
  opts: { forceRefresh?: boolean } = {},
): Promise<string> {
  return (await getJiraOAuthAccessTokenWithAge(auth, fetchFn, opts)).token
}

/** The same token with the time it was issued, so a 401 on a fresh one isn't taken for an expiry (WI-75/FU-1). */
export async function getJiraOAuthAccessTokenWithAge(
  auth: OAuthAuth,
  fetchFn: FetchFn = fetch,
  opts: { forceRefresh?: boolean } = {},
): Promise<IssuedToken> {
  const key = cacheKey(auth)
  const pending = inflight.get(key)
  if (pending) return pending
  const now = Date.now()
  const failed = failures.get(key)
  if (failed && failed.until > now) throw failed.error
  if (!opts.forceRefresh) {
    const hit = tokens.get(key)
    if (hit && hit.expiresAt - EXPIRY_MARGIN_MS > now) return { token: hit.token, issuedAt: hit.issuedAt }
  }
  const request = requestToken(auth, fetchFn)
    .then(({ token, expiresIn }) => {
      const issuedAt = Date.now()
      tokens.set(key, { token, issuedAt, expiresAt: issuedAt + expiresIn * 1000 })
      failures.delete(key)
      return { token, issuedAt }
    })
    .catch((err: unknown) => {
      const error = err instanceof JiraError ? err : new JiraError('Jira OAuth sign-in failed.', 'JIRA_AUTH_FAILED')
      tokens.delete(key)
      failures.set(key, { error, until: Date.now() + FAILURE_TTL_MS })
      throw error
    })
    .finally(() => inflight.delete(key))
  inflight.set(key, request)
  return request
}

/** Test-only: forget every cached token, in-flight request and remembered failure. */
export function resetJiraOAuthCacheForTests(): void {
  tokens.clear()
  inflight.clear()
  failures.clear()
}

/** Test-only: make every cached token look `ms` older, so a 401 on it reads as a possible expiry. */
export function ageJiraOAuthTokensForTests(ms: number): void {
  for (const entry of tokens.values()) entry.issuedAt -= ms
}

/** The site's Atlassian Cloud ID, from `<siteUrl>/_edge/tenant_info`. */
export async function lookupJiraCloudId(siteUrl: string, fetchFn: FetchFn = fetch): Promise<string> {
  const site = siteUrl.trim().replace(/\/+$/, '')
  let res: Response
  try {
    res = await fetchFn(`${site}/_edge/tenant_info`, { headers: { Accept: 'application/json' } })
  } catch (err) {
    throw new JiraError(
      `Could not look up the Cloud ID for ${site}: ${describeFetchFailure(err)}. Paste the Cloud ID instead.`,
      'JIRA_CONNECTION_FAILED',
    )
  }
  const body = res.ok ? ((await res.json().catch(() => null)) as { cloudId?: string } | null) : null
  const cloudId = body?.cloudId?.trim()
  if (!cloudId) {
    throw new JiraError(
      `Could not look up the Cloud ID for ${site} (HTTP ${res.status}). Paste the Cloud ID instead.`,
      'JIRA_CONNECTION_FAILED',
      res.status,
    )
  }
  return cloudId
}
