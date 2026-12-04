/**
 * WI-158a (upload a Test Run with its results through Testlane's API): the JSON results body, Testiny's
 * `AutomationResults` shape, read into the same ParsedReport the JUnit parser makes, so the ingest service and its
 * job don't care which format came in (A1). Pure: no database imports. The route validates the body with zod
 * first (task-02), so this trusts the shape and only maps it.
 */

import {
  capSteps,
  cutText,
  STEP_ERROR_MAX,
  STEP_TITLE_MAX,
  toDurationMs,
  withEarlierTry,
  type DeclaredAttachment,
  type ParsedReport,
  type ParsedStep,
  type ParsedTest,
  type TestStatus,
} from './formats'
import { JSON_COMMENT_MAX_BYTES } from './limits'

export type JsonResultStatus = 'passed' | 'pass' | 'failed' | 'fail' | 'blocked' | 'skipped' | 'skip' | 'passed_warn'

export interface JsonErrorLocation {
  file?: string
  line?: number
  column?: number
  step?: string
}

export interface JsonAttachment {
  refId?: string
  file: string
  /** Bytes. */
  size: number
  contentType?: string
}

/** One result of the body. It needs `key` or `title` (the route's schema says so). */
export interface JsonResult {
  key?: string
  title?: string
  path?: string[]
  status: JsonResultStatus
  /** Epoch ms. */
  ts?: number
  /** Seconds. */
  duration?: number
  error?: string
  detailMessage?: string
  errorLocation?: JsonErrorLocation
  /** WI-158b (C3): `{ id?, title, status?, duration?, error? }`, read leniently by jsonSteps. */
  steps?: unknown[]
  attachments?: JsonAttachment[]
  /** Testiny's per-result field values, read by the route (the first result's are the run fields). */
  fields?: string[]
}

export interface JsonResultsInput {
  results: JsonResult[]
}

/** A2: Testiny's statuses; `passed_warn` is a pass with a comment (Testlane has no warning status). */
export const JSON_STATUS: Record<JsonResultStatus, TestStatus> = {
  passed: 'pass',
  pass: 'pass',
  failed: 'fail',
  fail: 'fail',
  blocked: 'blocked',
  skipped: 'skip',
  skip: 'skip',
  passed_warn: 'pass',
}

export const PASSED_WITH_WARNING = 'Passed with warning'
export const COMMENT_CUT_SUFFIX = '… (cut)'
/** A result time this far ahead of the server is not trusted as its execution time. */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000
const PATH_SEPARATOR = ' › '

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * The text cut to at most `maxBytes` UTF-8 bytes, ending with "… (cut)" when it was cut. The cut steps back to a
 * code-point boundary, so a 4-byte character (a surrogate pair in the string) is never split.
 */
export function cutToUtf8Bytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text)
  if (bytes.length <= maxBytes) return text
  let end = Math.max(0, maxBytes - encoder.encode(COMMENT_CUT_SUFFIX).length)
  // A continuation byte (10xxxxxx) at `end` means `end` is inside a character: step back to its first byte.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return `${decoder.decode(bytes.subarray(0, end))}${COMMENT_CUT_SUFFIX}`
}

function locationLine(location: JsonErrorLocation | undefined): string {
  if (!location) return ''
  const where = [location.file?.trim(), location.line, location.column]
    .filter((part) => part !== undefined && part !== '')
    .join(':')
  const step = location.step?.trim()
  if (where) return step ? `at ${where} in step ${step}` : `at ${where}`
  return step ? `in step ${step}` : ''
}

/**
 * A5: `error`, a blank line, `detailMessage`, a blank line, the location; null when all are empty. Cut to 65,000
 * bytes, the location goes before the detail, so the error and the location always survive the cut. A2: a
 * `passed_warn` result is "Passed with warning", a blank line, then the error. A pass has no comment; a skip has
 * one only when an error is sent.
 */
export function jsonResultComment(result: JsonResult): string | null {
  const error = result.error?.trim() ?? ''
  if (result.status === 'passed_warn') {
    return cutToUtf8Bytes(error ? `${PASSED_WITH_WARNING}\n\n${error}` : PASSED_WITH_WARNING, JSON_COMMENT_MAX_BYTES)
  }
  const status = JSON_STATUS[result.status]
  if (status === 'pass') return null
  if (status === 'skip' && !error) return null
  const detail = result.detailMessage?.trim() ?? ''
  const location = locationLine(result.errorLocation)
  const parts = [error, detail, location].filter(Boolean)
  if (parts.length === 0) return null
  const whole = parts.join('\n\n')
  if (encoder.encode(whole).length <= JSON_COMMENT_MAX_BYTES) return whole
  // Too long: the location moves up before the detail, so only the detail (a stack, usually) is cut.
  return cutToUtf8Bytes([error, location, detail].filter(Boolean).join('\n\n'), JSON_COMMENT_MAX_BYTES)
}

function executedAtOf(ts: number | undefined, now: Date): Date | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null
  const at = new Date(ts)
  if (Number.isNaN(at.getTime())) return null
  return at.getTime() <= now.getTime() + FUTURE_TOLERANCE_MS ? at : null
}

function attachmentsOf(result: JsonResult): DeclaredAttachment[] | undefined {
  if (!result.attachments || result.attachments.length === 0) return undefined
  return result.attachments.map((a) => ({
    refId: a.refId ?? null,
    file: a.file,
    size: a.size,
    contentType: a.contentType ?? null,
  }))
}

/** WI-158b (C3): a step's status; anything else (or none) is no status. */
const STEP_STATUS: Record<string, TestStatus> = {
  passed: 'pass',
  pass: 'pass',
  failed: 'fail',
  fail: 'fail',
  skipped: 'skip',
  skip: 'skip',
  blocked: 'blocked',
}

/**
 * WI-158b (C3): the result's `steps` as stored on its try. Read leniently (the body schema took them as unknown before
 * WI-158b, so a post that sent other shapes still answers 200): an entry that isn't an object is left out; the title
 * is `title`, else `id`, else "Step n"; cut to 500 characters, errors to 2,000; at most 200 steps.
 */
export function jsonSteps(steps: unknown[] | undefined): ParsedStep[] | undefined {
  if (!steps || steps.length === 0) return undefined
  const out: ParsedStep[] = []
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const step = raw as Record<string, unknown>
    const title =
      (typeof step.title === 'string' && step.title.trim()) ||
      (typeof step.id === 'string' && step.id.trim()) ||
      `Step ${out.length + 1}`
    const status = typeof step.status === 'string' ? (STEP_STATUS[step.status.trim().toLowerCase()] ?? null) : null
    const error = typeof step.error === 'string' && step.error.trim() ? cutText(step.error.trim(), STEP_ERROR_MAX) : null
    out.push({ title: cutText(title, STEP_TITLE_MAX), status, durationMs: toDurationMs(step.duration), error })
  }
  return out.length > 0 ? capSteps(out) : undefined
}

/** A3: a keyed result is its key; otherwise its path and title, as a JUnit test is its classname and name. */
function identityOf(test: ParsedTest): string {
  return test.key !== undefined ? `key\u0000${test.key}` : `test\u0000${test.classname}\u0000${test.name}`
}

/**
 * The body's results as a ParsedReport. The same identity twice is one test: the last occurrence sets the result, in
 * its own place (as the JUnit parser does); WI-158b (C2): the earlier ones are its `tries`, in order, and
 * `duplicates` counts them.
 */
export function parseJsonResults(input: JsonResultsInput, now: Date): ParsedReport {
  const byIdentity = new Map<string, ParsedTest>()
  let duplicates = 0
  for (const [index, result] of input.results.entries()) {
    const key = result.key?.trim() || undefined
    const title = result.title?.trim() ?? ''
    const classname = (result.path ?? []).map((part) => part.trim()).join(PATH_SEPARATOR)
    const test: ParsedTest = {
      classname,
      name: title || key || '',
      status: JSON_STATUS[result.status],
      comment: jsonResultComment(result),
      ...(key !== undefined ? { key } : {}),
      durationMs: toDurationMs(result.duration),
      executedAt: executedAtOf(result.ts, now),
      index,
    }
    const attachments = attachmentsOf(result)
    if (attachments) test.attachments = attachments
    const steps = jsonSteps(result.steps)
    if (steps) test.steps = steps
    const identity = identityOf(test)
    const earlier = byIdentity.get(identity)
    if (earlier) {
      duplicates += 1
      byIdentity.delete(identity)
      byIdentity.set(identity, withEarlierTry(earlier, test))
    } else {
      byIdentity.set(identity, test)
    }
  }
  const tests = [...byIdentity.values()]
  let startedAt: Date | null = null
  // WI-158b: an earlier try's time counts too (the run started with the first try).
  for (const at of tests.flatMap((test) => [test.executedAt, ...(test.tries ?? []).map((t) => t.executedAt)])) {
    if (at && (!startedAt || at.getTime() < startedAt.getTime())) startedAt = at
  }
  return { startedAt, tests, duplicates, unnamed: 0 }
}
