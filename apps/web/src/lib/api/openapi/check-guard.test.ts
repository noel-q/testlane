import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WriteRefusedError, createGuardedRequest, isLocalHost, type FetchLike } from './check-guard'

function recordingFetch(): { fetchImpl: FetchLike; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init })
    return new Response('{"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetchImpl, calls }
}

describe('api:v1-check guard (WI-209)', () => {
  it('counts exactly localhost, 127.0.0.1 and [::1] as local', () => {
    for (const url of [
      'http://localhost:3002/api/v1',
      'http://127.0.0.1:3002/api/v1',
      'http://[::1]:3002/api/v1',
      'https://localhost/api/v1/runs',
      'http://LOCALHOST:3002/api/v1',
    ]) {
      assert.equal(isLocalHost(url), true, url)
    }
  })

  it('counts every other host as not local', () => {
    for (const url of [
      'https://testlane.example.com/api/v1',
      'http://0.0.0.0:3002/api/v1',
      'http://192.168.1.20:3002/api/v1',
      'http://10.0.0.5:3002/api/v1',
      'http://127.0.0.2:3002/api/v1',
      'http://localhost.example.com/api/v1',
      'http://example.com/localhost',
      'http://[::2]:3002/api/v1',
      'not a url',
    ]) {
      assert.equal(isLocalHost(url), false, url)
    }
  })

  it('refuses a POST to Dev without calling fetch', async () => {
    const { fetchImpl, calls } = recordingFetch()
    const request = createGuardedRequest(fetchImpl)
    await assert.rejects(
      request('POST', 'https://testlane.example.com/api/v1/runs', { body: '{}' }),
      (err: unknown) => err instanceof WriteRefusedError && /testlane\.example\.com/.test(err.message),
    )
    assert.equal(calls.length, 0)
  })

  it('refuses every other non-GET method to a non-local host, and HEAD too', async () => {
    const { fetchImpl, calls } = recordingFetch()
    const request = createGuardedRequest(fetchImpl)
    for (const method of ['put', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      await assert.rejects(request(method, 'http://192.168.1.20:3002/api/v1/runs/x'), WriteRefusedError)
    }
    assert.equal(calls.length, 0)
  })

  it('lets a GET go anywhere, and a write go to this machine, never following redirects', async () => {
    const { fetchImpl, calls } = recordingFetch()
    const request = createGuardedRequest(fetchImpl)
    await request('get', 'https://testlane.example.com/api/v1/me')
    await request('POST', 'http://localhost:3002/api/v1/runs', { body: '{}' })
    await request('PUT', 'http://127.0.0.1:9000/testlane-lane2/upload?sig=x', { body: 'x' })
    assert.deepEqual(
      calls.map((call) => `${call.init.method} ${call.url}`),
      [
        'GET https://testlane.example.com/api/v1/me',
        'POST http://localhost:3002/api/v1/runs',
        'PUT http://127.0.0.1:9000/testlane-lane2/upload?sig=x',
      ],
    )
    for (const call of calls) assert.equal(call.init.redirect, 'manual')
  })
})
