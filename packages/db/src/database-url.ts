/**
 * One parsed answer to "is this database on this machine?" (G2, WI-56, WI-84). A substring test let
 * `mysql://u:p@db.example.com/testlane?note=localhost` count as local; parsing the URL doesn't.
 */

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1'])

function parse(url: string): URL | null {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

/** True only when the parsed hostname is exactly localhost, 127.0.0.1 or ::1. An unparseable URL is not local. */
export function isLocalDatabaseUrl(url: string): boolean {
  const parsed = parse(url)
  if (!parsed) return false
  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, '$1')
  return LOCAL_HOSTNAMES.has(hostname)
}

/** The database name in the URL's path, or null when there is none or the URL doesn't parse. */
export function databaseNameFromUrl(url: string): string | null {
  const parsed = parse(url)
  if (!parsed) return null
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  return name || null
}

/** `host:port/database` for messages: never the user or password. */
export function describeDatabaseUrl(url: string): string {
  const parsed = parse(url)
  if (!parsed) return '(unparseable DATABASE_URL)'
  return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}/${databaseNameFromUrl(url) ?? ''}`
}
