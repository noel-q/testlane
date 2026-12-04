/**
 * Real-backend custom-field catalog and case-value adapter.
 *
 * The service deliberately returns the existing AdminCustomField-shaped
 * contract, so the adapter preserves that public frontend shape while keeping
 * all HTTP/envelope handling out of FreshProvider.
 */
import type { AdminCustomField } from '@/fresh/data/demo-model'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

export type CustomFieldValue = string | boolean | string[]
export type CustomFieldValueMap = Record<string, CustomFieldValue>

interface RealAdminCustomField {
  id: string
  name: string
  type: AdminCustomField['type']
  required: boolean
  enabled: boolean
  inNewProjects: boolean
  projectIds: string[] | 'all'
  values?: string[]
  asDropdown?: boolean
  active?: boolean
  storedCaseCount?: number
  missingRequiredCaseCount?: number
}

export interface ProjectCustomFieldsResponse {
  customFields: AdminCustomField[]
  assignmentSetVersion: string
}

async function parseResponse<T>(response: Response): Promise<T> {
  const json = (await response.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!response.ok) {
    const error =
      'error' in json ? json.error : { code: 'UNKNOWN', message: response.statusText }
    throw new TestlaneApiError(error.code, error.message)
  }
  return (json as ApiSuccessBody<T>).data
}

function realCustomFieldToLocal(field: RealAdminCustomField): AdminCustomField {
  return {
    id: field.id,
    name: field.name,
    type: field.type,
    required: field.required,
    enabled: field.enabled,
    inNewProjects: field.inNewProjects,
    projectIds: field.projectIds === 'all' ? 'all' : [...field.projectIds],
    ...(field.values ? { values: [...field.values] } : {}),
    ...(field.asDropdown ? { asDropdown: true } : {}),
    ...(field.active !== undefined ? { active: field.active } : {}),
    ...(field.storedCaseCount !== undefined ? { storedCaseCount: field.storedCaseCount } : {}),
    ...(field.missingRequiredCaseCount !== undefined
      ? { missingRequiredCaseCount: field.missingRequiredCaseCount }
      : {}),
  }
}

function toWriteBody(
  field: Omit<AdminCustomField, 'id'>,
  extra?: { confirmClearValues?: boolean },
) {
  return {
    name: field.name,
    type: field.type,
    required: field.required,
    enabled: field.enabled,
    inNewProjects: field.inNewProjects,
    projectIds: field.projectIds,
    ...(field.values !== undefined ? { values: field.values } : {}),
    ...(field.asDropdown !== undefined ? { asDropdown: field.asDropdown } : {}),
    ...(extra?.confirmClearValues ? { confirmClearValues: true } : {}),
  }
}

/** The org catalog. `counts`: also each field's impact counts (Admin › Custom Fields only, BUG-336). */
export async function fetchRealCustomFields(
  options: { counts?: boolean } = {},
): Promise<AdminCustomField[]> {
  const data = await parseResponse<{ customFields: RealAdminCustomField[] }>(
    await testlaneFetch(options.counts ? '/api/custom-fields?counts=1' : '/api/custom-fields', {
      credentials: 'same-origin',
    }),
  )
  return data.customFields.map(realCustomFieldToLocal)
}

/** Project-scoped assigned definitions, available to viewer+ case surfaces. */
export async function fetchProjectCustomFields(
  projectId: string,
): Promise<AdminCustomField[]> {
  const data = await fetchProjectCustomFieldsWithVersion(projectId)
  return data.customFields
}

export async function fetchProjectCustomFieldsWithVersion(
  projectId: string,
): Promise<ProjectCustomFieldsResponse> {
  const data = await parseResponse<{
    customFields: RealAdminCustomField[]
    assignmentSetVersion: string
  }>(
    await testlaneFetch(`/api/projects/${projectId}/custom-fields`, {
      credentials: 'same-origin',
    }),
  )
  return {
    customFields: data.customFields.map(realCustomFieldToLocal),
    assignmentSetVersion: data.assignmentSetVersion,
  }
}

export async function setRealProjectActiveCustomFields(
  projectId: string,
  fieldIds: string[],
): Promise<string[]> {
  const data = await parseResponse<{ activeFieldIds: string[] }>(
    await testlaneFetch(`/api/projects/${projectId}/custom-fields/active`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fieldIds }),
    }),
  )
  return data.activeFieldIds
}

export async function createRealCustomField(
  field: Omit<AdminCustomField, 'id'>,
): Promise<AdminCustomField> {
  const created = await parseResponse<RealAdminCustomField>(
    await testlaneFetch('/api/custom-fields', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toWriteBody(field)),
    }),
  )
  return realCustomFieldToLocal(created)
}

export async function updateRealCustomField(
  field: AdminCustomField,
  extra?: { confirmClearValues?: boolean },
): Promise<AdminCustomField> {
  const updated = await parseResponse<RealAdminCustomField>(
    await testlaneFetch(`/api/custom-fields/${field.id}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toWriteBody(field, extra)),
    }),
  )
  return realCustomFieldToLocal(updated)
}

export async function fetchCustomFieldImpact(
  fieldId: string,
  next?: {
    type?: AdminCustomField['type']
    required?: boolean
    asDropdown?: boolean
    values?: string[]
  },
): Promise<{
  storedCaseCount: number
  storedValueCount: number
  missingRequiredCaseCount: number
  invalidOptionCaseCount: number
}> {
  const params = new URLSearchParams()
  if (next?.type) params.set('nextType', next.type)
  if (next?.required !== undefined) params.set('nextRequired', String(next.required))
  if (next?.asDropdown !== undefined) params.set('nextAsDropdown', String(next.asDropdown))
  if (next?.values) params.set('nextValues', next.values.join('\u0001'))
  const query = params.toString()
  return parseResponse(
    await testlaneFetch(
      `/api/custom-fields/${fieldId}/impact${query ? `?${query}` : ''}`,
      { credentials: 'same-origin' },
    ),
  )
}

export async function deleteRealCustomField(fieldId: string): Promise<void> {
  await parseResponse<{ id: string }>(
    await testlaneFetch(`/api/custom-fields/${fieldId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export async function fetchRealCaseCustomFieldValues(
  projectId: string,
  caseId: string,
): Promise<CustomFieldValueMap> {
  const data = await parseResponse<{ values: CustomFieldValueMap }>(
    await testlaneFetch(
      `/api/projects/${projectId}/cases/${caseId}/custom-field-values`,
      { credentials: 'same-origin' },
    ),
  )
  return data.values
}

export async function fetchRealCasesCustomFieldValues(
  projectId: string,
  caseIds: string[],
): Promise<Record<string, CustomFieldValueMap>> {
  if (caseIds.length === 0) return {}
  const data = await parseResponse<{ values: Record<string, CustomFieldValueMap> }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/custom-field-values`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caseIds }),
    }),
  )
  return data.values
}
