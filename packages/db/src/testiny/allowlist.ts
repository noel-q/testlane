/**
 * Which Testiny instances Testlane may call (WI-141, D4 and D10). `TESTINY_ALLOWED_HOSTS` is the switch: unset or
 * empty, the Testiny import is off. Pure: reads only the environment it is handed.
 */

import { TestinyError } from './errors'

type Env = Record<string, string | undefined>

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/

function normaliseHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, '')
}

/** The allowed host names, lower-case, exact (no wildcards). Empty means the import is off. */
export function testinyAllowedHosts(env: Env = process.env): string[] {
  return (env.TESTINY_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(normaliseHost)
    .filter((host) => host.length > 0)
}

export function isTestinyEnabled(env: Env = process.env): boolean {
  return testinyAllowedHosts(env).length > 0
}

/** `http://localhost` is allowed for tests and the fake server only, and never when `NODE_ENV=production`. */
export function testinyAllowsHttpLocalhost(env: Env = process.env): boolean {
  return env.TESTINY_ALLOW_HTTP_LOCALHOST === 'true' && env.NODE_ENV !== 'production'
}

/**
 * The instance root a person typed, reduced to its origin (`https://host/DP/` → `https://host`), checked against
 * the allowlist. A missing scheme is taken as `https://`. Throws `TESTINY_DISABLED`, `TESTINY_INVALID_ADDRESS` or
 * `TESTINY_HOST_NOT_ALLOWED`.
 */
export function normaliseTestinyAddress(input: string, env: Env = process.env): string {
  const allowed = testinyAllowedHosts(env)
  if (allowed.length === 0) {
    throw new TestinyError('TESTINY_DISABLED', 'Importing from Testiny is not enabled on this Testlane.')
  }

  const trimmed = input.trim()
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new TestinyError('TESTINY_INVALID_ADDRESS', "This isn't a web address. Enter the address of your Testiny instance, such as https://testiny.example.com.")
  }
  if (url.username || url.password) {
    throw new TestinyError('TESTINY_INVALID_ADDRESS', "The address can't contain a user name or password.")
  }

  const host = normaliseHost(url.hostname)
  if (!host || IPV4_LITERAL.test(host) || host.startsWith('[')) {
    throw new TestinyError('TESTINY_INVALID_ADDRESS', 'Enter the Testiny host name, not an IP address.')
  }

  const localHttp = url.protocol === 'http:' && host === 'localhost' && testinyAllowsHttpLocalhost(env)
  if (url.protocol !== 'https:' && !localHttp) {
    throw new TestinyError('TESTINY_INVALID_ADDRESS', 'The Testiny address must start with https://.')
  }
  // `URL` drops the default port, so a port here is anything but 443 (https) or 80 (http).
  if (url.port && !localHttp) {
    throw new TestinyError('TESTINY_INVALID_ADDRESS', 'The Testiny address must use the standard HTTPS port.')
  }

  if (!allowed.includes(host)) {
    throw new TestinyError(
      'TESTINY_HOST_NOT_ALLOWED',
      `Testlane isn't allowed to connect to ${host}. An administrator must add it to TESTINY_ALLOWED_HOSTS.`,
    )
  }
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`
}
