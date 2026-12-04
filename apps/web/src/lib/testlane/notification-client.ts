/**
 * Server-kept notifications (F8): GET /api/notifications and the two read
 * endpoints. The browser keeps no notification list of its own.
 */
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

export type NotificationType = 'job_succeeded' | 'job_failed' | 'export_ready'

export type NotificationPayload = {
  jobId?: string
  jobType?: string
  action?: string
  projectKey?: string
  entityKey?: string
  /** BUG-231: a copy, move or rollback job's result project and folder. */
  resultProjectKey?: string
  resultFolderId?: string
  processed?: number
  total?: number
  errorCount?: number
  error?: string
  fileName?: string
  artifactId?: string
  /** PRJA-4345: a milestone report's notification (export_ready or job_failed); download through its own route. */
  milestoneReportId?: string
  format?: string
  /** PRJA-4345: when the milestone report's file expires (7 days after it finished). */
  expiresAt?: string
}

export type ServerNotification = {
  id: string
  type: NotificationType
  title: string
  projectId: string | null
  projectKey: string | null
  /** BUG-255: the project's org slug (null when the project is gone). */
  orgSlug: string | null
  /** BUG-256: the project's org name (null when the project is gone). */
  orgName: string | null
  bulkJobId: string | null
  payload: NotificationPayload
  readAt: string | null
  createdAt: string
}

export type NotificationList = {
  items: ServerNotification[]
  unreadCount: number
  readCount: number
}

export type NotificationListState = 'unread' | 'read' | 'all'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export async function fetchNotifications(
  opts: { state?: NotificationListState; limit?: number; before?: string | null } = {},
): Promise<NotificationList> {
  const qs = new URLSearchParams()
  if (opts.state) qs.set('state', opts.state)
  if (opts.limit) qs.set('limit', String(opts.limit))
  if (opts.before) qs.set('before', opts.before)
  const query = qs.toString()
  return parseResponse<NotificationList>(
    await testlaneFetch(`/api/notifications${query ? `?${query}` : ''}`, { credentials: 'same-origin' }),
  )
}

export async function markNotificationRead(notificationId: string): Promise<void> {
  await parseResponse<{ id: string }>(
    await testlaneFetch(`/api/notifications/${notificationId}/read`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

export async function markAllNotificationsRead(): Promise<number> {
  const data = await parseResponse<{ updated: number }>(
    await testlaneFetch('/api/notifications/read-all', { method: 'POST', credentials: 'same-origin' }),
  )
  return data.updated
}
