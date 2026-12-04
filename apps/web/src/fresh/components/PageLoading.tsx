/**
 * XCUT-04: shared loading convention for App Router `loading.tsx` files.
 * Deliberately excluded from the protected testruns/runs-api route trees —
 * see the per-segment `loading.tsx` files that use this for the full list.
 */
export function PageLoading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="rl-page-loading" role="status" aria-live="polite">
      <div className="rl-spinner" aria-hidden />
      <div className="rl-page-loading-label">{label}</div>
    </div>
  )
}
