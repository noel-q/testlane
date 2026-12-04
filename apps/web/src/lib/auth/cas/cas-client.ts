/**
 * Client-side CAS helpers for LoginScreen / UserMenu / callback page.
 * Server config lives in cas-config.ts; this only consumes GET /api/auth/cas/config.
 */

export const TESTLANE_CAS_BYPASS_KEY = 'testlane_cas_bypass'

export type CasPublicConfigClient = {
  enabled: boolean
  autoRedirect: boolean
  loginUrl: string | null
  logoutUrl: string | null
  ssoDomains: string[]
}

const DISABLED: CasPublicConfigClient = {
  enabled: false,
  autoRedirect: false,
  loginUrl: null,
  logoutUrl: null,
  ssoDomains: [],
}

let _cfgPromise: Promise<CasPublicConfigClient> | null = null

/** Cache success; clear on failure so the next call retries. */
export function getCasConfig(force = false): Promise<CasPublicConfigClient> {
  if (force) _cfgPromise = null
  if (!_cfgPromise) {
    _cfgPromise = fetch('/api/auth/cas/config')
      .then(async (res) => {
        if (!res.ok) throw new Error(`cas config ${res.status}`)
        const body = (await res.json()) as CasPublicConfigClient
        return {
          enabled: Boolean(body.enabled),
          autoRedirect: Boolean(body.autoRedirect),
          loginUrl: body.loginUrl ?? null,
          logoutUrl: body.logoutUrl ?? null,
          ssoDomains: Array.isArray(body.ssoDomains) ? body.ssoDomains : [],
        }
      })
      .catch(() => {
        _cfgPromise = null
        return { ...DISABLED }
      })
  }
  return _cfgPromise
}

export function isCasBypassActive(searchParams: URLSearchParams): boolean {
  if (searchParams.get('bypass') === '1') return true
  if (typeof window === 'undefined') return false
  try {
    return window.sessionStorage.getItem(TESTLANE_CAS_BYPASS_KEY) === '1'
  } catch {
    return false
  }
}

/** Persist bypass for this tab so refresh mid-session doesn't auto-redirect. */
export function rememberCasBypass(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(TESTLANE_CAS_BYPASS_KEY, '1')
  } catch {
    // ignore quota / private mode
  }
}

export function clearCasBypass(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(TESTLANE_CAS_BYPASS_KEY)
  } catch {
    // ignore
  }
}

/** Pure: should LoginScreen redirect to CAS before rendering the form? */
export function shouldAutoRedirectToCas(
  config: Pick<CasPublicConfigClient, 'enabled' | 'autoRedirect' | 'loginUrl'>,
  bypass: boolean,
): boolean {
  return Boolean(config.enabled && config.autoRedirect && config.loginUrl && !bypass)
}
