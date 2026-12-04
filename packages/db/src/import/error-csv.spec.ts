/**
 * Import error CSV unit tests (WI-53, formula cells).
 * Run from packages/db:
 *   node --import tsx --test src/import/error-csv.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildImportErrorCsv, groupImportErrorsByRow, isImportWarningMessage } from './error-csv'

function titleCell(title: string): string {
  const line = buildImportErrorCsv([{ row: 2, message: 'x', title }]).split('\n')[1]
  return line.slice('2,'.length, line.indexOf(',,'))
}

describe('buildImportErrorCsv header (N-BUG-55)', () => {
  it('starts Row,Title,Folder,External ID,Message', () => {
    assert.equal(buildImportErrorCsv([{ row: 2, message: 'x' }]).split('\n')[0], 'Row,Title,Folder,External ID,Message')
  })
})

describe('buildImportErrorCsv guards formula cells', () => {
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
    it(`prefixes a cell starting with ${JSON.stringify(lead)} with a single quote`, () => {
      assert.equal(titleCell(`${lead}1+1`), `"'${lead}1+1"`)
    })
  }

  it('guards and still doubles embedded quotes', () => {
    assert.equal(titleCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
  })

  it('leaves a plain cell unchanged', () => {
    assert.equal(titleCell('Login'), '"Login"')
  })
})

describe('isImportWarningMessage (BUG-349)', () => {
  it('reads a Testiny warning as a warning and anything else as an error', () => {
    assert.equal(isImportWarningMessage("Warning: Images aren't imported yet; each shows as [image: file name]."), true)
    assert.equal(isImportWarningMessage('RECYCLED: The case is in the Recycle Bin.'), false)
    assert.equal(isImportWarningMessage('Steps: [1] appears twice'), false)
  })
  it('a row with an error and a warning needs attention; a row of warnings only does not', () => {
    const rows = groupImportErrorsByRow([
      { row: 4, message: 'Warning: It had 130 steps' },
      { row: 4, message: 'ERROR: Not written.' },
      { row: 9, message: 'Warning: Its owner was not found' },
      { row: 9, message: 'Warning: It had 130 steps' },
    ])
    const needAttention = rows.filter((row) => row.messages.some((m) => !isImportWarningMessage(m))).map((row) => row.row)
    assert.deepEqual(needAttention, [4])
  })
})
