/**
 * Scheduler tick unit tests (WI-08, WI-09, WI-10): the due rule, the grace,
 * the kill switch and the runner. No database: the runner takes the registry
 * and a fake finish recorder.
 * Run from packages/db:
 *   node --import tsx --test src/scheduler/tick.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DUE_GRACE_SECONDS,
  jobDueState,
  parseDisabledJobs,
  parseUtcDateTime,
  runClaimedJob,
  SCHEDULER_JOBS,
  serialiseJobResult,
  type JobFinish,
  type SchedulerJobDefinition,
} from './tick'

const NOW = new Date('2026-10-08T12:00:00Z')
const secondsBefore = (s: number) => new Date(NOW.getTime() - s * 1000)
const oneMinute = { everyMinutes: 1 }
const daily = { everyMinutes: 1440 }

describe('jobDueState', () => {
  it('is due when the job has never run', () => {
    assert.equal(jobDueState(null, oneMinute, NOW), 'due')
    assert.equal(jobDueState({ lastStartedAt: null, leaseUntil: null }, daily, NOW), 'due')
  })

  it('is not due inside the interval and due at its edge', () => {
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(30), leaseUntil: null }, oneMinute, NOW), 'not-due')
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(60), leaseUntil: null }, oneMinute, NOW), 'due')
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(86_000), leaseUntil: null }, daily, NOW), 'not-due')
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(86_400), leaseUntil: null }, daily, NOW), 'due')
  })

  it('allows a tick up to 10 seconds early', () => {
    assert.equal(DUE_GRACE_SECONDS, 10)
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(50), leaseUntil: null }, oneMinute, NOW), 'due')
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(49), leaseUntil: null }, oneMinute, NOW), 'not-due')
    // A one-minute job on a tick 55 seconds after the last is due again.
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(55), leaseUntil: null }, oneMinute, NOW), 'due')
    // A daily job is not.
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(55), leaseUntil: null }, daily, NOW), 'not-due')
  })

  it('is leased while a claim holds it, and due once the lease has passed', () => {
    const lease = new Date(NOW.getTime() + 60_000)
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(3600), leaseUntil: lease }, oneMinute, NOW), 'leased')
    assert.equal(jobDueState({ lastStartedAt: secondsBefore(3600), leaseUntil: secondsBefore(1) }, oneMinute, NOW), 'due')
  })
})

describe('parseDisabledJobs', () => {
  it('reads a comma-separated list and ignores blanks', () => {
    assert.deepEqual([...parseDisabledJobs(' mail.drain, ,mail.scan-defects ')], ['mail.drain', 'mail.scan-defects'])
    assert.equal(parseDisabledJobs(undefined).size, 0)
    assert.equal(parseDisabledJobs('').size, 0)
  })
})

describe('parseUtcDateTime', () => {
  it('reads a zone-less DATETIME string as UTC, whatever the local zone', () => {
    assert.equal(parseUtcDateTime('2026-10-08 18:18:08')?.toISOString(), '2026-10-08T18:18:08.000Z')
    assert.equal(parseUtcDateTime('2026-10-08T18:18:08.000Z')?.toISOString(), '2026-10-08T18:18:08.000Z')
    assert.equal(parseUtcDateTime(new Date('2026-10-08T18:18:08Z'))?.toISOString(), '2026-10-08T18:18:08.000Z')
    assert.equal(parseUtcDateTime(null), null)
  })
})

describe('serialiseJobResult', () => {
  it('keeps small results and truncates past 4 KB', () => {
    assert.deepEqual(serialiseJobResult({ sent: 3 }), { sent: 3 })
    assert.equal(serialiseJobResult(undefined), null)
    assert.deepEqual(serialiseJobResult({ big: 'x'.repeat(5000) }), { truncated: true })
  })
})

describe('registry', () => {
  it('has the nine jobs with unique keys and no recycle-bin purge', () => {
    const keys = SCHEDULER_JOBS.map((job) => job.key)
    assert.equal(new Set(keys).size, keys.length)
    for (const key of [
      'bulk-jobs.drain',
      'mail.drain',
      'mail.scan-defects',
      'mail.scan-replies',
      'mail.scan-bounces',
      'mail.password-expiry',
      'import-reports.cleanup',
      'scheduled-runs.fire',
      'automation.retention',
    ]) {
      assert.ok(keys.includes(key), key)
    }
    assert.ok(!keys.some((key) => key.includes('purge')))
  })
})

describe('runClaimedJob', () => {
  it('records a throwing job as error and still runs the next job', async () => {
    const ran: string[] = []
    const jobs: SchedulerJobDefinition[] = [
      {
        key: 'throws',
        everyMinutes: 1,
        leaseMinutes: 1,
        run: async () => {
          ran.push('throws')
          throw new Error('boom')
        },
      },
      {
        key: 'works',
        everyMinutes: 1,
        leaseMinutes: 1,
        run: async () => {
          ran.push('works')
          return { status: 'ok', result: { sent: 2 } }
        },
      },
      {
        key: 'skips',
        everyMinutes: 1,
        leaseMinutes: 1,
        run: async () => ({ status: 'skipped' }),
      },
    ]
    const finishes = new Map<string, JobFinish>()
    const recordFinish = async (key: string, finish: JobFinish) => {
      finishes.set(key, finish)
    }

    for (const job of jobs) {
      await runClaimedJob(job.key, { jobs, recordFinish })
    }

    assert.deepEqual(ran, ['throws', 'works'])
    assert.deepEqual(finishes.get('throws'), { status: 'error', error: 'boom', result: null })
    assert.deepEqual(finishes.get('works'), { status: 'ok', error: null, result: { sent: 2 } })
    assert.deepEqual(finishes.get('skips'), { status: 'skipped', error: null, result: null })
  })

  it('never throws when recording the finish fails', async () => {
    const jobs: SchedulerJobDefinition[] = [
      { key: 'a', everyMinutes: 1, leaseMinutes: 1, run: async () => ({ status: 'ok' }) },
    ]
    await runClaimedJob('a', {
      jobs,
      recordFinish: async () => {
        throw new Error('db down')
      },
    })
  })
})
