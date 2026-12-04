/**
 * Content-Disposition tests (WI-92, R3).
 * Run from packages/db: pnpm test:storage
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { contentDisposition } from './content-disposition'

describe('contentDisposition', () => {
  it('downloads by default with an ASCII name and the RFC 5987 form', () => {
    assert.equal(contentDisposition('report.pdf'), `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`)
  })

  it('keeps non-ASCII names in filename* and replaces them in the fallback', () => {
    assert.equal(
      contentDisposition('résumé ✓.png', true),
      `inline; filename="r_sum_ _.png"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%9C%93.png`,
    )
  })

  it('never lets a quote or backslash break out of the quoted fallback', () => {
    const value = contentDisposition('a"b\\c\'(1).txt')
    assert.ok(value.startsWith(`attachment; filename="a_b_c'(1).txt"`))
    assert.ok(value.endsWith(`filename*=UTF-8''a%22b%5Cc%27%281%29.txt`))
  })

  it('names an empty filename "download"', () => {
    assert.equal(contentDisposition('  '), `attachment; filename="download"; filename*=UTF-8''download`)
  })
})
