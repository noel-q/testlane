/** Project key validation — uppercase URL-safe identifiers.
 *  Aligned with server slug rule `/^[a-z0-9-]+$/` (schemas.ts clone/create). */

export const PROJECT_KEY_PATTERN = /^[A-Z0-9-]+$/

export function normalizeProjectKeyInput(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9-]/g, '')
}

export function validateProjectKey(key: string): string | null {
  const trimmed = key.trim()
  if (!trimmed) return 'Key is required'
  if (!PROJECT_KEY_PATTERN.test(trimmed)) {
    return 'Use only letters, numbers, and hyphens'
  }
  return null
}

export function keyFromName(name: string): string {
  const base = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return base || 'PROJECT'
}
