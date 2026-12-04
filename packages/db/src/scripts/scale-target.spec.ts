/** WI-84: the scale generator accepts only a local lane or scratch database. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkScaleTarget } from './scale-target'

describe('checkScaleTarget', () => {
  it('passes a local lane or scratch database', () => {
    assert.equal(checkScaleTarget('mysql://testlane:testlane@127.0.0.1:3306/testlane_lane2'), 'testlane_lane2')
    assert.equal(checkScaleTarget('mysql://testlane:testlane@127.0.0.1:3306/testlane_scratch'), 'testlane_scratch')
    assert.equal(checkScaleTarget('mysql://testlane:testlane@localhost:3306/testlane_lane5_scratch'), 'testlane_lane5_scratch')
  })

  it('refuses testlane, any other name, and every remote host', () => {
    for (const url of [
      'mysql://testlane:testlane@127.0.0.1:3306/testlane',
      'mysql://testlane:testlane@127.0.0.1:3306/testlane_dev',
      'mysql://testlane:testlane@127.0.0.1:3306/testlane_notalane',
      'mysql://testlane:testlane@db.example.com:3306/testlane_lane2',
      'mysql://testlane:testlane@db.example.com:3306/testlane_lane2?note=localhost',
      'mysql://testlane:testlane@127.0.0.1:3306/',
      '',
    ]) {
      assert.throws(() => checkScaleTarget(url), /Refusing/, url)
    }
  })

  it('never names the password', () => {
    assert.throws(
      () => checkScaleTarget('mysql://testlane:s3cret@db.example.com:3306/testlane'),
      (err: Error) => err.message.includes('db.example.com:3306/testlane') && !err.message.includes('s3cret'),
    )
  })
})
