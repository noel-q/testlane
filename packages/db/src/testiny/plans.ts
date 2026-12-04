/**
 * WI-187: Testiny test plans as the input `createPlan` takes. Pure: the phase passes the user map. Shapes are from
 * Testiny's CLI names (`testplan`, a case mapping); no sample of a real answer was available, so each field is read
 * loosely.
 */

import { TESTINY_EXTERNAL_SOURCE, type TestinyUserRef } from './case-to-import-item'
import { testinyDocumentToMarkdown, type RichTextMode } from './document-to-markdown'

export interface TestinyTestPlan {
  id?: number
  project_id?: number
  title?: string | null
  description?: unknown
  created_at?: string | null
  created_by?: number | null
  modified_at?: string | null
  /** A plan defined by a Testiny query (conditions), under whichever name Testiny sends it. */
  query?: unknown
  query_text?: unknown
  testcase_query?: unknown
  filter?: unknown
  conditions?: unknown
  is_dynamic?: boolean | null
  type?: string | null
}

export interface TestinyPlanCaseValue {
  testcase_id?: number
  testplan_id?: number
  sort_index?: number | null
}

/** One row of a plan's case read through the mapping: a case with its link to the plan. */
export interface TestinyPlanCaseRow {
  id?: number
  testcase_testplan_values?: TestinyPlanCaseValue | TestinyPlanCaseValue[] | null
  testplan_testcase_values?: TestinyPlanCaseValue | TestinyPlanCaseValue[] | null
  sort_index?: number | null
}

const TITLE_MAX = 500
const TEXT_MAX = 65_535

export function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/** `YYYY-MM-DD` from a date or a date-time, or undefined. */
export function testinyDay(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const plain = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim())
  if (plain && Number.isFinite(Date.parse(plain[1]!))) return plain[1]
  const iso = isoDate(value)
  return iso?.slice(0, 10)
}

export function titleOf(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  return [...(text || fallback)].slice(0, TITLE_MAX).join('')
}

/** The query that defines a plan, as text, or null for a plan with a fixed case list. */
export function testinyPlanQuery(plan: TestinyTestPlan): string | null {
  for (const raw of [plan.query_text, plan.query, plan.testcase_query, plan.filter, plan.conditions]) {
    if (raw === null || raw === undefined || raw === '') continue
    if (typeof raw === 'string') return raw.trim() || null
    if (Array.isArray(raw) && raw.length === 0) continue
    if (typeof raw === 'object' && Object.keys(raw as object).length === 0) continue
    return JSON.stringify(raw)
  }
  return plan.is_dynamic === true || /query|dynamic/i.test(plan.type ?? '') ? '(the query was not returned)' : null
}

/** The plan's Testiny case ids, in Testiny's order (the mapping's `sort_index`, then the order read), without repeats. */
export function testinyPlanCaseIds(planId: number, rows: TestinyPlanCaseRow[]): number[] {
  const out: Array<{ id: number; sort: number; seq: number }> = []
  const seen = new Set<number>()
  rows.forEach((row, seq) => {
    const raw = row?.testcase_testplan_values ?? row?.testplan_testcase_values
    const values = Array.isArray(raw) ? raw : raw ? [raw] : []
    const value = values.find((v) => v?.testplan_id === undefined || v.testplan_id === planId)
    const id = value?.testcase_id ?? row?.id
    if (typeof id !== 'number' || seen.has(id)) return
    seen.add(id)
    const sort = typeof value?.sort_index === 'number' ? value.sort_index : typeof row.sort_index === 'number' ? row.sort_index : 0
    out.push({ id, sort, seq })
  })
  return out.sort((a, b) => a.sort - b.sort || a.seq - b.seq).map((r) => r.id)
}

export interface TestinyPlanInput {
  title: string
  description?: string
  externalSource: string
  externalId: string
  createdBy?: string
  createdAt?: string
  updatedAt?: string
}

/**
 * D2-D3: a plan's fields for `createPlan`. A query plan keeps its query under "Testiny query" in the description (never
 * Testlane's `queryDefinition`, §3.14).
 */
export function testinyPlanToInput(
  plan: TestinyTestPlan,
  ctx: { users: Map<number, TestinyUserRef>; richText: RichTextMode; query?: string | null },
): TestinyPlanInput | null {
  if (typeof plan?.id !== 'number') return null
  let description = testinyDocumentToMarkdown(plan.description, { richText: ctx.richText }).text.trim()
  // Plain text: the plan header shows the description as it is, so Markdown markers would show.
  if (ctx.query) description = [description, `Testiny query: ${ctx.query}`].filter(Boolean).join('\n\n')
  if (description.length > TEXT_MAX) description = `${description.slice(0, TEXT_MAX - 1)}…`
  const author = typeof plan.created_by === 'number' ? ctx.users.get(plan.created_by)?.testlaneUserId : undefined
  const createdAt = isoDate(plan.created_at)
  const updatedAt = isoDate(plan.modified_at)
  return {
    title: titleOf(plan.title, `Testiny plan ${plan.id}`),
    externalSource: TESTINY_EXTERNAL_SOURCE,
    externalId: String(plan.id),
    ...(description ? { description } : {}),
    ...(author ? { createdBy: author } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}
