/**
 * Pure CAS serviceValidate XML parser — no I/O, no DB.
 * Hardened against CVE-2017-11427-style wrapping attacks.
 */

/** Reject oversized CAS payloads before parsing (DoS / parser blow-up). */
export const CAS_XML_MAX_BYTES = 64 * 1024

export type CasParseFailureReason =
  | 'empty_input'
  | 'oversized'
  | 'no_success'
  | 'multiple_success'
  | 'has_failure'
  | 'multiple_user'
  | 'missing_user'
  | 'missing_email'
  | 'malformed'

export type CasParseResult =
  | { ok: true; email: string; username: string }
  | { ok: false; reason: CasParseFailureReason }

const SUCCESS_OPEN = /<(?:cas:)?authenticationSuccess\b[^>]*>/gi
const SUCCESS_CLOSE = /<\/(?:cas:)?authenticationSuccess\s*>/gi
const FAILURE_TAG = /<(?:cas:)?authenticationFailure\b/gi
const USER_TAG = /<(?:cas:)?user\b[^>]*>([\s\S]*?)<\/(?:cas:)?user\s*>/gi

/**
 * Strip comments and CDATA *before* any success/failure/user matching.
 * CDATA content is discarded entirely so forged tags inside it cannot match.
 */
export function stripCommentsAndCdata(xml: string): string {
  return xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
}

function countMatches(re: RegExp, text: string): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  const copy = new RegExp(re.source, flags)
  return [...text.matchAll(copy)].length
}

function extractSingleSuccessInner(stripped: string): string | null {
  const openRe = new RegExp(SUCCESS_OPEN.source, 'gi')
  const opens = [...stripped.matchAll(openRe)]
  if (opens.length !== 1 || opens[0].index === undefined) return null

  const openEnd = opens[0].index + opens[0][0].length
  const afterOpen = stripped.slice(openEnd)
  const closeRe = new RegExp(SUCCESS_CLOSE.source, 'i')
  const closeMatch = closeRe.exec(afterOpen)
  if (!closeMatch || closeMatch.index === undefined) return null

  const inner = afterOpen.slice(0, closeMatch.index)
  if (countMatches(SUCCESS_OPEN, inner) !== 0) return null
  return inner
}

function textContent(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

function firstAttributeEmail(successInner: string): string | null {
  const names = ['mail', 'email', 'emailAddress'] as const
  for (const name of names) {
    const re = new RegExp(
      `<(?:cas:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:cas:)?${name}\\s*>`,
      'i',
    )
    const m = re.exec(successInner)
    if (!m) continue
    const value = textContent(m[1] ?? '').toLowerCase()
    if (value.includes('@')) return value
  }
  return null
}

/**
 * Hardened CAS serviceValidate body parser.
 * Identity is taken only from inside the single authenticationSuccess block.
 */
export function parseServiceValidate(xml: string): CasParseResult {
  if (typeof xml !== 'string' || xml.trim() === '') {
    return { ok: false, reason: 'empty_input' }
  }
  if (Buffer.byteLength(xml, 'utf8') > CAS_XML_MAX_BYTES) {
    return { ok: false, reason: 'oversized' }
  }

  const stripped = stripCommentsAndCdata(xml)

  const successCount = countMatches(SUCCESS_OPEN, stripped)
  if (successCount === 0) return { ok: false, reason: 'no_success' }
  if (successCount > 1) return { ok: false, reason: 'multiple_success' }
  if (countMatches(FAILURE_TAG, stripped) !== 0) {
    return { ok: false, reason: 'has_failure' }
  }

  const successInner = extractSingleSuccessInner(stripped)
  if (successInner === null) return { ok: false, reason: 'malformed' }

  const userMatches = [...successInner.matchAll(new RegExp(USER_TAG.source, 'gi'))]
  if (userMatches.length === 0) return { ok: false, reason: 'missing_user' }
  if (userMatches.length > 1) return { ok: false, reason: 'multiple_user' }

  const username = textContent(userMatches[0][1] ?? '')
  if (!username) return { ok: false, reason: 'missing_user' }

  const fromUser = username.includes('@') ? username.toLowerCase() : null
  const fromAttrs = firstAttributeEmail(successInner)
  const email = fromUser ?? fromAttrs
  if (!email) return { ok: false, reason: 'missing_email' }

  return { ok: true, email, username }
}
