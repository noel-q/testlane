/**
 * An import's explicit case reference (WI-93, Testiny import R4): `TC-<testiny id>` on the normal case create.
 * Service-internal: `apps/web` checks the shape with zod and never imports this.
 */

import { parseExternalId } from './migration'

/**
 * The largest imported ref number (review, 2026-10-13). The project counter is kept above it in an `int unsigned`
 * (max 4,294,967,295), and every later normal create mints from there, so a ref near that max would leave no
 * room; nine digits leave billions.
 */
export const MAX_CASE_REF_NUMBER = 999_999_999

/** Canonical form only: no leading zeros, at most 9 digits. */
const CASE_REF_PATTERN = /^TC-([1-9]\d{0,8})$/

export type ParsedCaseRef = { ok: true; ref: string; number: number } | { ok: false; error: string }

export function parseCaseRef(raw: string): ParsedCaseRef {
  const match = CASE_REF_PATTERN.exec(raw)
  if (!match) return { ok: false, error: `Case reference "${raw}" must be TC- followed by a number without leading zeros.` }
  const parsed = parseExternalId(match[1])
  if (parsed.id === undefined) return { ok: false, error: parsed.error ?? `Case reference "${raw}" is not valid.` }
  if (parsed.id > MAX_CASE_REF_NUMBER) {
    return { ok: false, error: `Case reference "${raw}" is too large (at most TC-${MAX_CASE_REF_NUMBER}).` }
  }
  return { ok: true, ref: `TC-${parsed.id}`, number: parsed.id }
}
