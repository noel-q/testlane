/**
 * me-client.ts — who is signed in (`GET /api/me`, WI-90). Shared by `useMe()` (BUG-232) and
 * Admin → API Keys. Read-only; nothing here touches FreshProvider or `testlane-demo-v2`.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

/** WI-109: an organisation's id, URL slug and name. */
export interface RealOrgSummary {
  id: string
  slug: string
  name: string
}

/**
 * `GET /api/me`: the caller's id, name, email, org role and level, org id, and whether they may import.
 * WI-109: `orgId` and `org` are the org the user is working in; `homeOrgId` is their own.
 */
export interface RealMe {
  id: string
  name: string
  email: string
  role: string
  /** Org role level: 0 Super Admin, 1 Administrator, higher is less. */
  roleLevel: number
  /** BUG-209: the user's own (home) org role id, current as of this page load. */
  roleDefinitionId: string
  orgId: string
  canImport: boolean
  /** BUG-234: false for an account with no Testlane password (an SSO invite). */
  hasPassword: boolean
  homeOrgId: string
  isSuperAdmin: boolean
  org: RealOrgSummary | null
  /** WI-110: the org role holds Create own API keys (My Account › API keys). */
  canCreateApiTokens: boolean
  /**
   * WI-202: may change Add automatically in new projects, or make a custom field required on all active projects
   * (a Super Admin, or an org role holding Manage custom fields for all projects).
   */
  canSetOrgWideFieldSettings: boolean
  /** WI-119: where to fetch your profile photo (`/api/users/<id>/avatar?v=…`); null = initials. */
  avatarUrl: string | null
  /** WI-119: this server stores profile photos (attachment storage is configured). */
  avatarUploadsEnabled: boolean
  /**
   * N-WI-22: support staff standing; null = not support. An active Super Admin is always `{ tier: 'se', lead: true }`.
   * Optional for older responses.
   */
  support?: { tier: 'sda' | 'se'; lead: boolean } | null
  /** WI-219: the effective org's PDF export row limit (the most rows one list PDF holds). Optional for older responses. */
  pdfRowCap?: number
}

export async function fetchMe(): Promise<RealMe> {
  const res = await testlaneFetch('/api/me', { credentials: 'same-origin' })
  const json = (await res.json()) as ApiSuccessBody<RealMe> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<RealMe>).data
}

/** WI-117: `PATCH /api/users/me`, your own display name (browser session only). */
export async function updateOwnName(name: string): Promise<{ id: string; name: string }> {
  const res = await testlaneFetch('/api/users/me', {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  const json = (await res.json()) as ApiSuccessBody<{ id: string; name: string }> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<{ id: string; name: string }>).data
}

async function avatarAnswer(res: Response): Promise<{ avatarUrl: string | null }> {
  const json = (await res.json().catch(() => null)) as ApiSuccessBody<{ avatarUrl: string | null }> | ApiErrorBody | null
  if (!res.ok || !json || !('data' in json)) {
    const err = json && 'error' in json ? json.error : { code: 'UNKNOWN', message: 'Your profile photo could not be saved.' }
    throw new TestlaneApiError(err.code, err.message)
  }
  return json.data
}

/** WI-119: `POST /api/users/me/avatar`, your own photo (the cropped JPEG; browser session only). */
export async function uploadOwnAvatar(photo: Blob): Promise<{ avatarUrl: string | null }> {
  const form = new FormData()
  form.append('file', photo, 'avatar.jpg')
  return avatarAnswer(await testlaneFetch('/api/users/me/avatar', { method: 'POST', credentials: 'same-origin', body: form }))
}

/** WI-119: `DELETE /api/users/me/avatar`, removes your own photo. */
export async function removeOwnAvatar(): Promise<{ avatarUrl: string | null }> {
  return avatarAnswer(await testlaneFetch('/api/users/me/avatar', { method: 'DELETE', credentials: 'same-origin' }))
}

/** WI-118: one of your own sign-ins (`GET /api/me/sign-ins`). */
export interface RealSignIn {
  at: string
  method: 'password' | 'sso' | 'break_glass'
  ip: string | null
  userAgent: string | null
}

export async function fetchMySignIns(): Promise<RealSignIn[]> {
  const res = await testlaneFetch('/api/me/sign-ins', { credentials: 'same-origin' })
  const json = (await res.json()) as ApiSuccessBody<{ signIns: RealSignIn[] }> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<{ signIns: RealSignIn[] }>).data.signIns
}
