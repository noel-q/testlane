/** N-WI-12: HelpService's pure helpers (no database). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pairVideos, searchTerms, snippetFor } from './HelpService'

const att = (id: number, name: string, extra: Partial<{ external: boolean }> = {}) => ({
  id,
  name,
  extension: name.split('.').pop()!.toLowerCase(),
  external: extra.external ?? false,
  updatedAt: new Date('2026-11-01T00:00:00Z'),
})

describe('pairVideos', () => {
  it('pairs each MP4 with the .vtt of the same base name, and skips links and other files', () => {
    const pairs = pairVideos([att(1, 'Run a test.mp4'), att(2, 'run a test.vtt'), att(3, 'Other.mp4'), att(4, 'notes.pdf'), att(5, 'Link.mp4', { external: true })])
    assert.deepEqual(
      pairs.map((p) => [p.video.id, p.captions?.id ?? null]),
      [
        [1, 2],
        [3, null],
      ],
    )
  })
})

describe('search helpers', () => {
  it('searchTerms keeps words of three or more characters', () => {
    assert.deepEqual(searchTerms('Run a test-run, QA!'), ['run', 'test'])
  })

  it('snippetFor cuts plain text around the first match', () => {
    const body = `## Intro\n${'word '.repeat(60)}then **press P** to pass ${'tail '.repeat(60)}`
    const snippet = snippetFor(body, ['press'], 20)
    assert.match(snippet, /^….*press P.*…$/)
    assert.doesNotMatch(snippet, /\*\*/)
  })
})
