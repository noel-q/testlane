/**
 * The one switch that stops sending (N-WI-1): SCHEDULER_DISABLED_JOBS with
 * `mail.drain`. No database.
 * Run from packages/db:
 *   node --import tsx --test src/scheduler/disabled-jobs.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isSchedulerJobDisabled, parseDisabledJobs } from './disabled-jobs'

describe('isSchedulerJobDisabled', () => {
  it('reads mail.drain from the list', () => {
    assert.equal(isSchedulerJobDisabled('mail.drain', 'mail.drain'), true)
    assert.equal(isSchedulerJobDisabled('mail.drain', ' bulk-jobs.drain , mail.drain '), true)
  })

  it('is off when unset, empty or naming other jobs', () => {
    assert.equal(isSchedulerJobDisabled('mail.drain', undefined), false)
    assert.equal(isSchedulerJobDisabled('mail.drain', ''), false)
    assert.equal(isSchedulerJobDisabled('mail.drain', 'mail.drain-old,mail.scan-replies'), false)
  })

  it('defaults to process.env.SCHEDULER_DISABLED_JOBS', () => {
    const before = process.env.SCHEDULER_DISABLED_JOBS
    try {
      process.env.SCHEDULER_DISABLED_JOBS = 'mail.drain'
      assert.equal(isSchedulerJobDisabled('mail.drain'), true)
      delete process.env.SCHEDULER_DISABLED_JOBS
      assert.equal(isSchedulerJobDisabled('mail.drain'), false)
    } finally {
      if (before === undefined) delete process.env.SCHEDULER_DISABLED_JOBS
      else process.env.SCHEDULER_DISABLED_JOBS = before
    }
  })

  it('parses the same list the tick uses', () => {
    assert.deepEqual([...parseDisabledJobs('a, b,,a')], ['a', 'b'])
  })
})
