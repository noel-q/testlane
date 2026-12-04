/**
 * WI-187 task-02: Testiny milestones as the input `createMilestone` takes. Pure: the phase passes the user map. The
 * field names are checked against a self-hosted Testiny 1.31 (BUG-478, 2026-11-13: `start_at` and `stop_at`); the names from
 * Testiny's docs and CLI (`start_date`, `due_date`) are still read as a fallback. Each field is read loosely.
 */

import { TESTINY_EXTERNAL_SOURCE, type TestinyUserRef } from './case-to-import-item'
import { testinyDocumentToMarkdown, type RichTextMode } from './document-to-markdown'
import { isoDate, testinyDay, titleOf } from './plans'

const TEXT_MAX = 65_535

export interface TestinyMilestone {
  id?: number
  project_id?: number
  title?: string | null
  name?: string | null
  description?: unknown
  /** BUG-478: a self-hosted Testiny 1.31 sends the dates as `start_at` and `stop_at` (the due date), ISO timestamps. */
  start_at?: string | null
  stop_at?: string | null
  /** The docs' and CLI's names: read when the 1.31 names are absent. */
  due_date?: string | null
  start_date?: string | null
  status?: string | null
  created_at?: string | null
  created_by?: number | null
}


export interface TestinyMilestoneInput {
  title: string
  description?: string
  dueDate?: string
  externalSource: string
  externalId: string
  createdBy?: string
  createdAt?: string
}

/**
 * WI-187 task-02 D2: a milestone for `createMilestone`. A start date has no Testlane field: it is the description's first
 * line ("Starts <date>."); status and progress are left to the report.
 */
export function testinyMilestoneToInput(
  milestone: TestinyMilestone,
  ctx: { users: Map<number, TestinyUserRef>; richText: RichTextMode },
): TestinyMilestoneInput | null {
  if (typeof milestone?.id !== 'number') return null
  const start = testinyDay(milestone.start_at ?? milestone.start_date)
  const body = testinyDocumentToMarkdown(milestone.description, { richText: ctx.richText }).text.trim()
  let description = [start ? `Starts ${start}.` : '', body].filter(Boolean).join('\n\n')
  if (description.length > TEXT_MAX) description = `${description.slice(0, TEXT_MAX - 1)}…`
  const dueDate = testinyDay(milestone.stop_at ?? milestone.due_date)
  const author = typeof milestone.created_by === 'number' ? ctx.users.get(milestone.created_by)?.testlaneUserId : undefined
  const createdAt = isoDate(milestone.created_at)
  return {
    title: titleOf(milestone.title ?? milestone.name, `Testiny milestone ${milestone.id}`),
    externalSource: TESTINY_EXTERNAL_SOURCE,
    externalId: String(milestone.id),
    ...(description ? { description } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(author ? { createdBy: author } : {}),
    ...(createdAt ? { createdAt } : {}),
  }
}
