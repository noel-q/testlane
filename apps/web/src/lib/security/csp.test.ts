import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildCsp, cdnOriginFrom } from './csp'

const S3 = ['https://testlane-x.s3.eu-west-2.amazonaws.com', 'https://testlane-x.s3.amazonaws.com']

function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split('; ').map((part) => {
      const [name, ...sources] = part.split(' ')
      return [name, sources]
    }),
  )
}

describe('buildCsp (N-BUG-37)', () => {
  it('enforces only the safe directives, exactly', () => {
    assert.equal(
      buildCsp({ storageOrigins: S3, dev: false }).enforced,
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
    )
  })

  it('report-only lists every directive, in order', () => {
    const names = [...directives(buildCsp({ storageOrigins: S3, dev: false }).reportOnly).keys()]
    assert.deepEqual(names, [
      'default-src',
      'script-src',
      'style-src',
      'font-src',
      'img-src',
      'media-src',
      'connect-src',
      'frame-src',
      'worker-src',
      'object-src',
      'base-uri',
      'form-action',
    ])
  })

  it('report-only allows each storage origin in img-src, media-src and connect-src', () => {
    const d = directives(buildCsp({ storageOrigins: S3, dev: false }).reportOnly)
    for (const name of ['img-src', 'media-src', 'connect-src']) {
      for (const origin of S3) assert.ok(d.get(name)!.includes(origin), `${origin} in ${name}`)
    }
    assert.ok(!d.get('script-src')!.some((s) => S3.includes(s)))
  })

  it("'unsafe-eval' only with dev: true", () => {
    assert.ok(!buildCsp({ storageOrigins: S3, dev: false }).reportOnly.includes("'unsafe-eval'"))
    const d = directives(buildCsp({ storageOrigins: S3, dev: true }).reportOnly)
    assert.ok(d.get('script-src')!.includes("'unsafe-eval'"))
  })

  it('a CDN origin appears in script-src, style-src and font-src only', () => {
    const cdn = 'https://d111.cloudfront.net'
    const d = directives(buildCsp({ storageOrigins: [], cdnOrigin: cdn, dev: false }).reportOnly)
    for (const name of ['script-src', 'style-src', 'font-src']) assert.ok(d.get(name)!.includes(cdn), name)
    assert.ok(!d.get('img-src')!.includes(cdn))
  })

  it('an empty storage list leaves no double spaces or empty directive', () => {
    const { reportOnly } = buildCsp({ storageOrigins: [], cdnOrigin: null, dev: false })
    assert.ok(!reportOnly.includes('  '))
    assert.ok(!reportOnly.includes(' ;'))
    assert.ok(!reportOnly.endsWith(' '))
    for (const [name, sources] of directives(reportOnly)) assert.ok(sources.length > 0, `${name} has sources`)
    assert.equal(directives(reportOnly).get('connect-src')!.join(' '), "'self'")
  })

  it('no frame-ancestors in report-only', () => {
    assert.ok(!buildCsp({ storageOrigins: S3, dev: true }).reportOnly.includes('frame-ancestors'))
  })
})

describe('cdnOriginFrom', () => {
  it('takes the origin of a URL prefix, null otherwise', () => {
    assert.equal(cdnOriginFrom('https://d111.cloudfront.net/testlane'), 'https://d111.cloudfront.net')
    assert.equal(cdnOriginFrom(undefined), null)
    assert.equal(cdnOriginFrom(''), null)
    assert.equal(cdnOriginFrom('/assets'), null)
  })
})
