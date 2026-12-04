/**
 * VF-40 (Automated results ingestion API): the report formats a pipeline may post, and the one entry
 * point that turns a report's text into tests. Pure: no database imports, so the route parses the body
 * and the ingest service never re-parses. Another format is a new module plus a line in PARSERS.
 */

import { parseJunit } from './junit'
import { parsePlaywright } from './playwright'
import { DURATION_MS_MAX } from './limits'

export type TestStatus = 'pass' | 'fail' | 'blocked' | 'skip'

/** WI-158a (P8): a file a JSON result declares; the ingest answers an upload slot for it (task-05). */
export interface DeclaredAttachment {
  refId: string | null
  file: string
  /** Bytes. */
  size: number
  contentType: string | null
}

/** WI-158b (C3): one step of a try, as stored on its attempt (`RunCaseAttemptStep` in the schema). */
export interface ParsedStep {
  title: string
  status: TestStatus | null
  durationMs: number | null
  error: string | null
}

/** WI-158b (C2): an earlier try of a test (a retry, a rerun, the same key again in one post). */
export interface ParsedTry {
  status: TestStatus
  comment: string | null
  durationMs: number | null
  /** As ParsedTest's: revived from an ISO string where a job's chunk is read. */
  executedAt: Date | null
  steps?: ParsedStep[]
}

export interface ParsedTest {
  /** For a keyed JSON result: the path joined with " › " (empty when none). */
  classname: string
  /** For a keyed JSON result: the title, or the key when there is no title. */
  name: string
  status: TestStatus
  /** The failure's type, message and text on fail; the skip message on skip; null on pass. */
  comment: string | null
  /** WI-158a (A3): the JSON result's key: its identity (`target=automated`) or a case key (`target=cases`). */
  key?: string
  /** WI-158a (A4): the result's duration in ms (JUnit `time`, JSON `duration`); null or absent when not sent. */
  durationMs?: number | null
  /**
   * WI-158a: the result's own time (JSON `ts`), when valid and not ahead of the server; it wins over the report's.
   * A job's stored chunk holds it as an ISO string: revive it where the chunk is read.
   */
  executedAt?: Date | null
  /** WI-158a (A12): a JSON result's position in the posted `results` (0-based), reported with its errors. */
  index?: number
  /** WI-158a (A11): files declared for upload with this result (JSON only). */
  attachments?: DeclaredAttachment[]
  /** WI-158b (C2): the earlier tries of this test, in report order; this test is the last. */
  tries?: ParsedTry[]
  /** WI-158b (C3): this (last) try's steps. */
  steps?: ParsedStep[]
  /**
   * BUG-456 (E2): a test the run never started (Playwright `results: []`, e.g. the run stopped at `maxFailures`). It
   * records no result and no attempt: its case is found or made and its run case kept, or added, as Not run. Its
   * `status` is a placeholder (`'skip'`) for the type only and is never written; the ingest checks `notRun` first.
   */
  notRun?: true
}

export interface ParsedReport {
  /** The report's first timestamp (no offset is read as UTC), or null when it has none. */
  startedAt: Date | null
  /** One per classname + name; the last occurrence in the report sets the result, the earlier ones are its `tries`. */
  tests: ParsedTest[]
  /** WI-158b (C2): earlier occurrences of a classname + name, now kept as the last one's tries. */
  duplicates: number
  /** Test entries without a name, left out. */
  unnamed: number
}

/** WI-158a (A4): seconds (JUnit `time`, JSON `duration`) as whole ms, capped at the column; null when not a finite number ≥ 0. */
export function toDurationMs(seconds: unknown): number | null {
  const value = typeof seconds === 'string' ? (seconds.trim() === '' ? NaN : Number(seconds)) : seconds
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.min(Math.round(value * 1000), DURATION_MS_MAX)
}

/** WI-158b (C3): steps kept per try, at most; more become a last step "… N more steps". */
export const STEPS_MAX = 200
export const STEP_TITLE_MAX = 500
export const STEP_ERROR_MAX = 2_000

/** WI-158b (C2): a test that repeats an earlier one: the earlier becomes a try of it, in report order. */
export function withEarlierTry(earlier: ParsedTest, later: ParsedTest): ParsedTest {
  const tries: ParsedTry[] = [...(earlier.tries ?? [])]
  tries.push({
    status: earlier.status,
    comment: earlier.comment,
    durationMs: earlier.durationMs ?? null,
    executedAt: earlier.executedAt ?? null,
    ...(earlier.steps ? { steps: earlier.steps } : {}),
  })
  return { ...later, tries: [...tries, ...(later.tries ?? [])] }
}

/** WI-158b (C3): steps capped at STEPS_MAX, the rest counted in a last step "… N more steps". */
export function capSteps(steps: ParsedStep[]): ParsedStep[] {
  if (steps.length <= STEPS_MAX) return steps
  const kept = steps.slice(0, STEPS_MAX)
  kept.push({ title: `… ${steps.length - STEPS_MAX} more steps`, status: null, durationMs: null, error: null })
  return kept
}

export function cutText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

export type ReportParseErrorCode = 'INVALID_REPORT' | 'UNSUPPORTED_FORMAT'

export class ReportParseError extends Error {
  readonly code: ReportParseErrorCode

  constructor(code: ReportParseErrorCode, message?: string) {
    super(message ?? (code === 'UNSUPPORTED_FORMAT' ? 'Unsupported report format.' : 'Invalid report.'))
    this.name = 'ReportParseError'
    this.code = code
  }
}

export type ReportFormat = 'junit' | 'playwright'

const PARSERS: Record<ReportFormat, (text: string) => ParsedReport> = {
  junit: parseJunit,
  // WI-158b (P2): Playwright's JSON reporter output, posted as it is.
  playwright: (text) => parsePlaywright(text),
}

export const REPORT_FORMATS = Object.keys(PARSERS) as ReportFormat[]

export function isReportFormat(format: string): format is ReportFormat {
  return Object.prototype.hasOwnProperty.call(PARSERS, format)
}

/** Parses a report of the given format. Throws ReportParseError for an unknown format or a malformed report. */
export function parseReport(format: string, text: string): ParsedReport {
  if (!isReportFormat(format)) {
    throw new ReportParseError(
      'UNSUPPORTED_FORMAT',
      `Unsupported report format "${format}". Supported: ${REPORT_FORMATS.join(', ')}.`,
    )
  }
  return PARSERS[format](text)
}
