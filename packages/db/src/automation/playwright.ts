/**
 * WI-158b (P2, C5): Playwright's JSON reporter output (`--reporter=json`) → tests. Pure: no database imports.
 *
 * One test per spec and project: `classname` is the suite titles joined with " › " (the file first), plus
 * ` [<projectName>]` when the project has a name; `name` is the spec's title. A test's `results[]`, sorted by `retry`,
 * are its tries: the last sets the result, the earlier ones are `tries` (C2). Per try: the status, the duration (ms),
 * the start time, the error's message and stack, and the top-level steps. `attachments` and `config` are never read
 * (the report embeds absolute paths there). A try is read against the test's `expectedStatus` (`test.fail()`, BUG-455);
 * a test with no results (never started) is kept as `notRun` (BUG-456).
 */

import { cutToUtf8Bytes } from './json'
import {
  capSteps,
  cutText,
  ReportParseError,
  STEP_ERROR_MAX,
  STEP_TITLE_MAX,
  type ParsedReport,
  type ParsedStep,
  type ParsedTest,
  type ParsedTry,
  type TestStatus,
  withEarlierTry,
} from './formats'
import { DURATION_MS_MAX, JSON_COMMENT_MAX_BYTES } from './limits'

type Json = Record<string, unknown>

/** A result time this far ahead of the server is not trusted as its execution time (as JSON `ts`). */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000
const PATH_SEPARATOR = ' › '
// Playwright colours its messages for a terminal; the codes are noise in a comment.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g

const STATUS: Record<string, TestStatus> = {
  passed: 'pass',
  failed: 'fail',
  timedOut: 'fail',
  interrupted: 'fail',
  skipped: 'skip',
}

const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const asArray = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const stripAnsi = (value: string): string => value.replace(ANSI, '')

/** Playwright's durations are milliseconds already. */
function durationOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.min(Math.round(value), DURATION_MS_MAX)
}

function timeOf(value: unknown, now: Date): Date | null {
  if (typeof value !== 'string' || !value) return null
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return null
  return at.getTime() <= now.getTime() + FUTURE_TOLERANCE_MS ? at : null
}

/** The result's error: `error`, else the first of `errors` (older and newer reporters differ). */
function errorOf(result: Json): Json | null {
  if (isObject(result.error)) return result.error
  return asArray(result.errors)[0] ?? null
}

/**
 * The comment: the error's message, a blank line, its stack, cut to 65,000 bytes (A5). Playwright's stack repeats the
 * message as its first lines, so only the part after the message is kept. A skip's comment is its skip reason.
 */
function commentOf(result: Json, status: TestStatus, test: Json): string | null {
  const error = errorOf(result)
  if (error) {
    const message = stripAnsi(text(error.message)).trim()
    let stack = stripAnsi(text(error.stack)).trim()
    if (message && stack.startsWith(message)) stack = stack.slice(message.length).trim()
    const whole = [message, stack].filter(Boolean).join('\n\n')
    return whole ? cutToUtf8Bytes(whole, JSON_COMMENT_MAX_BYTES) : null
  }
  if (status === 'skip') {
    const skip = asArray(test.annotations).find((a) => a.type === 'skip' && text(a.description).trim())
    return skip ? cutText(text(skip.description).trim(), STEP_ERROR_MAX) : null
  }
  return null
}

/** C3: the try's top-level steps; a step with an error failed, else it passed. */
function stepsOf(result: Json): ParsedStep[] | undefined {
  const steps = asArray(result.steps).map((step, index): ParsedStep => {
    const error = isObject(step.error) ? stripAnsi(text(step.error.message)).trim() : ''
    return {
      title: cutText(text(step.title).trim() || `Step ${index + 1}`, STEP_TITLE_MAX),
      status: error ? 'fail' : 'pass',
      durationMs: durationOf(step.duration),
      error: error ? cutText(error, STEP_ERROR_MAX) : null,
    }
  })
  return steps.length > 0 ? capSteps(steps) : undefined
}

const FAILED_AS_EXPECTED = 'Failed as expected (marked test.fail()).'
const PASSED_UNEXPECTEDLY = 'Expected to fail (marked test.fail()), but passed.'

/**
 * BUG-455 (E1): a try read against the test's `expectedStatus`, as Playwright's own summary counts it. A `skipped` try
 * is Skip. Under `test.fail()` (`expectedStatus: 'failed'`) a `failed` try is Pass and any other (`passed`, `timedOut`,
 * `interrupted`) is Fail; a `passed` try says so unless it carries its own error. Otherwise STATUS stands.
 */
function statusOf(result: Json, test: Json): { status: TestStatus; comment: string | null } {
  const raw = text(result.status)
  if (raw !== 'skipped' && text(test.expectedStatus) === 'failed') {
    if (raw === 'failed') return { status: 'pass', comment: FAILED_AS_EXPECTED }
    const comment = commentOf(result, 'fail', test)
    return { status: 'fail', comment: comment ?? (raw === 'passed' ? PASSED_UNEXPECTEDLY : null) }
  }
  const status = STATUS[raw] ?? 'fail'
  return { status, comment: commentOf(result, status, test) }
}

function tryOf(result: Json, test: Json, now: Date): ParsedTry {
  const { status, comment } = statusOf(result, test)
  const steps = stepsOf(result)
  return {
    status,
    comment,
    durationMs: durationOf(result.duration),
    executedAt: timeOf(result.startTime, now),
    ...(steps ? { steps } : {}),
  }
}

export function parsePlaywright(body: string, now: Date = new Date()): ParsedReport {
  let report: unknown
  try {
    report = JSON.parse(body.charCodeAt(0) === 0xfeff ? body.slice(1) : body)
  } catch {
    throw new ReportParseError('INVALID_REPORT', 'Not a Playwright JSON report: the body is not JSON.')
  }
  if (!isObject(report) || !Array.isArray(report.suites)) {
    throw new ReportParseError('INVALID_REPORT', 'Not a Playwright JSON report: it has no "suites" array.')
  }

  const tests: ParsedTest[] = []
  let unnamed = 0
  const walk = (suite: Json, titles: string[]) => {
    const here = text(suite.title).trim() ? [...titles, text(suite.title).trim()] : titles
    for (const spec of asArray(suite.specs)) {
      const name = text(spec.title).trim()
      for (const test of asArray(spec.tests)) {
        if (!name) {
          unnamed += 1
          continue
        }
        const results = asArray(test.results).sort((a, b) => Number(a.retry ?? 0) - Number(b.retry ?? 0))
        const project = text(test.projectName).trim()
        const classname = here.join(PATH_SEPARATOR) + (project ? ` [${project}]` : '')
        if (results.length === 0) {
          // BUG-456 (E2): the run stopped before this test. No result, no tries: its run case stays Not run.
          tests.push({ classname, name, status: 'skip', comment: null, notRun: true })
          continue
        }
        const tries = results.map((result) => tryOf(result, test, now))
        const last = tries[tries.length - 1]
        tests.push({
          classname,
          name,
          status: last.status,
          comment: last.comment,
          durationMs: last.durationMs,
          executedAt: last.executedAt,
          ...(last.steps ? { steps: last.steps } : {}),
          ...(tries.length > 1 ? { tries: tries.slice(0, -1) } : {}),
        })
      }
    }
    for (const nested of asArray(suite.suites)) walk(nested, here)
  }
  for (const suite of asArray(report.suites)) walk(suite, [])

  // The same file, titles, spec and project twice (two specs with one title) is one test; the later sets the result.
  // BUG-456: a never-started test is never a try. Beside one that ran, it is dropped; two never-started ones are one.
  const byIdentity = new Map<string, ParsedTest>()
  for (const test of tests) {
    const identity = `${test.classname}\u0000${test.name}`
    const earlier = byIdentity.get(identity)
    if (earlier && test.notRun) continue
    if (earlier) byIdentity.delete(identity)
    byIdentity.set(identity, earlier && !earlier.notRun ? withEarlierTry(earlier, test) : test)
  }
  const out = [...byIdentity.values()]
  // C2: every earlier try (a retry, or a repeated spec) counts, as a repeated JSON key does.
  const duplicates = out.reduce((n, t) => n + (t.tries?.length ?? 0), 0)

  const stats = isObject(report.stats) ? report.stats : {}
  let startedAt = timeOf(stats.startTime, now)
  if (!startedAt) {
    for (const at of out.flatMap((t) => [t.executedAt, ...(t.tries ?? []).map((x) => x.executedAt)])) {
      if (at && (!startedAt || at.getTime() < startedAt.getTime())) startedAt = at
    }
  }
  return { startedAt, tests: out, duplicates, unnamed }
}
