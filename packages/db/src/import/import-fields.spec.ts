/**
 * Unit tests for the pure import-field helpers (WI-90). The database gates (`assertImportWrite`,
 * `assertUsersInOrg`) are not called here: `db` is a lazy proxy, so importing the module is safe.
 * Run: node --import tsx --test src/import/import-fields.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ImportFieldError,
  importAuditMetadata,
  isDuplicateKeyOn,
  parseImportDate,
  readExternalRef,
  readImportDates,
  suppliedImportFields,
} from './import-fields'

const MINUTE = 60 * 1000

describe('parseImportDate', () => {
  it('accepts Z and an explicit offset', () => {
    assert.equal(parseImportDate('2024-03-01T10:00:00Z', 'createdAt').toISOString(), '2024-03-01T10:00:00.000Z')
    assert.equal(parseImportDate('2024-03-01T12:00:00+02:00', 'createdAt').toISOString(), '2024-03-01T10:00:00.000Z')
    assert.equal(parseImportDate('2024-03-01T12:00:00+0200', 'createdAt').toISOString(), '2024-03-01T10:00:00.000Z')
  })

  it('refuses a date without an offset', () => {
    assert.throws(
      () => parseImportDate('2024-03-01T10:00:00', 'createdAt'),
      (err: unknown) =>
        err instanceof ImportFieldError &&
        err.code === 'INVALID_IMPORT_DATE' &&
        err.message === 'createdAt must be an ISO 8601 date-time with offset, not in the future.',
    )
  })

  it('accepts 29 February in a leap year and the last second of a day', () => {
    assert.equal(parseImportDate('2024-02-29T12:00:00Z', 'createdAt').toISOString(), '2024-02-29T12:00:00.000Z')
    assert.equal(parseImportDate('2023-12-31T23:59:59+01:00', 'createdAt').toISOString(), '2023-12-31T22:59:59.000Z')
  })

  it('accepts fractional seconds and a time without seconds', () => {
    assert.equal(parseImportDate('2024-03-01T10:00:00.250Z', 'createdAt').toISOString(), '2024-03-01T10:00:00.250Z')
    assert.equal(parseImportDate('2024-03-01T12:00:00.5+02:00', 'createdAt').toISOString(), '2024-03-01T10:00:00.500Z')
    assert.equal(parseImportDate('2024-03-01T10:00Z', 'createdAt').toISOString(), '2024-03-01T10:00:00.000Z')
  })

  it('refuses something that is not a date', () => {
    assert.throws(() => parseImportDate('yesterdayZ', 'updatedAt'), ImportFieldError)
  })

  const refusedFormats: Array<[string, string]> = [
    ['RFC 2822', 'Mon, 01 Mar 2024 10:00:00 +0200'],
    ['RFC 2822 in GMT', 'Fri, 01 Mar 2024 10:00:00 GMT'],
    ['date only', '2024-03-01'],
    ['date only with Z', '2024-03-01Z'],
    ['no offset', '2024-03-01T10:00:00.000'],
    ['space instead of T', '2024-03-01 10:00:00Z'],
    ['trailing text', '2024-03-01T10:00:00Z junk'],
    ['leading text', 'x2024-03-01T10:00:00Z'],
    ['garbage', 'not a date at all'],
    ['empty string', ''],
    ['30 February', '2024-02-30T10:00:00Z'],
    ['29 February in a common year', '2023-02-29T10:00:00Z'],
    ['month 13', '2024-13-01T10:00:00Z'],
    ['day 0', '2024-03-00T10:00:00Z'],
    ['hour 24', '2024-03-01T24:00:00Z'],
    ['minute 60', '2024-03-01T10:60:00Z'],
    ['second 60', '2024-03-01T10:00:60Z'],
    ['4 fractional digits', '2024-03-01T10:00:00.1234Z'],
    ['9 fractional digits', '2024-03-01T10:00:00.123456789Z'],
    ['offset +24:00', '2024-03-01T10:00:00+24:00'],
  ]
  for (const [name, value] of refusedFormats) {
    it(`refuses ${name} (${JSON.stringify(value)})`, () => {
      assert.throws(
        () => parseImportDate(value, 'createdAt'),
        (err: unknown) => err instanceof ImportFieldError && err.code === 'INVALID_IMPORT_DATE',
      )
    })
  }

  it('accepts 4 minutes ahead and refuses 6 and 10 minutes ahead', () => {
    const in4 = new Date(Date.now() + 4 * MINUTE).toISOString()
    const in6 = new Date(Date.now() + 6 * MINUTE).toISOString()
    const in10 = new Date(Date.now() + 10 * MINUTE).toISOString()
    assert.equal(parseImportDate(in4, 'createdAt').toISOString(), in4)
    assert.throws(() => parseImportDate(in6, 'createdAt'), ImportFieldError)
    assert.throws(() => parseImportDate(in10, 'createdAt'), ImportFieldError)
  })
})

describe('isDuplicateKeyOn', () => {
  const dup = (key: string) => ({
    errno: 1062,
    sqlMessage: `Duplicate entry 'testiny-42' for key '${key}'`,
  })

  it('matches the index name, with or without the table prefix', () => {
    assert.equal(isDuplicateKeyOn(dup('test_cases.test_cases_external_uq'), 'test_cases_external_uq'), true)
    assert.equal(isDuplicateKeyOn(dup('test_cases_external_uq'), 'test_cases_external_uq'), true)
  })

  it('reads message when sqlMessage is absent', () => {
    assert.equal(
      isDuplicateKeyOn({ errno: 1062, message: "Duplicate entry 'x' for key 'projects.projects_external_uq'" }, 'projects_external_uq'),
      true,
    )
  })

  it('does not match another index', () => {
    assert.equal(isDuplicateKeyOn(dup('test_cases.test_cases_project_ref_uq'), 'test_cases_external_uq'), false)
    assert.equal(isDuplicateKeyOn(dup('test_cases.x_test_cases_external_uq'), 'test_cases_external_uq'), false)
  })

  it('does not match a non-1062 error or a non-object', () => {
    assert.equal(isDuplicateKeyOn({ errno: 1452, sqlMessage: "for key 'test_cases_external_uq'" }, 'test_cases_external_uq'), false)
    assert.equal(isDuplicateKeyOn(new Error('boom'), 'test_cases_external_uq'), false)
    assert.equal(isDuplicateKeyOn(null, 'test_cases_external_uq'), false)
  })
})

describe('importAuditMetadata', () => {
  it('merges the marker into existing metadata and keeps existing keys', () => {
    assert.deepEqual(
      importAuditMetadata({ caseKey: 'DP-1', fromVersion: 2 }, {
        importSupplied: ['createdAt', 'createdBy'],
        externalSource: 'testiny',
        externalId: '42',
      }),
      {
        caseKey: 'DP-1',
        fromVersion: 2,
        source: 'import',
        importSupplied: ['createdAt', 'createdBy'],
        externalSource: 'testiny',
        externalId: '42',
      },
    )
  })

  it('does not write undefined fields as keys', () => {
    const meta = importAuditMetadata(undefined, { importSupplied: ['createdAt'], externalSource: undefined })
    assert.deepEqual(meta, { source: 'import', importSupplied: ['createdAt'] })
    assert.equal(Object.hasOwn(meta, 'externalSource'), false)
    assert.equal(Object.hasOwn(meta, 'externalId'), false)
  })
})

describe('readExternalRef', () => {
  it('returns the pair when both are sent, null when neither is', () => {
    assert.deepEqual(readExternalRef({ externalSource: 'testiny', externalId: '42' }), { externalSource: 'testiny', externalId: '42' })
    assert.equal(readExternalRef({}), null)
    assert.equal(readExternalRef({ externalSource: null, externalId: null }), null)
  })

  it('refuses one without the other (the job path, where zod does not run)', () => {
    for (const input of [{ externalSource: 'testiny' }, { externalId: '42' }]) {
      assert.throws(
        () => readExternalRef(input),
        (err: unknown) => err instanceof ImportFieldError && err.code === 'INVALID_EXTERNAL_REF',
      )
    }
  })
})

describe('suppliedImportFields', () => {
  it('lists the fields present, in the order given, skipping undefined', () => {
    const input = { title: 't', createdAt: '2023-01-01T00:00:00Z', createdBy: undefined, externalId: 'x', externalSource: 'testiny' }
    assert.deepEqual(suppliedImportFields(input, ['createdAt', 'createdBy', 'externalSource', 'externalId']), [
      'createdAt',
      'externalSource',
      'externalId',
    ])
    assert.deepEqual(suppliedImportFields({ title: 't' } as { title: string; createdAt?: string }, ['createdAt']), [])
  })
})

describe('readImportDates', () => {
  it('defaults updatedAt to createdAt', () => {
    assert.deepEqual(readImportDates({ createdAt: '2023-04-05T10:00:00Z' }), {
      createdAt: new Date('2023-04-05T10:00:00Z'),
      updatedAt: new Date('2023-04-05T10:00:00Z'),
    })
  })

  it('keeps an explicit updatedAt and returns nothing when neither is sent', () => {
    assert.deepEqual(readImportDates({ createdAt: '2023-04-05T10:00:00Z', updatedAt: '2024-01-02T03:04:05+02:00' }), {
      createdAt: new Date('2023-04-05T10:00:00Z'),
      updatedAt: new Date('2024-01-02T01:04:05Z'),
    })
    assert.deepEqual(readImportDates({ updatedAt: '2024-01-02T01:04:05Z' }), { updatedAt: new Date('2024-01-02T01:04:05Z') })
    assert.deepEqual(readImportDates({}), {})
  })

  it('names the bad field', () => {
    assert.throws(
      () => readImportDates({ createdAt: '2023-04-05T10:00:00Z', updatedAt: '2023-04-05' }),
      (err: unknown) => err instanceof ImportFieldError && err.message.startsWith('updatedAt '),
    )
  })
})
