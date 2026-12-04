import type { ExecStatus } from '../data/demo-model'
import type { ResultStatus } from '../data/types'
import { EXEC_RESULT_GLYPH } from '../data/ui-utils'

type ResultMark = ExecStatus | ResultStatus

function toExecStatus(status: ResultMark): ExecStatus {
  if (status === 'pass') return 'Passed'
  if (status === 'fail') return 'Failed'
  if (status === 'blocked') return 'Blocked'
  if (status === 'skip') return 'Skipped'
  if (status === 'not_run') return 'Not run'
  return status
}

export function ExecResultGlyph({
  status,
  className,
}: {
  status: ResultMark
  className?: string
}) {
  const exec = toExecStatus(status)
  const classes = className ? `exec-result-glyph ${className}` : 'exec-result-glyph'
  if (exec === 'Skipped') {
    return (
      <span className={`${classes} exec-result-glyph-skip`} aria-hidden>
        <svg viewBox="0 0 12 12" focusable="false">
          <path fill="currentColor" d="M1.2 2.35 L7.55 6 L1.2 9.65 Z" />
          <rect fill="currentColor" x="8.55" y="2.35" width="1.7" height="7.3" rx="0.35" />
        </svg>
      </span>
    )
  }
  return <span className={classes} aria-hidden>{EXEC_RESULT_GLYPH[exec]}</span>
}
