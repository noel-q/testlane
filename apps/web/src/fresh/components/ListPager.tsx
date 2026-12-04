'use client'

import { pagerHidden, pagerRange } from '../lib/pager-range'
import { StyledSelect } from './StyledSelect'

/**
 * ListPager — the one pager for every list (WI-166; first shared by the Admin lists, WI-122): "Rows per page:",
 * a compact `StyledSelect`, "1–25 of N" and previous and next arrows, on one line. No page jump, nothing in the
 * URL. Client-paged callers pass `hasNext = page * pageSize < total`; server-paged callers pass what the server
 * says (a full page means there may be more); offset-paged callers pass `offset`.
 *
 * Narrow form: the root is a CSS container (`container: list-pager / inline-size`), so under about 340px of its
 * own width the label hides, and under about 220px the range text may ellipsize, wherever a side panel narrows
 * the list. A container takes no width from its content: the pager must sit full-width or in a `flex: 1` slot,
 * never in a box that sizes to it, or it collapses to 0.
 */

const DEFAULT_PAGE_SIZES = [10, 25, 50, 100] as const

export interface ListPagerProps {
  /** 1-based. */
  page: number
  pageSize: number
  pageSizes?: readonly number[]
  /** 0-based index of the page's first row; defaults to `(page - 1) * pageSize`. */
  offset?: number
  /** Rows shown on this page. */
  rowCount: number
  /** The list's total; null when it isn't known (shown as "of <to>+", Test Cases' unknown form). */
  total: number | null
  /** The total is a cap ("of 10,000+"). */
  totalCapped?: boolean
  hasNext: boolean
  loading?: boolean
  /** Hide the pager on page 1 with no rows and no next page (default true). */
  hideWhenEmpty?: boolean
  /** Shown in place of "0 of 0" when the list is empty. */
  emptyText?: string
  /** Added to the root. */
  className?: string
  onPage: (page: number) => void
  /** A new size always goes back to page 1: the caller sets both. */
  onPageSize: (size: number) => void
}

export function ListPager({
  page,
  pageSize,
  pageSizes = DEFAULT_PAGE_SIZES,
  offset,
  rowCount,
  total,
  totalCapped = false,
  hasNext,
  loading = false,
  hideWhenEmpty = true,
  emptyText,
  className,
  onPage,
  onPageSize,
}: ListPagerProps) {
  // Nothing to page: the table's own empty text shows.
  if (pagerHidden({ page, rowCount, hasNext, hideWhenEmpty })) return null

  const range = pagerRange({ page, pageSize, offset, rowCount, total, totalCapped })
  const text = emptyText !== undefined && rowCount === 0 && total === 0 ? emptyText : range.text

  return (
    <div className={['tc-pagination', 'list-pager', className].filter(Boolean).join(' ')}>
      <span className="list-pager-label">Rows per page:</span>
      <StyledSelect
        size="sm"
        ariaLabel="Rows per page"
        title="Rows per page"
        value={String(pageSize)}
        options={pageSizes.map((size) => ({ value: String(size), label: String(size) }))}
        onChange={(next) => onPageSize(Number(next))}
      />
      <span className="list-pager-range">{text}</span>
      <button
        type="button"
        className="list-pager-btn"
        aria-label="Previous page"
        disabled={loading || page <= 1}
        onClick={() => onPage(page - 1)}
      >
        <i className="ti ti-chevron-left" aria-hidden />
      </button>
      <button
        type="button"
        className="list-pager-btn"
        aria-label="Next page"
        disabled={loading || !hasNext}
        onClick={() => onPage(page + 1)}
      >
        <i className="ti ti-chevron-right" aria-hidden />
      </button>
    </div>
  )
}
