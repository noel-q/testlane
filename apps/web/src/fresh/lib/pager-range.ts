/**
 * WI-166: the shared pager's range text and its hide rule, as pure functions (`ListPager`, every list's footer).
 * Plain TS, no JSX, so `tsx --test` loads it.
 */

/** Thousands separator above 999, en-GB, on every pager ("1,234"). */
export function formatCount(n: number): string {
  return n > 999 ? n.toLocaleString('en-GB') : String(n)
}

export interface PagerRangeInput {
  /** 1-based. */
  page: number
  pageSize: number
  /** 0-based index of the page's first row; defaults to `(page - 1) * pageSize` (offset-paged callers pass it). */
  offset?: number
  /** Rows shown on this page. */
  rowCount: number
  /** The list's total; null when unknown ("of <to>+"). */
  total: number | null
  /** The total is a cap ("of 10,000+"). */
  totalCapped?: boolean
}

/** `from` and `to` are 1-based (both 0-based-end when the page is empty); `text` is what the pager shows. */
export function pagerRange({ page, pageSize, offset, rowCount, total, totalCapped = false }: PagerRangeInput): {
  from: number
  to: number
  text: string
} {
  const start = offset ?? (page - 1) * pageSize
  const from = rowCount === 0 ? 0 : start + 1
  const to = rowCount === 0 ? start : from + rowCount - 1
  const of = total == null ? `${formatCount(to)}+` : totalCapped ? `${formatCount(total)}+` : formatCount(total)
  const text = rowCount === 0 ? `0 of ${of}` : `${formatCount(from)}–${formatCount(to)} of ${of}`
  return { from, to, text }
}

/** Hidden when there is nothing to page: page 1, no rows and no next page (unless the caller keeps it). */
export function pagerHidden({
  page,
  rowCount,
  hasNext,
  hideWhenEmpty = true,
}: {
  page: number
  rowCount: number
  hasNext: boolean
  hideWhenEmpty?: boolean
}): boolean {
  return hideWhenEmpty && page <= 1 && rowCount === 0 && !hasNext
}
