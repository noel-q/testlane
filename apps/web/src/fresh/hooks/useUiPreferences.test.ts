import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { readPrefs, writePrefs } from './useUiPreferences'

const STORAGE_KEY = 'testlane-ui-prefs-v1'

/** A browser-like `window.localStorage` backed by a Map. */
function installStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  const g = globalThis as Record<string, unknown>
  g.window = {
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  }
  return store
}

describe('UI preferences are kept per user (BUG-330)', () => {
  let store: Map<string, string>
  beforeEach(() => {
    store = installStorage()
  })
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).window
  })

  it('reads the defaults for an id with no slice', () => {
    const prefs = readPrefs('user-a')
    assert.equal(prefs.tableRowDensity, 'regular')
    assert.equal(prefs.openPanelAfterCreate, true)
  })

  it("keeps two ids apart: one person's write is not the other's", () => {
    writePrefs('user-a', { ...readPrefs('user-a'), tableRowDensity: 'compact', openPanelAfterCreate: false })
    assert.equal(readPrefs('user-a').tableRowDensity, 'compact')
    assert.equal(readPrefs('user-a').openPanelAfterCreate, false)
    assert.equal(readPrefs('user-b').tableRowDensity, 'regular')
    assert.equal(readPrefs('user-b').openPanelAfterCreate, true)
  })

  it("leaves the other id's slice untouched on a write", () => {
    writePrefs('user-a', { ...readPrefs('user-a'), tableRowDensity: 'compact' })
    const before = JSON.parse(store.get(STORAGE_KEY)!)['user-a']
    writePrefs('user-b', { ...readPrefs('user-b'), tableRowDensity: 'tall' })
    const after = JSON.parse(store.get(STORAGE_KEY)!)
    assert.deepEqual(after['user-a'], before)
    assert.equal(after['user-b'].tableRowDensity, 'tall')
  })

  it('leaves an old shared slice (the demo actor) in storage, unread for a real user', () => {
    store = installStorage({ [STORAGE_KEY]: JSON.stringify({ 'admin-user-demo': { tableRowDensity: 'tall' } }) })
    assert.equal(readPrefs('user-a').tableRowDensity, 'regular')
    writePrefs('user-a', { ...readPrefs('user-a'), tableRowDensity: 'compact' })
    const after = JSON.parse(store.get(STORAGE_KEY)!)
    assert.deepEqual(Object.keys(after).sort(), ['admin-user-demo', 'user-a'])
    assert.equal(after['admin-user-demo'].tableRowDensity, 'tall')
  })
})
