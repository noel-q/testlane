/**
 * Streams the bytes of a base64 string field out of a JSON body without holding the body (N-WI-12). BookStack's
 * `GET /api/attachments/{id}` answers `{…, "content": "<base64>"}`; a video can be hundreds of megabytes, so the
 * sync decodes it as it arrives and pipes it straight into S3.
 *
 * The field's opening `"<name>":"` can't occur inside another JSON string (a quote inside one is always escaped), so
 * a byte search finds it. Base64 holds no character JSON must escape except `/`, which PHP may write as `\/`.
 */

const QUOTE = 0x22
const BACKSLASH = 0x5c

export async function* extractBase64Field(
  body: AsyncIterable<Uint8Array>,
  field: string,
): AsyncGenerator<Uint8Array> {
  const marker = Buffer.from(`"${field}":"`, 'latin1')
  let state: 'seek' | 'value' | 'done' = 'seek'
  let seekTail = Buffer.alloc(0)
  let pending = '' // base64 characters not yet decoded (fewer than 4, or an escape cut in half)
  let escaped = false
  let found = false

  for await (const chunk of body) {
    if (state === 'done') continue
    let buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    if (state === 'seek') {
      const joined = seekTail.length ? Buffer.concat([seekTail, buf]) : buf
      const at = joined.indexOf(marker)
      if (at === -1) {
        seekTail = Buffer.from(joined.subarray(Math.max(0, joined.length - (marker.length - 1))))
        continue
      }
      found = true
      state = 'value'
      buf = joined.subarray(at + marker.length)
    }
    let chars = ''
    let end = -1
    let i = 0
    while (i < buf.length) {
      if (escaped) {
        escaped = false
        // Only `\/` can appear in base64; anything else is a malformed body.
        if (buf[i] !== 0x2f) throw new Error(`Unexpected escape in the "${field}" field`)
        chars += '/'
        i++
        continue
      }
      const quote = buf.indexOf(QUOTE, i)
      const slash = buf.indexOf(BACKSLASH, i)
      const stop = slash !== -1 && (quote === -1 || slash < quote) ? slash : quote
      if (stop === -1) {
        chars += buf.toString('latin1', i)
        break
      }
      chars += buf.toString('latin1', i, stop)
      if (stop === quote) {
        end = stop
        break
      }
      escaped = true
      i = stop + 1
    }
    pending += chars
    const usable = end === -1 ? pending.length - (pending.length % 4) : pending.length
    if (usable > 0) {
      const decoded = Buffer.from(pending.slice(0, usable), 'base64')
      pending = pending.slice(usable)
      if (decoded.length) yield new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
    }
    if (end !== -1) state = 'done'
  }
  if (!found) throw new Error(`The response has no "${field}" field`)
  if (state !== 'done') throw new Error(`The "${field}" field ended early`)
}
