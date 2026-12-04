/**
 * S3 client error classification tests (WI-92, R3).
 * Run from packages/db: pnpm test:storage
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isBucketAlreadyThere, isMissingError, isMissingOrForbiddenError } from './s3-client'

const s3Error = (name: string, status?: number) =>
  Object.assign(new Error(name), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}) })

describe('isBucketAlreadyThere', () => {
  it('treats a lost CreateBucket race as success', () => {
    assert.equal(isBucketAlreadyThere(s3Error('BucketAlreadyOwnedByYou', 409)), true)
    assert.equal(isBucketAlreadyThere(s3Error('BucketAlreadyExists', 409)), true)
  })
  it('leaves every other CreateBucket error to the caller', () => {
    assert.equal(isBucketAlreadyThere(s3Error('AccessDenied', 403)), false)
    assert.equal(isBucketAlreadyThere(new Error('socket hang up')), false)
    assert.equal(isBucketAlreadyThere(null), false)
  })
})

describe('missing-object errors', () => {
  it('maps NotFound, NoSuchKey and a bare 404 to missing', () => {
    assert.equal(isMissingError(s3Error('NotFound', 404)), true)
    assert.equal(isMissingError(s3Error('NoSuchKey')), true)
    assert.equal(isMissingError(s3Error('Unknown', 404)), true)
    assert.equal(isMissingError(s3Error('AccessDenied', 403)), false)
  })
  it('counts a 403 HEAD (no s3:ListBucket) as not uploaded', () => {
    assert.equal(isMissingOrForbiddenError(s3Error('Forbidden', 403)), true)
    assert.equal(isMissingOrForbiddenError(s3Error('InternalError', 500)), false)
  })
})
