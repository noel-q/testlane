/**
 * N-WI-22: the in-page context recorder behind "Report an issue".
 *
 * One fixed-size buffer per browser tab keeps the last errors and failed API calls, scrubbed of secrets on the way
 * in (the server scrubs again; neither is relied on alone). It never reads request headers, bodies, cookies or
 * storage: a failed call is its method, path (no query or hash), status, time and the response's `X-Request-Id`.
 * Nothing is persisted, nothing is fetched, and the buffers are cleared on sign-out.
 *
 * `buildSupportContext` turns the buffers and the current page into the ticket contract's `SupportContextV1`, plus a
 * list of labelled lines the report form shows; each line can be removed and the object rebuilt without it.
 */
import {
  getModuleFromPathname,
  parsePlanKey,
  parseProjectPath,
  parseTestCaseKey,
  parseTestRunCaseKey,
  parseTestRunKey,
  slugToCaseKey,
} from './project-routes'
import { describeUserAgent } from './user-agent'
import { isSharePath, type SupportContextV1 } from '@testlane/db/support/contract'

// --- the contract's type ---------------------------------------------------------------------------------------

export type { SupportContextV1 }
export type SupportFailedCallStatus = SupportContextV1['failedCalls'][number]['status']

export type SupportRecordedError = SupportContextV1['errors'][number]
export type SupportFailedCall = SupportContextV1['failedCalls'][number]

export const SUPPORT_RECORDER_MAX = 10
export const SUPPORT_MESSAGE_MAX = 300

/**
 * Testlane's API key prefix. The source is `API_TOKEN_PREFIX` in `packages/db/src/auth/api-token.ts`, which imports
 * `node:crypto` and can't be bundled for the browser; the unit test checks the two agree.
 */
export const TESTLANE_API_KEY_PREFIX = 'rly_'

const REDACTED = '[redacted]'

// --- scrubbing ---------------------------------------------------------------------------------------------------

const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+\S+/gi,
  /\beyJ[\w-]*\.[\w-]*\.[\w-]*/g,
  /[\w-]*(?:token|password|passwd|secret|key)(?:=|:\s*)[^&\s#,;]*/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  new RegExp(`${TESTLANE_API_KEY_PREFIX}[A-Za-z0-9_-]+`, 'g'),
]

/** Replaces anything that looks like a secret or an email address with `[redacted]`. */
export function scrubText(text: string): string {
  let out = text
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED)
  return out
}

/** A shared report's link carries its secret in the path (`/share/reports/<token>`, `/api/share/reports/<token>`). */
const SHARE_PATH = /^(\/(?:api\/)?share\/[^/]+\/)[^/]+/

/** A path with no origin, query or hash, scrubbed, a share link's token redacted. Accepts a relative path or a full URL. */
export function scrubPath(input: string): string {
  let path = input
  try {
    path = new URL(input, 'http://testlane.invalid').pathname
  } catch {
    path = input.split(/[?#]/)[0] ?? ''
  }
  return scrubText(path.replace(SHARE_PATH, '$1[redacted]'))
}

function cutMessage(message: string): string {
  const clean = scrubText(message).trim()
  return clean.length > SUPPORT_MESSAGE_MAX ? clean.slice(0, SUPPORT_MESSAGE_MAX) : clean
}

// --- the buffers ---------------------------------------------------------------------------------------------------

const errors: SupportRecordedError[] = []
const failedCalls: SupportFailedCall[] = []

function isBrowser(): boolean {
  // Server-side rendering shares one module between users: record nothing there.
  return typeof window !== 'undefined'
}

function push<T>(list: T[], item: T): void {
  list.push(item)
  while (list.length > SUPPORT_RECORDER_MAX) list.shift()
}

/** Calls never recorded: a failing report must not record itself, and a share link's path is its secret. */
function isSkippedPath(path: string): boolean {
  return path === '/api/support' || path.startsWith('/api/support/') || isSharePath(path)
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

/** Records a failed Testlane API call (status ≥ 400, a timeout or a network failure). `/api/support/**` and `/api/share/**` are skipped. */
export function recordFailedCall(call: {
  method: string
  input: RequestInfo | URL
  status: SupportFailedCallStatus
  requestId?: string | null
  at?: Date
}): void {
  if (!isBrowser()) return
  const path = scrubPath(requestUrl(call.input))
  if (isSkippedPath(path)) return
  const requestId = call.requestId && /^[0-9a-z-]{1,64}$/i.test(call.requestId) ? call.requestId : null
  push(failedCalls, {
    at: (call.at ?? new Date()).toISOString(),
    method: call.method.toUpperCase(),
    path,
    status: call.status,
    code: null,
    requestId,
  })
}

/** Records an error message (a toast, an uncaught error, an unhandled rejection). */
export function recordError(message: string, at: Date = new Date()): void {
  if (!isBrowser()) return
  const text = cutMessage(message)
  if (!text) return
  push(errors, { at: at.toISOString(), message: text })
}

/** Empties both buffers (sign-out). */
export function clearSupportContext(): void {
  errors.length = 0
  failedCalls.length = 0
}

/** Copies of what is recorded, oldest first. */
export function getRecordedSupportContext(): { errors: SupportRecordedError[]; failedCalls: SupportFailedCall[] } {
  return { errors: errors.map((e) => ({ ...e })), failedCalls: failedCalls.map((c) => ({ ...c })) }
}

let installed = false

/** Installs the window `error` and `unhandledrejection` listeners once per tab (safe under strict mode's double effect). */
export function installSupportRecorder(): void {
  if (!isBrowser() || installed) return
  installed = true
  window.addEventListener('error', (event: ErrorEvent) => {
    const message = event.error instanceof Error ? event.error.message : event.message
    if (message) recordError(message)
  })
  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason
    recordError(reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'Unhandled rejection')
  })
  if (process.env.NODE_ENV !== 'production') {
    // Development only: read the buffers from the console.
    ;(window as unknown as { __testlaneSupportContext?: unknown }).__testlaneSupportContext = getRecordedSupportContext
  }
}

// --- the snapshot --------------------------------------------------------------------------------------------------

export type SupportContextLine = { id: string; label: string; value: string }

export type SupportContextSnapshot = { context: SupportContextV1; lines: SupportContextLine[] }

export type BuildSupportContextInput = {
  /** The current pathname; a query or hash on it is dropped. */
  pathname: string
  me: { role?: string | null } | null
  activeProject: { id?: string | null } | null
  now?: Date
  userAgent?: string | null
  viewport?: string | null
  recorded?: { errors: SupportRecordedError[]; failedCalls: SupportFailedCall[] }
}

function describeCall(call: SupportFailedCall): string {
  const status = typeof call.status === 'number' ? String(call.status) : call.status
  const id = call.requestId ? ` (request ${call.requestId})` : ''
  return `${call.method} ${call.path}: ${status}${id}`
}

/** The ticket context for the current page, with one removable line per item. */
export function buildSupportContext(input: BuildSupportContextInput): SupportContextSnapshot {
  const path = scrubPath(input.pathname)
  const project = parseProjectPath(path)
  const runKey = parseTestRunKey(path)
  const runCase = parseTestRunCaseKey(path)
  const records: SupportContextV1['records'] = {}
  if (project) records.projectKey = project.projectKey
  if (project && input.activeProject?.id) records.projectId = input.activeProject.id
  if (runKey) records.runKey = runKey
  const caseKey = runCase ? slugToCaseKey(runCase) : parseTestCaseKey(path)
  if (caseKey) records.caseKey = caseKey
  const planKey = parsePlanKey(path)
  if (planKey) records.planKey = planKey

  // The contract's raw `NEXT_PUBLIC_APP_BUILD_VERSION` (null outside the deploy pipeline); the line shows `v<it>`.
  const build = process.env.NEXT_PUBLIC_APP_BUILD_VERSION || null
  const ua = input.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : null)
  const viewport =
    input.viewport ?? (typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : null)
  const recorded = input.recorded ?? getRecordedSupportContext()

  const context: SupportContextV1 = {
    v: 1,
    capturedAt: (input.now ?? new Date()).toISOString(),
    route: { path, module: getModuleFromPathname(path) },
    records,
    build,
    browser: ua ? describeUserAgent(ua) : null,
    viewport,
    role: input.me?.role ?? null,
    errors: recorded.errors.slice(-SUPPORT_RECORDER_MAX),
    failedCalls: recorded.failedCalls.slice(-SUPPORT_RECORDER_MAX),
  }
  return { context, lines: contextLines(context) }
}

/** The labelled lines for a context, in the order the form shows them. */
export function contextLines(context: SupportContextV1): SupportContextLine[] {
  const lines: SupportContextLine[] = []
  if (context.route.path) lines.push({ id: 'route', label: 'Page', value: context.route.path })
  const r = context.records
  if (r.projectKey) lines.push({ id: 'project', label: 'Project', value: r.projectKey })
  if (r.runKey) lines.push({ id: 'run', label: 'Test run', value: r.runKey })
  if (r.caseKey) lines.push({ id: 'case', label: 'Test case', value: r.caseKey })
  if (r.planKey) lines.push({ id: 'plan', label: 'Test plan', value: r.planKey })
  if (context.build) lines.push({ id: 'build', label: 'Testlane version', value: `v${context.build}` })
  if (context.browser) lines.push({ id: 'browser', label: 'Browser', value: context.browser })
  if (context.viewport) lines.push({ id: 'viewport', label: 'Window size', value: context.viewport })
  if (context.role) lines.push({ id: 'role', label: 'Your role', value: context.role })
  context.errors.forEach((e, i) => lines.push({ id: `error-${i}`, label: 'Error', value: e.message }))
  context.failedCalls.forEach((c, i) => lines.push({ id: `call-${i}`, label: 'Failed call', value: describeCall(c) }))
  return lines
}

/** The context without the lines whose ids are in `removed`. */
export function withoutLines(context: SupportContextV1, removed: Iterable<string>): SupportContextV1 {
  const drop = new Set(removed)
  const records = { ...context.records }
  if (drop.has('project')) {
    delete records.projectKey
    delete records.projectId
  }
  if (drop.has('run')) delete records.runKey
  if (drop.has('case')) delete records.caseKey
  if (drop.has('plan')) delete records.planKey
  return {
    ...context,
    route: drop.has('route') ? { path: '', module: null } : { ...context.route },
    records,
    build: drop.has('build') ? null : context.build,
    browser: drop.has('browser') ? null : context.browser,
    viewport: drop.has('viewport') ? null : context.viewport,
    role: drop.has('role') ? null : context.role,
    errors: context.errors.filter((_, i) => !drop.has(`error-${i}`)),
    failedCalls: context.failedCalls.filter((_, i) => !drop.has(`call-${i}`)),
  }
}
