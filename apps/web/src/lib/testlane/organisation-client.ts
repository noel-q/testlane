/**
 * organisation-client.ts — organisations and the caller's org (WI-109).
 *
 * Direct fetches against /api/me/org and /api/admin/organisations; `/api/me` itself is in
 * `me-client.ts`. Nothing here touches FreshProvider or `testlane-demo-v2`.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'
import type { RealOrgSummary } from './me-client'

export type { RealOrgSummary }

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

/** WI-134: an organisation's run policy value (`packages/db/src/runs/run-policy.ts`). */
export type RunPolicyValue = 'unlimited' | 'never' | 'admins_only'

export interface OrgRunPolicies {
  allowReopeningTestRuns: RunPolicyValue
  allowEditingTestResults: RunPolicyValue
}

export interface RealOrganisation extends RealOrgSummary {
  isActive: boolean
  createdAt: string
  userCount: number
  projectCount: number
  /** Super Admins only: the org's built-in Administrator role (inviting its first Admin). */
  administratorRoleDefinitionId: string | null
  /** WI-134: the org's run policies (never null; unset reads as Unlimited). */
  runPolicies: OrgRunPolicies
  /** WI-219: the most rows one list PDF (Audit Trail, Users) holds; set by a Super Admin, 100 to 10,000. */
  pdfRowCap: number
}

const json = { 'Content-Type': 'application/json' }

/** Super Admins: every org. Administrators: their own. */
export async function fetchOrganisations(): Promise<RealOrganisation[]> {
  const data = await parseResponse<{ organisations: RealOrganisation[] }>(
    await testlaneFetch('/api/admin/organisations', { credentials: 'same-origin' }),
  )
  return data.organisations
}

export async function createRealOrganisation(body: { name: string; slug: string }): Promise<RealOrganisation> {
  return parseResponse<RealOrganisation>(
    await testlaneFetch('/api/admin/organisations', {
      method: 'POST',
      credentials: 'same-origin',
      headers: json,
      body: JSON.stringify(body),
    }),
  )
}

export async function updateRealOrganisation(
  orgId: string,
  body: { name?: string; isActive?: boolean; runPolicies?: Partial<OrgRunPolicies> },
): Promise<RealOrganisation> {
  return parseResponse<RealOrganisation>(
    await testlaneFetch(`/api/admin/organisations/${encodeURIComponent(orgId)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: json,
      body: JSON.stringify(body),
    }),
  )
}

/** WI-219: a Super Admin sets an organisation's PDF export row limit (100 to 10,000). */
export async function updateRealOrganisationPdfRowCap(orgId: string, pdfRowCap: number): Promise<RealOrganisation> {
  return parseResponse<RealOrganisation>(
    await testlaneFetch(`/api/admin/organisations/${encodeURIComponent(orgId)}/pdf-row-cap`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: json,
      body: JSON.stringify({ pdfRowCap }),
    }),
  )
}

/** A Super Admin switches the org they work in; applies from the next request. */
export async function switchRealOrganisation(orgId: string): Promise<RealOrgSummary> {
  const data = await parseResponse<{ org: RealOrgSummary }>(
    await testlaneFetch('/api/me/org', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: json,
      body: JSON.stringify({ orgId }),
    }),
  )
  return data.org
}

/** Suggested slug for a new org name: lowercase, hyphens, 50 characters at most. */
export function suggestOrgSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '')
}
