/** WI-56: a destructive or remote seed must name its exact server and database in SEED_TARGET. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertSeedTargetConfirmed } from './seed-target'

const LOCAL = 'mysql://testlane:testlane@127.0.0.1:3306/testlane_lane5'
const REMOTE = 'mysql://testlane:s3cret@db.example.com:3306/testlane'
const target = { serverHostname: 'a1b2c3d4e5f6', database: 'testlane_lane5' }

describe('assertSeedTargetConfirmed', () => {
  it('passes an empty local database with no SEED_TARGET', () => {
    assert.doesNotThrow(() => assertSeedTargetConfirmed({ url: LOCAL, ...target, projectCount: 0, caseCount: 0, seedTarget: '' }))
  })

  it('refuses a populated database without SEED_TARGET, and names the value to set', () => {
    assert.throws(
      () => assertSeedTargetConfirmed({ url: LOCAL, ...target, projectCount: 6, caseCount: 14, seedTarget: '' }),
      /SEED_TARGET=a1b2c3d4e5f6\/testlane_lane5/,
    )
  })

  it('refuses a populated database with a wrong SEED_TARGET', () => {
    assert.throws(
      () => assertSeedTargetConfirmed({ url: LOCAL, ...target, projectCount: 6, caseCount: 0, seedTarget: 'other-host/testlane_lane5' }),
      /doesn't match/,
    )
    assert.throws(() =>
      assertSeedTargetConfirmed({ url: LOCAL, ...target, projectCount: 0, caseCount: 3, seedTarget: 'a1b2c3d4e5f6/testlane' }),
    )
  })

  it('passes a populated database with the right SEED_TARGET', () => {
    assert.doesNotThrow(() =>
      assertSeedTargetConfirmed({ url: LOCAL, ...target, projectCount: 6, caseCount: 14, seedTarget: 'a1b2c3d4e5f6/testlane_lane5' }),
    )
  })

  it('refuses a remote URL without SEED_TARGET even when empty, never printing the password', () => {
    assert.throws(
      () => assertSeedTargetConfirmed({ url: REMOTE, serverHostname: 'dev-db', database: 'testlane', projectCount: 0, caseCount: 0, seedTarget: '' }),
      (err: Error) => /not local/.test(err.message) && /db\.example\.com:3306\/testlane/.test(err.message) && !err.message.includes('s3cret'),
    )
    assert.doesNotThrow(() =>
      assertSeedTargetConfirmed({ url: REMOTE, serverHostname: 'dev-db', database: 'testlane', projectCount: 0, caseCount: 0, seedTarget: 'dev-db/testlane' }),
    )
  })
})
