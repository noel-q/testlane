import type { ExecStatus } from '../data/demo-model'
import { ExecResultGlyph } from './ExecResultGlyph'
import { RunDonut } from './RunDonut'

type FilterTab = 'all' | ExecStatus

export function RunStatusInfographic({
  pass,
  fail,
  blocked,
  notrun,
  skipped = 0,
  size = 96,
  compact = false,
  showCompleteLabel = true,
  showDoneCount = false,
  interactive = false,
  onStatusClick,
  activeStatus,
}: {
  pass: number
  fail: number
  blocked: number
  notrun: number
  skipped?: number
  size?: number
  compact?: boolean
  showCompleteLabel?: boolean
  showDoneCount?: boolean
  interactive?: boolean
  onStatusClick?: (status: ExecStatus) => void
  activeStatus?: FilterTab
}) {
  const clickable = !!onStatusClick
  const total = pass + fail + blocked + notrun + skipped
  const done = pass + fail + blocked + skipped

  function statusLi(status: ExecStatus, count: number, color: string, label: string) {
    const active = activeStatus === status
    const inner = (
      <>
        <span className="rsi-glyph" style={{ color }}><ExecResultGlyph status={status} /></span>
        <span className="rsi-n" style={{ color }}>{count}</span>
        <span className="rsi-lbl">{label}</span>
      </>
    )
    if (clickable) {
      return (
        <li className={active ? 'rsi-active' : undefined}>
          <button
            type="button"
            aria-pressed={active}
            aria-label={`${label}: ${count}`}
            onClick={() => onStatusClick?.(status)}
            className="rsi-status-btn"
          >
            {inner}
          </button>
        </li>
      )
    }
    return <li>{inner}</li>
  }

  return (
    <div
      className={`run-status-info pie-block${compact ? ' compact' : ''}`}
      style={{ ['--pieSize' as string]: `${size}px` }}
    >
      <div className="run-status-chart">
        <RunDonut
          pass={pass}
          fail={fail}
          blocked={blocked}
          notrun={notrun}
          skipped={skipped}
          size={size}
          showCompleteLabel={showCompleteLabel}
          interactive={interactive}
        />
        {showDoneCount ? (
          <div className="rsi-done">
            {done.toLocaleString()} of {total.toLocaleString()} test cases done
          </div>
        ) : null}
      </div>
      <div className="run-status-col">
        <ul className="run-status-list">
          {statusLi('Passed', pass, 'var(--pass)', 'Passed')}
          {statusLi('Failed', fail, 'var(--fail)', 'Failed')}
          {statusLi('Blocked', blocked, 'var(--block)', 'Blocked')}
          {/* XCUT-10 / RUNS-03: always show all 5 statuses, including Skipped at 0 */}
          {statusLi('Skipped', skipped, 'var(--skip)', 'Skipped')}
          {statusLi('Not run', notrun, 'var(--notrun-text)', 'Not run')}
        </ul>
      </div>
    </div>
  )
}
