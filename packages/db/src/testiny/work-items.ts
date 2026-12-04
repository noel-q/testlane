/**
 * WI-186 task-01: Testiny work items (Jira issues Testiny cached) as the items `importWorkItemsBulk` takes, and the
 * case links from Testiny's `wi_tc_values` mapping. Pure: the phase passes the integrations and the user map. Never
 * calls Jira (D3: a Jira Server link keeps Testiny's cached status).
 *
 * Shapes are from Testiny's CLI 1.42.2 names (`testiny-api-notes.md`, "Requirements and Jira links"); no sample of a
 * real answer was available when this was written, so every field is read loosely and a missing one is left out.
 */

import type { ImportWorkItem } from '../../services/ImportWorkItemService'
import type { TestinyUserRef } from './case-to-import-item'
import { TESTINY_EXTERNAL_SOURCE } from './case-to-import-item'

export interface TestinyWorkItem {
  id?: number
  integration_id?: number | null
  workitem_api_project_id?: string | number | null
  workitem_api_id?: string | number | null
  workitem_api_type_id?: string | number | null
  workitem_key?: string | null
  workitem_status?: string | null
  workitem_status_category?: string | null
  workitem_summary?: string | null
  /** `DEFECT`, else a requirement (CLI). */
  workitem_type?: string | null
  type?: string | null
  /** The Jira issue type's name, where Testiny sends one. */
  workitem_type_name?: string | null
  workitem_api_type_name?: string | null
  created_at?: string | null
  created_by?: number | null
  /** The case link, when the work item was read through the `wi_tc_values` mapping (one or several). */
  wi_tc_values?: TestinyWorkItemLinkValue | TestinyWorkItemLinkValue[] | null
}

export interface TestinyWorkItemLinkValue {
  workitem_id?: number
  testcase_id?: number
  created_at?: string | null
}

/** One integration from `GET integration/all?activeOnly=false` (a Jira Cloud or Jira Server site, or another tracker). */
export interface TestinyIntegration {
  id?: number
  type?: string | null
  integration_type?: string | null
  provider?: string | null
  name?: string | null
  url?: string | null
  base_url?: string | null
  baseUrl?: string | null
  server_url?: string | null
  site_url?: string | null
  settings?: Record<string, unknown> | null
  config?: Record<string, unknown> | null
}

export interface TestinyIntegrationRef {
  jira: boolean
  /** The site's origin and path without a trailing slash, when the integration names one. */
  baseUrl: string | null
}

const URL_KEYS = ['url', 'base_url', 'baseUrl', 'server_url', 'serverUrl', 'site_url', 'siteUrl', 'jira_url', 'jiraUrl', 'host']

function stringValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** An http(s) URL as a base for `/browse/<key>`, or null. */
function baseUrlOf(raw: string | null): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** Testiny integration id → whether it is Jira and its site's base URL. A row without a numeric id is skipped. */
export function testinyIntegrationRefs(rows: TestinyIntegration[]): Map<number, TestinyIntegrationRef> {
  const out = new Map<number, TestinyIntegrationRef>()
  for (const row of rows) {
    if (typeof row?.id !== 'number') continue
    const kind = [row.type, row.integration_type, row.provider, row.name].map(stringValue).filter(Boolean).join(' ')
    let raw: string | null = null
    for (const source of [row as Record<string, unknown>, row.settings ?? {}, row.config ?? {}]) {
      for (const key of URL_KEYS) {
        raw ??= stringValue((source as Record<string, unknown>)[key])
      }
    }
    out.set(row.id, { jira: /jira/i.test(kind), baseUrl: baseUrlOf(raw) })
  }
  return out
}

/** The case links a mapping read returned: one per (work item, case) pair, in order, without repeats. */
export function testinyWorkItemLinks(rows: TestinyWorkItem[]): Array<{ workItemId: number; testCaseId: number; createdAt?: string }> {
  const out: Array<{ workItemId: number; testCaseId: number; createdAt?: string }> = []
  const seen = new Set<string>()
  for (const row of rows) {
    const values = Array.isArray(row?.wi_tc_values) ? row.wi_tc_values : row?.wi_tc_values ? [row.wi_tc_values] : []
    for (const value of values) {
      const workItemId = typeof value?.workitem_id === 'number' ? value.workitem_id : row.id
      const testCaseId = value?.testcase_id
      if (typeof workItemId !== 'number' || typeof testCaseId !== 'number') continue
      const key = `${workItemId}|${testCaseId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ workItemId, testCaseId, ...(stringValue(value.created_at) ? { createdAt: stringValue(value.created_at)! } : {}) })
    }
  }
  return out
}

export function testinyWorkItemKind(row: TestinyWorkItem): 'requirement' | 'defect' {
  const type = stringValue(row.workitem_type) ?? stringValue(row.type)
  return type?.toUpperCase() === 'DEFECT' ? 'defect' : 'requirement'
}

/** A date `parseImportDate` takes, or undefined. */
function isoDate(value: unknown): string | undefined {
  const raw = stringValue(value)
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

export type TestinyWorkItemConversion =
  | { item: ImportWorkItem; reason?: undefined }
  | { item: null; reason: string }

/**
 * D2: a Testiny work item as an `importWorkItemsBulk` item. `externalId` is the Testiny id; the key, summary, status
 * and type are Testiny's cached Jira values; the URL is the Jira site's `/browse/<key>`; the author only when they match
 * a Testlane user. A work item with neither key nor summary can't be named: it is not imported (D5's warning).
 */
export function testinyWorkItemToImportItem(
  row: TestinyWorkItem,
  ctx: { integrations: Map<number, TestinyIntegrationRef>; users: Map<number, TestinyUserRef> },
): TestinyWorkItemConversion {
  if (typeof row?.id !== 'number') return { item: null, reason: 'it has no Testiny id' }
  const key = stringValue(row.workitem_key)?.slice(0, 100) ?? undefined
  const summary = stringValue(row.workitem_summary) ?? undefined
  if (!key && !summary) return { item: null, reason: 'it has neither a key nor a title' }
  const integration = typeof row.integration_id === 'number' ? ctx.integrations.get(row.integration_id) : undefined
  const browse = key && integration?.jira && integration.baseUrl ? `${integration.baseUrl}/browse/${encodeURIComponent(key)}` : undefined
  // The columns' sizes (`requirements`/`defects`: key, status and type 100, URL 500).
  const externalUrl = browse && browse.length <= 500 ? browse : undefined
  const status = stringValue(row.workitem_status)?.slice(0, 100)
  const type =
    (stringValue(row.workitem_api_type_name) ?? stringValue(row.workitem_type_name) ?? stringValue(row.workitem_type) ?? stringValue(row.type))?.slice(0, 100)
  const author = typeof row.created_by === 'number' ? ctx.users.get(row.created_by)?.testlaneUserId : undefined
  const createdAt = isoDate(row.created_at)
  return {
    item: {
      kind: testinyWorkItemKind(row),
      externalSource: TESTINY_EXTERNAL_SOURCE,
      externalId: String(row.id),
      ...(summary ? { title: summary.slice(0, 500) } : {}),
      ...(key ? { externalKey: key } : {}),
      ...(externalUrl ? { externalUrl } : {}),
      ...(status ? { externalStatus: status } : {}),
      ...(type ? { externalType: type } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(author ? { createdBy: author } : {}),
    },
  }
}
