/** N-WI-12: which BookStack pages become Help (the `testlane-help` tag) and what a sync does with them. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { planHelpSync, readHelpTags } from './tags'

const t = (name: string, value: string) => ({ name, value })
const at = (s: string) => new Date(s)

describe('readHelpTags', () => {
  it('skips an untagged page', () => {
    assert.equal(readHelpTags('p', [t('topic', 'runs')]), null)
  })

  it('reads the kind and screens, case-insensitively', () => {
    assert.deepEqual(readHelpTags('p', [t('Testlane-Help', 'Guide'), t('testlane-screen', 'TestRuns'), t('testlane-screen', 'cases')]), {
      kind: 'guide',
      screens: ['testruns', 'cases'],
      warnings: [],
    })
  })

  it('skips a page whose testlane-help value is not guide, steps or video, with a warning', () => {
    const warnings: string[] = []
    assert.equal(readHelpTags('p', [t('testlane-help', 'draft')], warnings), null)
    assert.equal(warnings.length, 1)
  })

  it('keeps an unknown testlane-screen value, with a warning', () => {
    const warnings: string[] = []
    const result = readHelpTags('p', [t('testlane-help', 'steps'), t('testlane-screen', 'aistudio')], warnings)
    assert.deepEqual(result?.screens, ['aistudio'])
    assert.match(warnings[0], /aistudio/)
  })
})

describe('planHelpSync', () => {
  const tagged = [t('testlane-help', 'guide')]

  it('fetches new and changed tagged pages, leaves unchanged ones, skips untagged ones', () => {
    const plan = planHelpSync(
      [
        { id: 1, updatedAt: at('2026-11-01T10:00:00Z'), tags: tagged },
        { id: 2, updatedAt: at('2026-11-02T10:00:00Z'), tags: tagged },
        { id: 3, updatedAt: at('2026-11-03T10:00:00Z'), tags: tagged },
        { id: 4, updatedAt: at('2026-11-04T10:00:00Z'), tags: [] },
      ],
      [
        { bookstackPageId: 2, bookstackUpdatedAt: at('2026-11-02T10:00:00Z') },
        { bookstackPageId: 3, bookstackUpdatedAt: at('2026-10-01T10:00:00Z') },
      ],
    )
    assert.deepEqual(plan.fetch.map((p) => [p.id, p.isNew]), [[1, true], [3, false]])
    assert.deepEqual(plan.unchanged.map((p) => p.id), [2])
    assert.deepEqual(plan.remove, [])
  })

  it('removes a stored page that lost its tag or left the book', () => {
    const plan = planHelpSync(
      [{ id: 5, updatedAt: at('2026-11-05T10:00:00Z'), tags: [t('testlane-screen', 'cases')] }],
      [
        { bookstackPageId: 5, bookstackUpdatedAt: at('2026-11-05T10:00:00Z') },
        { bookstackPageId: 6, bookstackUpdatedAt: at('2026-11-05T10:00:00Z') },
      ],
    )
    assert.deepEqual(plan.remove, [5, 6])
  })

  it('keeps a stored page whose tags could not be read', () => {
    const plan = planHelpSync(
      [{ id: 7, updatedAt: at('2026-11-07T10:00:00Z'), tags: null }],
      [{ bookstackPageId: 7, bookstackUpdatedAt: at('2026-11-01T10:00:00Z') }],
    )
    assert.deepEqual(plan, { fetch: [], unchanged: [], remove: [] })
  })
})
