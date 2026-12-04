import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isSamePath, shouldOpenSearch } from './search-open'

const docWith = (modal: boolean) => ({
  querySelector: (selector: string) => (modal && selector === '[aria-modal="true"]' ? ({} as Element) : null),
})

describe('Cmd+K stays out of open dialogs (BUG-421)', () => {
  it('opens the search when no modal dialog is open', () => {
    assert.equal(shouldOpenSearch(docWith(false)), true)
  })
  it('does nothing while a modal dialog (a popup, the unsaved prompt, the search itself) is open', () => {
    assert.equal(shouldOpenSearch(docWith(true)), false)
  })
})

describe('choosing the page already open (BUG-421)', () => {
  it('matches the same path', () => {
    assert.equal(isSamePath('/DP/testcases/tc/TC-1001', '/DP/testcases/tc/TC-1001'), true)
  })
  it('ignores a trailing slash and letter case', () => {
    assert.equal(isSamePath('/DP/testcases/tc/TC-1001/', '/dp/testcases/tc/tc-1001'), true)
  })
  it('ignores the query and hash', () => {
    assert.equal(isSamePath('/DP/testcases/tc/TC-1001?org=x#y', '/DP/testcases/tc/TC-1001'), true)
  })
  it('tells another case apart', () => {
    assert.equal(isSamePath('/DP/testcases/tc/TC-1002', '/DP/testcases/tc/TC-1001'), false)
  })
  it('tells another page apart', () => {
    assert.equal(isSamePath('/DP/testruns', '/DP/testcases'), false)
  })
})
