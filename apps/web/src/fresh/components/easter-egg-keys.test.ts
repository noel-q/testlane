import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isTestRunsPath } from './easter-egg-keys'

describe('isTestRunsPath (N-BUG-77)', () => {
  it('matches the Test Runs list and every page below it', () => {
    assert.equal(isTestRunsPath('/DP/testruns'), true)
    assert.equal(isTestRunsPath('/DP/testruns/'), true)
    assert.equal(isTestRunsPath('/DP/testruns/tr/TR-1'), true)
    assert.equal(isTestRunsPath('/DP/testruns/tr/TR-1/tc/TC-2'), true)
  })

  it('does not match other pages', () => {
    assert.equal(isTestRunsPath('/DP/testcases'), false)
    assert.equal(isTestRunsPath('/DP/plans'), false)
    assert.equal(isTestRunsPath('/DP/testrunsx'), false)
    assert.equal(isTestRunsPath('/testruns'), false)
    assert.equal(isTestRunsPath('/admin/users'), false)
    assert.equal(isTestRunsPath(''), false)
    assert.equal(isTestRunsPath(null), false)
  })
})
