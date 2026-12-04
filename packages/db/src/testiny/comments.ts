/**
 * WI-186 task-02: Testiny's test-case comments as the items `importCaseCommentsBulk` takes. Pure: the phase passes
 * the case and user maps. Shapes are from Testiny's CLI names (a `comment` entity, linked to cases through a mapping);
 * no real sample was available, so each field is read loosely. Run (execution) comments are WI-77's, never these.
 */

import type { ImportCaseCommentItem } from '../../services/ImportBulkService'
import { TESTINY_EXTERNAL_SOURCE, type TestinyUserRef } from './case-to-import-item'
import { testinyDocumentToMarkdown, type RichTextMode } from './document-to-markdown'

export interface TestinyCommentLinkValue {
  comment_id?: number
  testcase_id?: number
}

export interface TestinyComment {
  id?: number
  /** The text, under whichever name Testiny sends it (rich text: Testiny's JSON document or a string). */
  text?: unknown
  comment_text?: unknown
  content?: unknown
  content_text?: unknown
  body?: unknown
  created_at?: string | null
  created_by?: number | null
  $created_by_name?: string | null
  /** The case, when the comment carries it, or through the mapping read. */
  testcase_id?: number | null
  comment_testcase_values?: TestinyCommentLinkValue | TestinyCommentLinkValue[] | null
  testcase_comment_values?: TestinyCommentLinkValue | TestinyCommentLinkValue[] | null
  /** A comment on a run or a result: not a case comment (WI-77). */
  testrun_id?: number | null
  testrun_testcase_id?: number | null
  result_id?: number | null
  /** WI-185 (Riley's sample, 2026-11-13): `ATTACHMENT` for a comment that carries files (its `attachment` list). */
  type?: string | null
  attachment?: unknown
}

const BODY_MAX = 65_535

/** The Testiny case ids a comment row belongs to (one, or several through the mapping). */
export function testinyCommentCaseIds(row: TestinyComment): number[] {
  const out = new Set<number>()
  for (const raw of [row.comment_testcase_values, row.testcase_comment_values]) {
    const values = Array.isArray(raw) ? raw : raw ? [raw] : []
    for (const v of values) if (typeof v?.testcase_id === 'number') out.add(v.testcase_id)
  }
  if (out.size === 0 && typeof row.testcase_id === 'number') out.add(row.testcase_id)
  return [...out]
}

/** True for a comment on a run or a result, which this import leaves to WI-77. */
export function isRunComment(row: TestinyComment): boolean {
  return [row.testrun_id, row.testrun_testcase_id, row.result_id].some((v) => typeof v === 'number' && v > 0)
}

/** WI-185: a comment that carries files rather than text (Testiny's Attachments tab). */
export function isAttachmentComment(row: TestinyComment): boolean {
  return row?.type === 'ATTACHMENT'
}

function rawText(row: TestinyComment): unknown {
  return row.text ?? row.comment_text ?? row.content ?? row.content_text ?? row.body
}

/**
 * BUG-464 (R4): an `ATTACHMENT` comment with no text is the files alone; the comments phase skips it without a warning
 * (the attachments phase brings its files). One with text still imports its text as a comment.
 */
export function isTextlessAttachmentComment(row: TestinyComment): boolean {
  return isAttachmentComment(row) && !testinyDocumentToMarkdown(rawText(row), { richText: 'basic' }).text.trim()
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function authorName(row: TestinyComment, users: Map<number, TestinyUserRef>): string {
  const user = typeof row.created_by === 'number' ? users.get(row.created_by) : undefined
  const name = user?.name?.trim() || (typeof row.$created_by_name === 'string' ? row.$created_by_name.trim() : '')
  if (name) return name
  return typeof row.created_by === 'number' ? `Testiny user ${row.created_by}` : 'Testiny user'
}

export type TestinyCommentConversion = { item: ImportCaseCommentItem; reason?: undefined } | { item: null; reason: string }

/**
 * D2: one comment on one Testlane case. The author is the matched Testlane user; otherwise the importer writes it and the
 * body starts "<Testiny author name>: ". The date is Testiny's. Rich text goes through the case converter's Markdown
 * rules; an image stays `[image: name]` (Testlane comments are plain text).
 */
export function testinyCommentToImportItem(
  row: TestinyComment,
  ctx: { caseId: string; users: Map<number, TestinyUserRef>; richText: RichTextMode },
): TestinyCommentConversion {
  if (typeof row?.id !== 'number') return { item: null, reason: 'it has no Testiny id' }
  const raw = rawText(row)
  let text = testinyDocumentToMarkdown(raw, { richText: ctx.richText }).text.trim()
  if (!text) return { item: null, reason: 'it has no text' }
  const author = typeof row.created_by === 'number' ? ctx.users.get(row.created_by)?.testlaneUserId : undefined
  if (!author) text = `${authorName(row, ctx.users)}: ${text}`
  if (text.length > BODY_MAX) text = `${text.slice(0, BODY_MAX - 1)}…`
  const createdAt = isoDate(row.created_at)
  return {
    item: {
      caseId: ctx.caseId,
      body: text,
      externalSource: TESTINY_EXTERNAL_SOURCE,
      externalId: String(row.id),
      ...(author ? { authorId: author } : {}),
      ...(createdAt ? { createdAt } : {}),
    },
  }
}
