/**
 * N-BUG-37: storageBrowserOrigins() names the origin the real presigner signs, so the page CSP allows exactly the
 * bucket's host. Presigning with S3_ENDPOINT unset makes no network call (no bucket check off MinIO).
 * Run from packages/db: pnpm test:storage
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { presignGet, presignPut } from './s3-client'
import { storageBrowserOrigins } from './s3-config'

const KEYS = [
  'S3_ATTACHMENTS_BUCKET',
  'S3_REGION',
  'S3_ENDPOINT',
  'S3_FORCE_PATH_STYLE',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const

let saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {}

function setEnv(values: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const key of KEYS) {
    if (values[key] === undefined) delete process.env[key]
    else process.env[key] = values[key]
  }
}

describe('storageBrowserOrigins (N-BUG-37)', () => {
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
  })
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  for (const region of ['us-east-1', 'eu-west-2']) {
    it(`AWS (no endpoint), ${region}: the presigned GET and PUT origins are in the list`, async () => {
      setEnv({
        S3_ATTACHMENTS_BUCKET: 'testlane-csp-test',
        S3_REGION: region,
        S3_ACCESS_KEY_ID: 'AKIASPECFAKEKEY00000',
        S3_SECRET_ACCESS_KEY: 'spec-fake-secret-not-a-real-key-000000000',
      })
      const origins = storageBrowserOrigins()
      const get = new URL(
        await presignGet('spec/key.png', { filename: 'key.png', inline: true, servedContentType: 'image/png' }),
      ).origin
      const put = new URL(await presignPut('spec/key.png', { contentType: 'image/png', sizeBytes: 10 })).origin
      assert.ok(origins.includes(get), `${get} not in ${origins.join(' ')}`)
      assert.ok(origins.includes(put), `${put} not in ${origins.join(' ')}`)
      assert.ok(origins.every((o) => o.startsWith('https://testlane-csp-test.s3.')))
    })
  }

  it('MinIO (endpoint set, path-style): the endpoint origin only', () => {
    setEnv({
      S3_ATTACHMENTS_BUCKET: 'testlane-csp-test',
      S3_ENDPOINT: 'http://127.0.0.1:9',
      S3_FORCE_PATH_STYLE: 'true',
      S3_ACCESS_KEY_ID: 'spec',
      S3_SECRET_ACCESS_KEY: 'spec',
    })
    assert.deepEqual(storageBrowserOrigins(), ['http://127.0.0.1:9'])
  })

  it('no bucket: no origins', () => {
    setEnv({})
    assert.deepEqual(storageBrowserOrigins(), [])
  })
})
