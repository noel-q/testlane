import type { ExecStatus } from './demo-model'
import type { Priority, ResultStatus } from './types'

export const EXEC_PILL_MAP: Record<ExecStatus, string> = {
  'Not run': 'p-notrun',
  Passed: 'p-pass',
  Failed: 'p-fail',
  Blocked: 'p-block',
  Skipped: 'p-skip',
}

export const EXEC_RESULT_GLYPH: Record<ExecStatus, string> = {
  'Not run': '○',
  Passed: '✓',
  Failed: '✗',
  Blocked: '⊘',
  Skipped: '▶|',
}

export const EXEC_PILL_LABEL: Record<ExecStatus, string> = {
  'Not run': `${EXEC_RESULT_GLYPH['Not run']} Not run`,
  Passed: `${EXEC_RESULT_GLYPH.Passed} Passed`,
  Failed: `${EXEC_RESULT_GLYPH.Failed} Failed`,
  Blocked: `${EXEC_RESULT_GLYPH.Blocked} Blocked`,
  Skipped: `${EXEC_RESULT_GLYPH.Skipped} Skipped`,
}

export const EXEC_RESULT_COLOR: Record<ExecStatus, string> = {
  'Not run': 'var(--text3)',
  Passed: 'var(--pass)',
  Failed: 'var(--fail)',
  Blocked: 'var(--block)',
  Skipped: 'var(--skip)',
}

export function srbModifier(status: ExecStatus): 'n' | 'p' | 'f' | 'b' | 's' {
  if (status === 'Not run') return 'n'
  if (status === 'Passed') return 'p'
  if (status === 'Failed') return 'f'
  if (status === 'Blocked') return 'b'
  return 's'
}

export const EXEC_DOT_MAP: Record<ExecStatus, string> = {
  'Not run': 'd-n',
  Passed: 'd-p',
  Failed: 'd-f',
  Blocked: 'd-b',
  Skipped: 'd-s',
}

export const PRI_MAP: Record<Priority, string> = {
  critical: 'pr-crit',
  high: 'pr-high',
  medium: 'pr-med',
  low: 'pr-low',
}

export const PILL_MAP: Record<string, string> = {
  pass: 'p-pass',
  fail: 'p-fail',
  blocked: 'p-block',
  not_run: 'p-notrun',
  skip: 'p-skip',
  active: 'p-act',
  act: 'p-act',
}

export const RESULT_GLYPH: Record<ResultStatus, string> = {
  pass: EXEC_RESULT_GLYPH.Passed,
  fail: EXEC_RESULT_GLYPH.Failed,
  blocked: EXEC_RESULT_GLYPH.Blocked,
  not_run: EXEC_RESULT_GLYPH['Not run'],
  skip: EXEC_RESULT_GLYPH.Skipped,
}

export const RESULT_COLOR: Record<ResultStatus, string> = {
  pass: EXEC_RESULT_COLOR.Passed,
  fail: EXEC_RESULT_COLOR.Failed,
  blocked: EXEC_RESULT_COLOR.Blocked,
  not_run: EXEC_RESULT_COLOR['Not run'],
  skip: EXEC_RESULT_COLOR.Skipped,
}

export const PILL_LABEL: Record<ResultStatus, string> = {
  pass: `${RESULT_GLYPH.pass} Pass`,
  fail: `${RESULT_GLYPH.fail} Fail`,
  blocked: `${RESULT_GLYPH.blocked} Blocked`,
  not_run: `${RESULT_GLYPH.not_run} Not run`,
  skip: `${RESULT_GLYPH.skip} Skip`,
}

export const DOT_MAP: Record<ResultStatus, string> = {
  pass: 'd-p',
  fail: 'd-f',
  blocked: 'd-b',
  not_run: 'd-n',
  skip: 'd-s',
}

export const GROUP_ORDER: ResultStatus[] = ['fail', 'blocked', 'not_run', 'pass', 'skip']
export const GROUP_LABEL: Record<ResultStatus, string> = {
  fail: 'Failing',
  blocked: 'Blocked',
  not_run: 'Not run',
  pass: 'Passed',
  skip: 'Skipped',
}

export function nextCaseId(num: number): string {
  return `TC-${1000 + num}`
}

/** Shared donut diameter (px) — Dashboard and Test Runs must match. */
export const DONUT_CHART_SIZE = 122

/** Percent for donut charts: show >1% when count > 0 but share is below 1%. */
export function formatDonutPercent(count: number, total: number): string {
  if (total <= 0 || count <= 0) return '0%'
  const raw = (count / total) * 100
  if (raw > 0 && raw < 1) return '>1%'
  return `${Math.round(raw)}%`
}
