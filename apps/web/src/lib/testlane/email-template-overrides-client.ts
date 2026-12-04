/**
 * Email template overrides client for /admin/mail template customization.
 *
 * Defaults and variable metadata come from the server — never duplicate copy
 * in the frontend (BUG-122).
 */
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err =
      'error' in json
        ? json.error
        : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export type EmailTemplateKey =
  | 'auth.invite'
  | 'auth.invite-sso'
  | 'auth.password_reset'
  | 'auth.password_changed'
  | 'auth.password_expiry_warning'
  | 'auth.account_disabled'
  | 'report.share'

export interface EmailTemplateOverrideSummary {
  id: string | null
  templateKey: EmailTemplateKey
  customSubject: string | null
  customBody: string | null
  updatedAt: string | null
}

export interface EmailTemplateVariableMeta {
  name: string
  description: string
  required: boolean
}

export interface EmailTemplateDefaultSpec {
  key: EmailTemplateKey
  defaultSubject: string
  defaultBody: string
  variables: EmailTemplateVariableMeta[]
}

export interface UpdateEmailTemplateOverrideBody {
  templateKey: EmailTemplateKey
  customSubject?: string | null
  customBody?: string | null
}

export async function fetchAllEmailTemplateOverrides(): Promise<
  EmailTemplateOverrideSummary[]
> {
  return parseResponse<EmailTemplateOverrideSummary[]>(
    await testlaneFetch('/api/admin/email-template-overrides', {
      credentials: 'same-origin',
    }),
  )
}

export async function fetchEmailTemplateDefaults(): Promise<EmailTemplateDefaultSpec[]> {
  return parseResponse<EmailTemplateDefaultSpec[]>(
    await testlaneFetch('/api/admin/email-template-overrides/defaults', {
      credentials: 'same-origin',
    }),
  )
}

export async function fetchEmailTemplateOverride(
  templateKey: EmailTemplateKey,
): Promise<EmailTemplateOverrideSummary> {
  return parseResponse<EmailTemplateOverrideSummary>(
    await testlaneFetch(`/api/admin/email-template-overrides/${templateKey}`, {
      credentials: 'same-origin',
    }),
  )
}

export async function updateEmailTemplateOverride(
  body: UpdateEmailTemplateOverrideBody,
): Promise<EmailTemplateOverrideSummary> {
  return parseResponse<EmailTemplateOverrideSummary>(
    await testlaneFetch('/api/admin/email-template-overrides', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function resetEmailTemplateOverride(
  templateKey: EmailTemplateKey,
): Promise<EmailTemplateOverrideSummary> {
  return parseResponse<EmailTemplateOverrideSummary>(
    await testlaneFetch(`/api/admin/email-template-overrides/${templateKey}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}
