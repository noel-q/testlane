'use client'

import type { RealRunMembershipListItem } from '@/lib/testlane/run-client'
import { RESULT_COLOR } from '../../data/ui-utils'
import { ExecResultGlyph } from '../ExecResultGlyph'

const results: Array<[RealRunMembershipListItem['status'], string]> = [
  ['not_run', 'Not run'],
  ['pass', 'Passed'],
  ['fail', 'Failed'],
  ['blocked', 'Blocked'],
  ['skip', 'Skipped'],
]

export function InlineResultSelect({
  value,
  disabled,
  onChange,
}: {
  value: RealRunMembershipListItem['status']
  disabled: boolean
  onChange: (value: RealRunMembershipListItem['status']) => void
}) {
  return (
    <span className="rv2-result-cell">
      <span className="rv2-result-glyph" style={{ color: RESULT_COLOR[value] }}>
        <ExecResultGlyph status={value} />
      </span>
      <select
        className="rv2-bare-select"
        value={value}
        disabled={disabled}
        aria-label="Overall result"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onChange={(event) => onChange(event.target.value as RealRunMembershipListItem['status'])}
      >
        {results.map(([result, label]) => <option key={result} value={result}>{label}</option>)}
      </select>
    </span>
  )
}
