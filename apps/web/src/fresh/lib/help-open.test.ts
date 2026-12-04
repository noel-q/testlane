import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getModuleFromPathname } from './project-routes'
import { helpHrefFor, shouldOpenHelpFromKey } from './help-open'

const noDialog = { querySelector: () => null }
const dialog = { querySelector: () => ({}) as Element }
const key = (k: string, extra: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; target: unknown }> = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  target: null as EventTarget | null,
  ...extra,
}) as Parameters<typeof shouldOpenHelpFromKey>[0]

describe('helpHrefFor (N-WI-12)', () => {
  it('opens Help at the current screen', () => {
    assert.equal(helpHrefFor('/DP/testruns/tr/TR-3', 'X'), '/DP/help?from=testruns')
    assert.equal(helpHrefFor('/DP/testcases', 'X'), '/DP/help?from=cases')
    assert.equal(helpHrefFor('/dp/plans', 'X'), '/DP/help?from=plans')
  })
  it('on Help itself or off a project path, opens Help home', () => {
    assert.equal(helpHrefFor('/DP/help', 'X'), '/DP/help')
    assert.equal(helpHrefFor('/somewhere', 'KEY'), '/KEY/help')
  })
  it('old AI Studio paths are Help', () => {
    assert.equal(getModuleFromPathname('/DP/aistudio'), null)
    assert.equal(getModuleFromPathname('/aistudio'), 'help')
  })
})

describe('shouldOpenHelpFromKey', () => {
  it('opens on ? (with Shift, how it is typed)', () => {
    assert.equal(shouldOpenHelpFromKey(key('?'), noDialog), true)
  })
  it('not with Ctrl, Cmd or Alt, not for other keys, not over a dialog', () => {
    assert.equal(shouldOpenHelpFromKey(key('?', { ctrlKey: true }), noDialog), false)
    assert.equal(shouldOpenHelpFromKey(key('?', { metaKey: true }), noDialog), false)
    assert.equal(shouldOpenHelpFromKey(key('?', { altKey: true }), noDialog), false)
    assert.equal(shouldOpenHelpFromKey(key('/'), noDialog), false)
    assert.equal(shouldOpenHelpFromKey(key('?'), dialog), false)
  })
  it('not while typing in a field or contenteditable', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      assert.equal(shouldOpenHelpFromKey(key('?', { target: { tagName } }), noDialog), false, tagName)
    }
    assert.equal(shouldOpenHelpFromKey(key('?', { target: { tagName: 'DIV', isContentEditable: true } }), noDialog), false)
    assert.equal(shouldOpenHelpFromKey(key('?', { target: { tagName: 'SPAN', closest: () => ({}) } }), noDialog), false)
    assert.equal(shouldOpenHelpFromKey(key('?', { target: { tagName: 'BUTTON', closest: () => null } }), noDialog), true)
  })
})
