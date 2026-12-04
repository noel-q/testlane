/** Data-loading skeleton for an already-mounted client screen (BUG-35).
 *  Distinct from `PageLoading`, which is the App Router `loading.tsx` convention (XCUT-04). */
export function ScreenLoading({
  label = 'Loading…',
  lines = 4,
}: {
  label?: string
  lines?: number
}) {
  return (
    <div className="rl-screen-loading" role="status" aria-label={label}>
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          className={`rl-screen-loading-line${i % 2 === 0 ? ' rl-screen-loading-line-wide' : ''}`}
        />
      ))}
      <span>{label}</span>
    </div>
  )
}
