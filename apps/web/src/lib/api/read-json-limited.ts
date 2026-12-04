/**
 * WI-99 (review): the bulk import routes read their body with a size cap, so a huge or endless request is
 * refused (413) instead of being buffered whole. A declared `Content-Length` over the cap is refused before
 * reading; a chunked body is counted as it streams and cut off at the cap.
 */

/** The largest bulk import body: 500 items with room to spare. */
export const IMPORT_BODY_MAX_BYTES = 20 * 1024 * 1024

export class PayloadTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Request body is larger than ${Math.round(maxBytes / (1024 * 1024))} MB. Send fewer items per request.`)
    this.name = 'PayloadTooLargeError'
  }
}

/** The request's body as bytes, read with a byte cap; null when there is no body. */
async function readBytesWithLimit(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) throw new PayloadTooLargeError(maxBytes)
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new PayloadTooLargeError(maxBytes)
    }
    chunks.push(value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

/** The request's JSON body, read with a byte cap. Malformed JSON throws SyntaxError (400 INVALID_JSON). */
export async function readJsonWithLimit(request: Request, maxBytes = IMPORT_BODY_MAX_BYTES): Promise<unknown> {
  const body = await readBytesWithLimit(request, maxBytes)
  return JSON.parse(body ? new TextDecoder().decode(body) : '')
}

/** VF-40: the request's body as UTF-8 text (a test report), read with the same byte cap; '' when there is none. */
export async function readTextWithLimit(request: Request, maxBytes = IMPORT_BODY_MAX_BYTES): Promise<string> {
  const body = await readBytesWithLimit(request, maxBytes)
  return body ? new TextDecoder().decode(body) : ''
}
