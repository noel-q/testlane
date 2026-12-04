'use client'

import { useId, useState } from 'react'

/** One case that can't be added, with the required fields it lacks. */
export interface BlockedCase {
  id: string
  caseRef: string
  title: string
  fields: string[]
}

interface BlockedCasesWarningProps {
  /** How many selected cases can't be added. */
  count: number
  /** The selected cases in play (an Add cases popup leaves out the ones already there); all blocked when `count` reaches it. */
  total: number
  /** Up to 50 of them, in order; "and N more" covers the rest. */
  cases: BlockedCase[]
  /** True while the selection is being counted or the ids fetched: the buttons wait. */
  busy: boolean
  onDeselect: () => void
  /** Why Deselect them changed nothing (a cap, a failed request). */
  error?: string | null
}

const fmt = (n: number) => n.toLocaleString('en-US')

/**
 * BUG-423: the yellow warning for selected cases that can't be added because a required field is empty, with
 * Show cases (ref, title, the empty fields) and Deselect them. Knows nothing about runs, so other pickers can
 * reuse it (WI-169).
 */
export function BlockedCasesWarning({ count, total, cases, busy, onDeselect, error }: BlockedCasesWarningProps) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  if (count <= 0) return null
  const sentence =
    count >= total
      ? `None of the ${fmt(count)} selected case${count === 1 ? '' : 's'} can be added: a required field is empty.`
      : `${fmt(count)} case${count === 1 ? '' : 's'} can't be added: a required field is empty. Add skips ${count === 1 ? 'it' : 'them'}.`
  const more = count - cases.length

  return (
    <div className="rr-callout rr-warn bcw">
      <i className="ti ti-alert-triangle" aria-hidden />
      <div className="bcw-body">
        <div className="bcw-head">
          <span role="status" aria-live="polite">{sentence}</span>
          <span className="bcw-actions">
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={open}
              aria-controls={listId}
              disabled={busy}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? 'Hide cases' : 'Show cases'}
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onDeselect}>
              Deselect them
            </button>
          </span>
        </div>
        {error ? (
          <div className="bcw-error" role="alert">
            {error}
          </div>
        ) : null}
        {open ? (
          <div id={listId} className="bcw-list">
            <ul>
              {cases.map((row) => (
                <li key={row.id}>
                  <span className="bcw-ref">{row.caseRef}</span>
                  <span className="bcw-title">{row.title}</span>
                  {row.fields.length > 0 ? <span className="bcw-fields">— {row.fields.join(', ')}</span> : null}
                </li>
              ))}
            </ul>
            {more > 0 ? <div className="bcw-more">and {fmt(more)} more</div> : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
