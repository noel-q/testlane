'use client'

/**
 * One change in a case's History tab (N-BUG-63): field, old value struck through, arrow, new value, on one line cut
 * by CSS. A long or multi-line change gets **Show change**, which opens the full Before and After as plain text
 * (what was stored, not rendered). No diff: Testlane has no text-diff helper and this adds no dependency.
 */

import { useId, useState } from 'react'

/** Above this many characters, or with a line break, a value is cut on the row and the toggle appears. */
const SHORT_CHANGE_MAX = 60

function isLong(value: string): boolean {
  return value.length > SHORT_CHANGE_MAX || /[\r\n]/.test(value)
}

export function CaseVersionChangeRow({ field, from, to }: { field: string; from: string; to: string }) {
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  const long = isLong(from) || isLong(to)
  return (
    <div className="cv-change-wrap">
      <div className="cv-change">
        <span className="cv-field">{field}</span>
        <span className="cv-from" title={from}>{from || '—'}</span>
        <span className="cv-arrow">→</span>
        <span className="cv-to" title={to}>{to || '—'}</span>
        {long ? (
          <button
            type="button"
            className="cv-toggle"
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? 'Hide change' : 'Show change'}
          </button>
        ) : null}
      </div>
      {long ? (
        <div className="cv-detail" id={detailId} hidden={!expanded}>
          {expanded ? (
            <>
              <div className="cv-detail-label">Before</div>
              <div className="cv-detail-from">{from || '—'}</div>
              <div className="cv-detail-label">After</div>
              <div className="cv-detail-to">{to || '—'}</div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
