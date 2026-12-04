/**
 * WI-219: the PDF export row limit's read side and bounds. Pure, no database.
 * Run from packages/db: pnpm test:pdf-row-cap
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AUDIT_EXPORT_MAX_ROWS } from '../../services/AuditService'
import {
  isValidPdfRowCap,
  PDF_ROW_CAP_DEFAULT,
  PDF_ROW_CAP_MAX,
  PDF_ROW_CAP_MIN,
  PDF_ROW_CAP_SETTING,
  readOrgPdfRowCap,
} from './pdf-row-cap'

describe('readOrgPdfRowCap', () => {
  it('reads the default with no settings or no key', () => {
    assert.equal(readOrgPdfRowCap(null), PDF_ROW_CAP_DEFAULT)
    assert.equal(readOrgPdfRowCap(undefined), PDF_ROW_CAP_DEFAULT)
    assert.equal(readOrgPdfRowCap({}), PDF_ROW_CAP_DEFAULT)
    assert.equal(readOrgPdfRowCap({ allowReopeningTestRuns: 'admins' }), PDF_ROW_CAP_DEFAULT)
  })

  it('reads a stored whole number inside the bounds', () => {
    assert.equal(readOrgPdfRowCap({ [PDF_ROW_CAP_SETTING]: '3000' }), 3000)
    assert.equal(readOrgPdfRowCap({ [PDF_ROW_CAP_SETTING]: String(PDF_ROW_CAP_MIN) }), PDF_ROW_CAP_MIN)
    assert.equal(readOrgPdfRowCap({ [PDF_ROW_CAP_SETTING]: String(PDF_ROW_CAP_MAX) }), PDF_ROW_CAP_MAX)
  })

  it('reads the default for unparseable, fractional, negative or out-of-bounds values', () => {
    for (const raw of ['', 'abc', '2.5', '-500', '99', '10001', '1e4', '3,000', '0x400']) {
      assert.equal(readOrgPdfRowCap({ [PDF_ROW_CAP_SETTING]: raw }), PDF_ROW_CAP_DEFAULT, raw)
    }
    assert.equal(readOrgPdfRowCap({ [PDF_ROW_CAP_SETTING]: 3000 as unknown as string }), PDF_ROW_CAP_DEFAULT)
  })
})

describe('PDF row limit bounds', () => {
  it('never lets a PDF hold more than the audit CSV', () => {
    assert.ok(PDF_ROW_CAP_MAX <= AUDIT_EXPORT_MAX_ROWS)
  })

  it('keeps the default inside the bounds', () => {
    assert.ok(isValidPdfRowCap(PDF_ROW_CAP_DEFAULT))
  })

  it('accepts whole numbers from 100 to 10,000 only', () => {
    assert.equal(isValidPdfRowCap(100), true)
    assert.equal(isValidPdfRowCap(10_000), true)
    assert.equal(isValidPdfRowCap(99), false)
    assert.equal(isValidPdfRowCap(10_001), false)
    assert.equal(isValidPdfRowCap(2.5), false)
    assert.equal(isValidPdfRowCap('3000'), false)
    assert.equal(isValidPdfRowCap(Number.NaN), false)
  })
})
