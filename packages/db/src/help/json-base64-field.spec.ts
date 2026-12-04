/** N-WI-12: an attachment's base64 `content` streamed out of BookStack's JSON, whatever the chunk boundaries. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { extractBase64Field } from './json-base64-field'

async function* chunked(text: string, size: number): AsyncGenerator<Uint8Array> {
  const bytes = Buffer.from(text, 'latin1')
  for (let i = 0; i < bytes.length; i += size) yield new Uint8Array(bytes.subarray(i, i + size))
}

async function collect(gen: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const c of gen) parts.push(Buffer.from(c))
  return Buffer.concat(parts)
}

describe('extractBase64Field', () => {
  const payload = randomBytes(1000)
  const b64 = payload.toString('base64')
  const escaped = b64.replace(/\//g, '\\/')
  const body = `{"id":3,"name":"a \\"content\\":\\" b.mp4","links":{"html":"<a href=\\"https:\\/\\/x\\">"},"content":"${escaped}","after":1}`

  it('decodes the field for every chunk size, with `\\/` escapes', async () => {
    for (const size of [1, 2, 3, 5, 7, 64, 4096]) {
      assert.deepEqual(await collect(extractBase64Field(chunked(body, size), 'content')), payload, `chunk size ${size}`)
    }
  })

  it('fails when the field is missing or cut short', async () => {
    await assert.rejects(collect(extractBase64Field(chunked('{"id":1}', 3), 'content')), /no "content" field/)
    await assert.rejects(collect(extractBase64Field(chunked('{"content":"QUJD', 3), 'content')), /ended early/)
  })
})
