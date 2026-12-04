/** BUG-329: a restore or a manual backup must name its exact server and database, through a tool that reaches it. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertRestoreTargetConfirmed, assertToolReachesSameServer } from './backup-target'

const URL_ = 'mysql://testlane:s3cret-pw@127.0.0.1:3306/testlane_lane4'
const target = { serverHostname: 'a1b2c3d4e5f6', database: 'testlane_lane4' }
const counts = { projectCount: 6, caseCount: 14 }

function refusal(fn: () => void): string {
  try {
    fn()
  } catch (err) {
    return (err as Error).message
  }
  assert.fail('expected a refusal')
}

describe('assertRestoreTargetConfirmed', () => {
  it('passes a matching RESTORE_TARGET', () => {
    assert.doesNotThrow(() => assertRestoreTargetConfirmed({ url: URL_, ...target, ...counts, restoreTarget: 'a1b2c3d4e5f6/testlane_lane4' }))
  })

  for (const [label, restoreTarget] of [
    ['missing', undefined],
    ['empty', ''],
    ['wrong hostname', 'testlane-b/testlane_lane4'],
    ['wrong database', 'a1b2c3d4e5f6/testlane'],
  ] as const) {
    it(`refuses a ${label} RESTORE_TARGET and names the value to set`, () => {
      const saved = process.env.RESTORE_TARGET
      delete process.env.RESTORE_TARGET
      try {
        const message = refusal(() => assertRestoreTargetConfirmed({ url: URL_, ...target, ...counts, restoreTarget }))
        assert.match(message, /RESTORE_TARGET=a1b2c3d4e5f6\/testlane_lane4/)
        assert.match(message, /6 project\(s\) and 14 test case\(s\)/)
        assert.match(message, /127\.0\.0\.1:3306\/testlane_lane4/)
        if (restoreTarget) assert.match(message, /doesn't match/)
        assert.doesNotMatch(message, /s3cret-pw|testlane:/)
      } finally {
        if (saved !== undefined) process.env.RESTORE_TARGET = saved
      }
    })
  }

  it('reads RESTORE_TARGET from the environment by default', () => {
    const saved = process.env.RESTORE_TARGET
    process.env.RESTORE_TARGET = 'a1b2c3d4e5f6/testlane_lane4'
    try {
      assert.doesNotThrow(() => assertRestoreTargetConfirmed({ url: URL_, ...target, ...counts }))
    } finally {
      if (saved === undefined) delete process.env.RESTORE_TARGET
      else process.env.RESTORE_TARGET = saved
    }
  })

  it('says backup for a manual backup', () => {
    assert.match(refusal(() => assertRestoreTargetConfirmed({ url: URL_, ...target, ...counts, restoreTarget: '', action: 'backup' })), /Refusing to back up/)
  })
})

describe('assertToolReachesSameServer', () => {
  it('passes when the tool reaches the same server and database', () => {
    assert.doesNotThrow(() => assertToolReachesSameServer({ app: target, tool: { ...target }, url: URL_ }))
  })

  it('refuses a different server and names both readings, never the credentials', () => {
    const message = refusal(() =>
      assertToolReachesSameServer({ app: { serverHostname: 'testlane-b', database: 'testlane_lane4' }, tool: target, url: URL_ }),
    )
    assert.match(message, /tool reaches "a1b2c3d4e5f6\/testlane_lane4"/)
    assert.match(message, /reaches "testlane-b\/testlane_lane4"/)
    assert.doesNotMatch(message, /s3cret-pw|testlane:/)
  })

  it('refuses a different database on the same server', () => {
    assert.match(
      refusal(() => assertToolReachesSameServer({ app: target, tool: { ...target, database: 'testlane' }, url: URL_ })),
      /tool reaches "a1b2c3d4e5f6\/testlane"/,
    )
  })
})
