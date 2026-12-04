import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { PENDING_REPORT_MAX_AGE_MS, openReportIssue, takePendingReportIssue } from './report-issue-events'

// openReportIssue needs a window with dispatchEvent; node has EventTarget and CustomEvent.
const g = globalThis as unknown as { window?: EventTarget }
let hadWindow = false

beforeEach(() => {
  hadWindow = 'window' in g
  if (!hadWindow) g.window = new EventTarget()
  takePendingReportIssue() // start empty
})

afterEach(() => {
  if (!hadWindow) delete g.window
})

describe('the pending Report an issue request (N-BUG-76)', () => {
  it('is returned when taken at once', () => {
    openReportIssue({ summary: 'Boom' })
    assert.deepEqual(takePendingReportIssue(), { summary: 'Boom' })
  })

  it('is returned up to the limit', () => {
    openReportIssue({ summary: 'Edge' })
    assert.deepEqual(takePendingReportIssue(Date.now() + PENDING_REPORT_MAX_AGE_MS - 50), { summary: 'Edge' })
  })

  it('is dropped once older than 5 seconds, and is gone afterwards', () => {
    assert.equal(PENDING_REPORT_MAX_AGE_MS, 5_000)
    openReportIssue({ summary: 'Old toast' })
    assert.equal(takePendingReportIssue(Date.now() + 5_001), null)
    assert.equal(takePendingReportIssue(), null)
  })

  it('is taken only once', () => {
    openReportIssue()
    assert.deepEqual(takePendingReportIssue(), {})
    assert.equal(takePendingReportIssue(), null)
  })
})
