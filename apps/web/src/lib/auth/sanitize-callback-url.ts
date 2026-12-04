import { DEFAULT_PROJECT_KEY, projectPath } from '@/fresh/lib/project-routes'
import { readPersistedActiveProjectKey } from '@/fresh/lib/persisted-active-project'

/** Fixed base for parsing: never `window.location`, so the answer is the same on the server, the client and under Node. */
const PARSE_BASE = 'http://testlane.invalid'
const PARSE_ORIGIN = new URL(PARSE_BASE).origin

/** True when `value` holds U+0000–U+0020 (control characters and space) or U+007F. */
function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * GLOB-19: only allow a same-origin relative path as the post-login
 * redirect target. Rejects absolute URLs and protocol-relative ones.
 *
 * BUG-253: browsers read `\` as `/` in http(s) URLs and drop tabs and newlines, so `/\evil.example` and
 * `/<TAB>/evil.example` both become `//evil.example`. So a backslash, a control character or a space is refused
 * outright, the value is parsed against a fixed base and refused unless it stays on that origin, and the parsed
 * path, query and hash are returned, never `raw` itself. Parsing resolves dot segments, so `/..//evil.example`
 * (and `/.//`, `/%2e%2e//`, `/a/..//`) becomes the path `//evil.example`: a parsed path starting with `//`, or a
 * result starting with `//` or holding a backslash, is refused too.
 *
 * When there is no valid callbackUrl, prefer the last-active project from
 * persisted Fresh state (VF-14 candidate 3) over hardcoding DP.
 */
export function sanitizeCallbackUrl(raw: string | null): string {
  const persistedKey = readPersistedActiveProjectKey()
  const fallback = projectPath(persistedKey ?? DEFAULT_PROJECT_KEY, 'dashboard')
  if (!raw) return fallback
  if (!raw.startsWith('/') || raw.startsWith('//')) return fallback
  if (raw.includes('\\') || hasControlOrSpace(raw)) return fallback
  let url: URL
  try {
    url = new URL(raw, PARSE_BASE)
  } catch {
    return fallback
  }
  if (url.origin !== PARSE_ORIGIN || url.pathname.startsWith('//')) return fallback
  const result = url.pathname + url.search + url.hash
  if (result.startsWith('//') || result.includes('\\')) return fallback
  return result
}
