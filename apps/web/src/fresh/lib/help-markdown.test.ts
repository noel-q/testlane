import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HELP_SCREEN_SLUGS } from '@testlane/db/help/tags'
import { helpInline, helpLinkTarget } from './help-markdown'
import { MODULE_SLUGS } from './project-routes'

const ID = '01JC00000000000000000000AB'

describe('helpInline (N-WI-12)', () => {
  it('turns a Help image into the asset route', () => {
    assert.deepEqual(helpInline(`![Shot](help-asset:${ID})`), [{ type: 'image', alt: 'Shot', src: `/api/help/assets/${ID}` }])
  })

  it('reads help-page and help-asset links, and keeps external ones', () => {
    const [page] = helpInline('[Runs](help-page:test-runs)')
    assert.deepEqual(page, { type: 'link', target: { kind: 'page', slug: 'test-runs' }, children: [{ type: 'text', value: 'Runs' }] })
    const [asset] = helpInline(`[Watch](help-asset:${ID})`)
    assert.deepEqual(asset.type === 'link' && asset.target, { kind: 'asset', src: `/api/help/assets/${ID}` })
    const [ext] = helpInline('[Docs](https://docs.example.org/a)')
    assert.deepEqual(ext.type === 'link' && ext.target, { kind: 'external', href: 'https://docs.example.org/a' })
  })

  it('never yields a script link', () => {
    assert.equal(helpLinkTarget('https://javascript:alert(1)'), null)
    assert.equal(helpLinkTarget('javascript:alert(1)'), null)
    const [node] = helpInline('[x](javascript:alert)')
    assert.ok(node.type !== 'link' || node.target === null || node.target.kind !== 'external' || !/javascript/i.test(node.target.href.split('//')[1]?.split(/[/.]/)[0] ?? ''))
  })

  it('an image id that is not a ULID never reaches src', () => {
    assert.deepEqual(helpInline('![x](help-asset:../../evil)')[0], { type: 'text', value: '!' })
  })
})

describe('testlane-screen values', () => {
  it('the sync knows exactly the module slugs', () => {
    assert.deepEqual([...HELP_SCREEN_SLUGS].sort(), Object.keys(MODULE_SLUGS).sort())
  })
})
