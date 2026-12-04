/**
 * N-WI-12 (Help page): the browser side of Help. Help reads only Testlane's copy (`/api/help/*`), never BookStack.
 */
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { testlaneFetch } from './fetch'
import { TestlaneApiError } from './project-client'

export type HelpKind = 'guide' | 'steps' | 'video'

export interface HelpPageSummary {
  slug: string
  title: string
  kind: HelpKind
  chapterName: string | null
  screens: string[]
  snippet?: string
  hasVideo: boolean
}

export interface HelpVideo {
  id: string
  name: string
  src: string
  captionsSrc: string | null
}

export interface HelpPage extends HelpPageSummary {
  body: string
  videos: HelpVideo[]
  syncedAt: string
}

export interface HelpPageList {
  pages: HelpPageSummary[]
  lastSyncedAt: string | null
}

export interface HelpSyncLog {
  id: string
  startedVia: 'scheduler' | 'manual'
  startedAt: string
  finishedAt: string | null
  outcome: 'ok' | 'partial' | 'failed' | 'not_configured' | null
  pagesAdded: number
  pagesUpdated: number
  pagesRemoved: number
  pagesUnchanged: number
  assetsCopied: number
  assetsRemoved: number
  message: string | null
  warnings: string[]
}

async function read<T>(res: Response): Promise<T> {
  const json = (await res.json().catch(() => null)) as ApiSuccessBody<T> | ApiErrorBody | null
  if (!res.ok || !json || !('data' in json)) {
    const err = json && 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return json.data
}

export async function fetchHelpPages(filter: { q?: string; screen?: string; kind?: HelpKind } = {}): Promise<HelpPageList> {
  const params = new URLSearchParams()
  if (filter.q) params.set('q', filter.q)
  if (filter.screen) params.set('screen', filter.screen)
  if (filter.kind) params.set('kind', filter.kind)
  const qs = params.toString()
  return read(await testlaneFetch(`/api/help/pages${qs ? `?${qs}` : ''}`, { credentials: 'same-origin' }))
}

export async function fetchHelpPage(slug: string): Promise<HelpPage> {
  return read(await testlaneFetch(`/api/help/pages/${encodeURIComponent(slug)}`, { credentials: 'same-origin' }))
}

export async function fetchHelpSyncLog(): Promise<HelpSyncLog[]> {
  return read(await testlaneFetch('/api/admin/help/sync', { credentials: 'same-origin' }))
}

/** Sync now (Super Admin). Copying videos can take minutes. */
export async function runHelpSync(): Promise<{ outcome: HelpSyncLog['outcome']; log: HelpSyncLog | null; message?: string }> {
  return read(await testlaneFetch('/api/admin/help/sync', { method: 'POST', credentials: 'same-origin', timeoutMs: 15 * 60_000 }))
}
