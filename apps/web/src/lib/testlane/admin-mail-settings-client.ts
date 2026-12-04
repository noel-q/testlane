/**
 * Real-backend SMTP settings client for /admin/mail.
 *
 * This page calls the real API directly: /admin/* is now session/role-gated
 * server-side and there is no legacy local SMTP-settings model to preserve.
 * Passwords are write-only; responses expose only hasPassword.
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

export type MailEncryption = 'none' | 'tls' | 'starttls'

export interface RealAdminMailSettings {
  id: string | null
  host: string | null
  port: number | null
  encryption: MailEncryption | null
  fromAddress: string | null
  replyTo: string | null
  enabled: boolean
  smtpUser: string | null
  hasPassword: boolean
  updatedAt: string | null
}

export interface UpdateAdminMailSettingsBody {
  host?: string | null
  port?: number | null
  encryption?: MailEncryption | null
  fromAddress?: string | null
  replyTo?: string | null
  enabled?: boolean
  smtpUser?: string | null
  /** Blank/omitted means unchanged. */
  password?: string
}

export interface MailTestStatus {
  configured: boolean
  verified: boolean | null
  host: string
  port: number
  from: string
  encryption: MailEncryption
  authConfigured: boolean
}

export async function fetchAdminMailSettings(): Promise<RealAdminMailSettings> {
  return parseResponse<RealAdminMailSettings>(
    await testlaneFetch('/api/admin/mail-settings', {
      credentials: 'same-origin',
    }),
  )
}

export async function updateAdminMailSettings(
  body: UpdateAdminMailSettingsBody,
): Promise<RealAdminMailSettings> {
  return parseResponse<RealAdminMailSettings>(
    await testlaneFetch('/api/admin/mail-settings', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function verifyAdminMailSettings(): Promise<MailTestStatus> {
  return parseResponse<MailTestStatus>(
    await testlaneFetch('/api/admin/email/test?verify=1', {
      credentials: 'same-origin',
    }),
  )
}

export async function sendAdminTestEmail(to: string): Promise<{
  ok: true
  messageId: string
  to: string
  from: string
}> {
  return parseResponse(
    await testlaneFetch('/api/admin/email/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to }),
    }),
  )
}

export type EmailQueueStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'suppressed'

export interface EmailQueueSummary {
  counts: Record<EmailQueueStatus, number>
  /** Queued over 24 hours: they won't be sent. */
  staleQueued: number
  /** SCHEDULER_DISABLED_JOBS has mail.drain on this server. */
  sendingDisabled: boolean
  recent: Array<{
    id: string
    toAddress: string
    templateKey: string
    status: EmailQueueStatus
    attempts: number
    lastError: string | null
    createdAt: string
    sentAt: string | null
  }>
}

export interface EmailDrainResult {
  configured: boolean
  claimed: number
  sent: number
  failed: number
  requeued: number
  reclaimed: number
  expired: number
}

export async function fetchEmailQueueSummary(): Promise<EmailQueueSummary> {
  return parseResponse<EmailQueueSummary>(
    await testlaneFetch('/api/admin/email/queue', {
      credentials: 'same-origin',
    }),
  )
}

/**
 * "Send queued email now": drains up to 50 queued messages. The server waits for
 * every send, so allow longer than a normal write when SMTP is slow.
 */
export async function sendQueuedEmailNow(): Promise<EmailDrainResult> {
  return parseResponse<EmailDrainResult>(
    await testlaneFetch('/api/admin/email/queue', {
      method: 'POST',
      credentials: 'same-origin',
      timeoutMs: 120_000,
    }),
  )
}
