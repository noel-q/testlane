/**
 * Content-Disposition for attachment downloads (WI-92): an ASCII `filename=`
 * fallback plus the RFC 5987 `filename*=UTF-8''…` form, so non-ASCII names
 * survive in every browser. Pure; used for pre-signed GETs and legacy bytes.
 */

/** RFC 5987 attr-char encoding: encodeURIComponent minus the few characters it leaves that are not attr-chars. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** A quoted-string-safe ASCII stand-in: non-ASCII, control characters, quotes and backslashes become `_`. */
function asciiFallback(filename: string): string {
  const cleaned = filename.replace(/[^\x20-\x7e]|["\\]/g, '_').trim()
  return cleaned || 'download'
}

export function contentDisposition(filename: string, inline = false): string {
  const name = filename.trim() || 'download'
  return `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback(name)}"; filename*=UTF-8''${encodeRfc5987(name)}`
}
