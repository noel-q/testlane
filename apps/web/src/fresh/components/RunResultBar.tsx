export interface RunResultBarCounts {
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
  total: number
}

export function RunResultBar({
  passed,
  failed,
  blocked,
  skipped,
  notRun,
  total,
}: RunResultBarCounts) {
  const denominator = total || 1
  // XCUT-10: always render all 5 status segments (0-width when count is 0).
  const segments = [
    { key: 'passed', count: passed, color: 'var(--pass)' },
    { key: 'failed', count: failed, color: 'var(--fail)' },
    { key: 'blocked', count: blocked, color: 'var(--block)' },
    { key: 'skipped', count: skipped, color: 'var(--skip)' },
    { key: 'notRun', count: notRun, color: 'var(--border2)' },
  ]

  return (
    <div
      className="pl-run-bar"
      role="img"
      aria-label={`Passed ${passed}, failed ${failed}, blocked ${blocked}, skipped ${skipped}, not run ${notRun}`}
    >
      {segments.map((segment) => (
        <div
          key={segment.key}
          className="pl-run-bar-seg"
          style={{
            width: `${(segment.count / denominator) * 100}%`,
            background: segment.color,
            minWidth: segment.count === 0 ? 0 : undefined,
          }}
        />
      ))}
    </div>
  )
}
