/**
 * Send-on-queue kick (N-WI-1): one drain at a time, kicks during a drain
 * coalesce into exactly one more run, errors are swallowed, the switch stops it.
 * No database or SMTP: the drain is a fake.
 * Run from packages/db:
 *   node --import tsx --test src/mail/drain-kick.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createDrainKick } from './drain-kick'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('createDrainKick', () => {
  it('while one drain runs, three kicks cause exactly one more run', async () => {
    const gates = [deferred(), deferred(), deferred()]
    let runs = 0
    let concurrent = 0
    let maxConcurrent = 0
    const kick = createDrainKick({
      drain: async () => {
        const gate = gates[runs]!
        runs += 1
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        await gate.promise
        concurrent -= 1
      },
    })

    const first = kick()
    kick()
    kick()
    kick()
    assert.equal(runs, 1)
    gates[0]!.resolve()
    gates[1]!.resolve()
    await first
    assert.equal(runs, 2)
    assert.equal(maxConcurrent, 1)

    // Idle again: the next kick starts a fresh run.
    const again = kick()
    gates[2]!.resolve()
    await again
    assert.equal(runs, 3)
  })

  it('a kick that joins a running drain resolves at once, without waiting for the loop', async () => {
    const gate = deferred()
    let runs = 0
    const kick = createDrainKick({
      drain: async () => {
        runs += 1
        if (runs === 1) await gate.promise
      },
    })
    const first = kick()
    let joinedSettled = false
    void kick().then(() => {
      joinedSettled = true
    })
    await new Promise((r) => setImmediate(r))
    assert.equal(joinedSettled, true)
    gate.resolve()
    await first
    assert.equal(runs, 2)
  })

  it('logs and swallows a failed drain, then still runs again if kicked', async () => {
    const errors: unknown[] = []
    const gate = deferred()
    let runs = 0
    const kick = createDrainKick({
      drain: async () => {
        runs += 1
        if (runs === 1) {
          await gate.promise
          throw new Error('smtp down')
        }
      },
      onError: (err) => errors.push(err),
    })
    const first = kick()
    kick()
    gate.resolve()
    await assert.doesNotReject(first)
    assert.equal(runs, 2)
    assert.equal(errors.length, 1)
  })

  it('does nothing while the switch is on', async () => {
    let runs = 0
    let disabled = true
    const kick = createDrainKick({
      drain: async () => {
        runs += 1
      },
      isDisabled: () => disabled,
    })
    await kick()
    assert.equal(runs, 0)
    disabled = false
    await kick()
    assert.equal(runs, 1)
  })
})
