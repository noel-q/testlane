/**
 * The shared CSV cell writer (BUG-221, WI-53 formula cells).
 * Run from packages/db:
 *   node --import tsx --test src/utils/csv.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { csvCell, unguardCsvCell } from './csv'

describe('csvCell', () => {
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
    it(`prefixes text starting with ${JSON.stringify(lead)} with a single quote`, () => {
      assert.equal(csvCell(`${lead}1+1`), `"'${lead}1+1"`)
    })
  }

  it('doubles embedded quotes', () => {
    assert.equal(csvCell('say "hi"'), '"say ""hi"""')
    assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
  })

  it('quotes plain text, commas and line breaks', () => {
    assert.equal(csvCell('plain'), '"plain"')
    assert.equal(csvCell('a,b'), '"a,b"')
    assert.equal(csvCell('line\nbreak'), '"line\nbreak"')
  })

  it('writes null, undefined and the empty string as an empty cell', () => {
    assert.equal(csvCell(null), '')
    assert.equal(csvCell(undefined), '')
    assert.equal(csvCell(''), '')
  })

  it('writes numbers and booleans unquoted and unguarded', () => {
    assert.equal(csvCell(-5), '-5')
    assert.equal(csvCell(0), '0')
    assert.equal(csvCell(12.5), '12.5')
    assert.equal(csvCell(BigInt(7)), '7')
    assert.equal(csvCell(true), 'true')
    assert.equal(csvCell(false), 'false')
  })

  it('guards text that only looks like a number', () => {
    assert.equal(csvCell('-5'), `"'-5"`)
    assert.equal(csvCell('5'), '"5"')
  })
})

describe('unguardCsvCell (WI-146)', () => {
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
    it(`removes the guard before ${JSON.stringify(lead)}`, () => {
      assert.equal(unguardCsvCell(`'${lead}1+1`), `${lead}1+1`)
    })
  }

  it('undoes csvCell for every guarded value', () => {
    for (const text of ['- a', '=1+1', '+44 20', '@home', '-5']) {
      const written = csvCell(text)
      const unquoted = written.slice(1, -1).replace(/""/g, '"')
      assert.equal(unguardCsvCell(unquoted), text)
    }
  })

  it('keeps an apostrophe that is not a guard', () => {
    assert.equal(unguardCsvCell(`'plain`), `'plain`)
    assert.equal(unguardCsvCell(`'`), `'`)
    assert.equal(unguardCsvCell(`it's - fine`), `it's - fine`)
    assert.equal(unguardCsvCell(''), '')
  })

  it('removes only one apostrophe, and only a guard', () => {
    assert.equal(unguardCsvCell(`''=1`), `''=1`)
    assert.equal(unguardCsvCell(`'=`), `=`)
  })
})
