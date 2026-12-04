/**
 * own-api-key-client.ts — your own API keys on My Account (WI-110).
 *
 * Direct fetches against /api/me/api-keys (browser session only: an API token can't
 * create, list or revoke tokens). Nothing here touches FreshProvider or `testlane-demo-v2`:
 * the raw token from a create is held only by the reveal-once dialog and never stored.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { RealApiKey, RealApiKeyAccess } from './admin-api-key-client'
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

/** Every key that acts as you, newest first, including any an admin made for you. */
export async function fetchOwnApiKeys(): Promise<RealApiKey[]> {
  const data = await parseResponse<{ apiKeys: RealApiKey[] }>(
    await testlaneFetch('/api/me/api-keys', { credentials: 'same-origin' }),
  )
  return data.apiKeys
}

/** Creates a key that acts as you; `token` is the full key, returned this once only. */
export async function createOwnApiKey(body: {
  name: string
  expiresAt?: string | null
  /** WI-188: omitted = `write`. */
  access?: RealApiKeyAccess
  /** WI-188: 1-50 projects you reach; omitted = all. */
  projectIds?: string[]
}): Promise<RealApiKey & { token: string }> {
  return parseResponse<RealApiKey & { token: string }>(
    await testlaneFetch('/api/me/api-keys', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function revokeOwnApiKey(keyId: string): Promise<RealApiKey> {
  return parseResponse<RealApiKey>(
    await testlaneFetch(`/api/me/api-keys/${encodeURIComponent(keyId)}/revoke`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}
