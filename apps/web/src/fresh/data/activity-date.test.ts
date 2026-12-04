/** Unit tests for the Activity tab's "Case created" date (WI-94). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatActivityDate } from './activity-date'
import { formatRelativeTime } from './demo-model'

const DAY = 24 * 60 * 60 * 1000

describe('formatActivityDate', () => {
  it('keeps the relative form at 29 days', () => {
    const iso = new Date(Date.now() - 29 * DAY).toISOString()
    assert.equal(formatActivityDate(iso), '29d ago')
  })

  it('switches to the absolute en-GB date at 31 days', () => {
    const now = Date.parse('2026-10-14T12:00:00Z')
    const thirtyOneDaysAgo = new Date(now - 31 * DAY).toISOString()
    assert.doesNotMatch(formatActivityDate(thirtyOneDaysAgo, now), /ago$/)
    assert.match(formatActivityDate(thirtyOneDaysAgo, now), /^13 \w+ 2026$/)
    assert.equal(formatActivityDate('2021-03-12T10:00:00Z', now), '12 Mar 2021')
  })

  it('leaves an invalid date as today (the relative helper)', () => {
    assert.equal(formatActivityDate('not a date'), formatRelativeTime('not a date'))
  })
})
