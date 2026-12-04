/**
 * admin-api-key-client.ts — API tokens on Admin → API Keys (WI-98, R9).
 *
 * Direct fetches against /api/admin/api-keys (browser session only: an API token
 * can't create, list or revoke tokens). Nothing here touches FreshProvider or
 * `testlane-demo-v2`: the raw token from a create is held only by the reveal-once
 * dialog and never stored.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export type RealApiKeyStatus = 'active' | 'expired' | 'revoked'

/** WI-188: what a key may do. `write` = Full, `read` = Read only, `results` = Run results. */
export type RealApiKeyAccess = 'write' | 'read' | 'results'

/** JSON-serialised ApiKeySummary from AdminSettingsService.ts. */
export interface RealApiKey {
  id: string
  name: string
  /** The user the token acts as. */
  userId: string
  /** `rly_` + 8 characters. */
  tokenPrefix: string
  createdBy: string | null
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  revokedBy: string | null
  lastUsedAt: string | null
  status: RealApiKeyStatus
  /** WI-188: fixed at creation; keys made before WI-188 are `write`. */
  access: RealApiKeyAccess
  /** WI-188: the projects a limited key reaches; null = every project its user reaches. */
  projectIds: string[] | null
}

export interface CreateRealApiKeyBody {
  name: string
  userId: string
  /** ISO 8601; omitted or null = no expiry. */
  expiresAt?: string | null
  /** WI-188: omitted = `write`. */
  access?: RealApiKeyAccess
  /** WI-188: 1-50 projects the acting user reaches; omitted = all. */
  projectIds?: string[]
}

/** Who is signed in (GET /api/me): the "Acts as" default and the ceiling for the list. */
export { fetchMe, type RealMe } from './me-client'

export async function fetchRealApiKeys(): Promise<RealApiKey[]> {
  const data = await parseResponse<{ apiKeys: RealApiKey[] }>(
    await testlaneFetch('/api/admin/api-keys', { credentials: 'same-origin' }),
  )
  return data.apiKeys
}

/** Creates a token; `token` is the full key, returned this once only. */
export async function createRealApiKey(body: CreateRealApiKeyBody): Promise<RealApiKey & { token: string }> {
  return parseResponse<RealApiKey & { token: string }>(
    await testlaneFetch('/api/admin/api-keys', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function revokeRealApiKey(keyId: string): Promise<RealApiKey> {
  return parseResponse<RealApiKey>(
    await testlaneFetch(`/api/admin/api-keys/${encodeURIComponent(keyId)}/revoke`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}
