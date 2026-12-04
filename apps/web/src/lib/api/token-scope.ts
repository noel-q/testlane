/**
 * WI-188 (API keys carry an access level, read, write or run results, and can be limited to projects):
 * the one check, by method and path, of what a request made with an API key may call. `resolveSessionActor`
 * runs it on the bearer branch right after the key resolves (and after WI-189's rate limit), so a refused
 * call does no service work and no route file changes.
 *
 * - `write`: everything the key's user may do (keys made before WI-188).
 * - `read`: GET and HEAD only.
 * - `results` (CI): only public routes marked `results` in `public-api-routes.json`; on those, a run PATCH may only
 *   close the run and an attachment may only go on a run result (WI-192, body checks the routes make below).
 * - project-limited, any level: also only `GET /api/me`, `GET /api/projects`, `GET /api/bulk-jobs/:jobId`
 *   and paths under `/api/projects/:projectId`, `/api/runs` and `/api/attachments`. Which projects it
 *   reaches is the RBAC layer's job (`request-scope.ts`); a `:projectId` in the path outside the list is
 *   also refused here, with the usual no-access answer, because org-admin routes under a project
 *   (archive, restore, delete) read the org role, not the project access functions. D1 (limited keys
 *   can't clone; Riley, 2026-11-12): `POST /api/projects/:projectId/clone` makes a new project, so a
 *   limited key gets TOKEN_SCOPE there even for one of its own projects.
 *
 * Paths go through `normalizeApiPath` first: under the `/api/v1` rewrite `request.url` keeps `/api/v1/…`.
 */
import { InsufficientPermissionsError } from '@testlane/db/rbac/assert-min-role'
import { matchPublicRoute, normalizeApiPath, PUBLIC_API_ID_PATTERN } from './public-api-routes'

export type TokenAccess = 'write' | 'read' | 'results'

export type TokenScope = {
  access: TokenAccess
  projectLimited: boolean
  /** The limited key's projects; ignored when `projectLimited` is false. */
  projectIds?: readonly string[] | null
}

/** A request made with an API key went beyond the key's access level or project limit (403 TOKEN_SCOPE). */
export class TokenScopeError extends Error {
  readonly code = 'TOKEN_SCOPE'
  constructor(message: string) {
    super(message)
    this.name = 'TokenScopeError'
  }
}

export const TOKEN_SCOPE_MESSAGES = {
  read: 'This API key is read only.',
  results: 'This API key can only upload runs and results.',
  resultsRunChange: 'This API key can only close a run, not change it otherwise.',
  resultsAttachment: 'This API key can only attach files to run results.',
  projects: "This API key is limited to some projects and can't use this endpoint.",
  testinyCreatesFields:
    "This API key is limited to some projects and can't create fields. Send createFields false and map each field to an existing one or skip it.",
  importCreatesFields: "This API key is limited to some projects and can't create fields. Leave createMissingFields off.",
  importSessionCreatesFields:
    "This API key is limited to some projects and can't create fields. Leave newCustomFields and optionAdditions out: use only the fields and options the project already has.",
  importBatchCreatesFields:
    "This API key is limited to some projects and can't create fields. Leave newCustomFields out: use only the fields the project already has.",
} as const

const ID = PUBLIC_API_ID_PATTERN
const PROJECT_PATH = new RegExp(`^/api/projects/(${ID})(?:/|$)`)
const BULK_JOB_PATH = new RegExp(`^/api/bulk-jobs/${ID}$`)
/** D1: cloning makes a project outside any key's list, so a limited key can't. */
const CLONE_PATH = new RegExp(`^/api/projects/${ID}/clone$`)

/** The project id a path names (`/api/projects/:projectId…`), or null. */
export function pathProjectId(pathname: string): string | null {
  return PROJECT_PATH.exec(normalizeApiPath(pathname))?.[1] ?? null
}

function projectLimitedPathAllowed(method: string, path: string): boolean {
  if (method === 'GET' && (path === '/api/me' || path === '/api/projects' || BULK_JOB_PATH.test(path))) return true
  if (method === 'POST' && CLONE_PATH.test(path)) return false
  if (PROJECT_PATH.test(path)) return true
  for (const prefix of ['/api/runs', '/api/attachments']) {
    if (path === prefix || path.startsWith(prefix + '/')) return true
  }
  return false
}

/** Why the key may not make this call, or null when it may. */
export function tokenScopeRefusal(scope: TokenScope, method: string, pathname: string): string | null {
  const path = normalizeApiPath(pathname)
  const verb = method.toUpperCase()
  if (scope.access === 'read' && verb !== 'GET' && verb !== 'HEAD') return TOKEN_SCOPE_MESSAGES.read
  if (scope.access === 'results' && matchPublicRoute(verb, path)?.results !== true) return TOKEN_SCOPE_MESSAGES.results
  if (scope.projectLimited && !projectLimitedPathAllowed(verb, path)) return TOKEN_SCOPE_MESSAGES.projects
  return null
}

/**
 * Throws `TokenScopeError` when the key may not make this call; for a project-limited key, a path naming
 * a project outside its list throws the usual no-access error (403 INSUFFICIENT_PERMISSIONS), the same
 * answer for a project that exists and one that doesn't.
 */
export function assertTokenScopeAllows(scope: TokenScope, method: string, pathname: string): void {
  const refusal = tokenScopeRefusal(scope, method, pathname)
  if (refusal) throw new TokenScopeError(refusal)
  if (scope.projectLimited) {
    const projectId = pathProjectId(pathname)
    if (projectId && !(scope.projectIds ?? []).includes(projectId)) {
      throw new InsufficientPermissionsError('You do not have access to this project.')
    }
  }
}

/**
 * WI-188 rider (Riley, 2026-11-13, D1-D2): custom fields belong to the organisation, so a field an import creates shows
 * in every project, outside a project-limited key's list. The path check above can't see a body, so the two importing
 * routes ask here after the body parses and before any service call: a limited key whose body would create a field gets
 * 403 TOKEN_SCOPE and nothing is queued or written. No silent fallback: the Testiny start creates fields unless sent
 * `createFields: false`, so a limited key must send that. Unlimited keys and browser sessions (no `tokenAccess`) pass.
 */
export function assertTokenMayCreateFields(
  tokenAccess: { projectIds?: readonly string[] | null } | undefined,
  wouldCreateFields: boolean,
  message: string,
): void {
  if (wouldCreateFields && tokenAccess?.projectIds) throw new TokenScopeError(message)
}

/**
 * WI-192 (D1, Riley 2026-11-14): a Run results key may only close a run through `PATCH /api/runs/:runId`. The path
 * check above can't see a body, so the route asks here after the body parses and before `updateRun`: the parsed body
 * may hold `projectId` and `status: 'sealed'` and nothing else (a field sent as `null`, such as `milestoneId: null`, is a
 * change). Anything else is 403 TOKEN_SCOPE and the run is untouched. Full and Read only keys and browser sessions
 * (no `tokenAccess`) pass.
 */
export function assertResultsKeyMayPatchRun(
  tokenAccess: { access: TokenAccess } | undefined,
  body: Record<string, unknown>,
): void {
  if (tokenAccess?.access !== 'results') return
  const onlyCloses =
    body.status === 'sealed' &&
    Object.entries(body).every(([key, value]) => key === 'projectId' || key === 'status' || value === undefined)
  if (!onlyCloses) throw new TokenScopeError(TOKEN_SCOPE_MESSAGES.resultsRunChange)
}

/**
 * WI-192 (Riley, 2026-11-15): a Run results key's close may not take a run out of Archive. `PATCH status: 'sealed'`
 * on an archived run is Unarchive (`run.unarchived`), so the route asks here with the run's current status, after
 * the permission check and before anything is written. Other keys and browser sessions pass.
 */
export function assertResultsKeyMayCloseRun(
  tokenAccess: { access: TokenAccess } | undefined,
  currentStatus: 'active' | 'sealed' | 'archived',
): void {
  if (tokenAccess?.access === 'results' && currentStatus === 'archived') {
    throw new TokenScopeError(TOKEN_SCOPE_MESSAGES.resultsRunChange)
  }
}

/** WI-192 (D2): the owners a Run results key may attach files to: run results only. */
export const RESULTS_KEY_ATTACHMENT_TYPES: readonly string[] = ['test_run_case', 'run_step_result']

/**
 * WI-192 (D2): a Run results key attaches files only to run results, not to test cases or defects. The attachment
 * routes ask here after the body parses and before any service call (the path check can't see a body). Other keys
 * and browser sessions pass.
 */
export function assertResultsKeyMayAttachTo(tokenAccess: { access: TokenAccess } | undefined, entityType: string): void {
  if (tokenAccess?.access === 'results' && !RESULTS_KEY_ATTACHMENT_TYPES.includes(entityType)) {
    throw new TokenScopeError(TOKEN_SCOPE_MESSAGES.resultsAttachment)
  }
}

/**
 * BUG-469: users belong to the organisation, as fields do, so a Testiny import a project-limited key starts makes none.
 * Skipped with a report warning rather than refused (D1, Riley 2026-11-14): the start can't know which people the cases
 * name until the job reads them. "Limited" as `assertTokenMayCreateFields` reads it: `projectIds` set, an empty list
 * included. Unlimited keys and browser sessions (no `tokenAccess`) may.
 */
export function tokenMayCreateUsers(tokenAccess: { projectIds?: readonly string[] | null } | undefined): boolean {
  return !tokenAccess?.projectIds
}

/**
 * BUG-555: the two CSV import routes (`cases/import/session` and `cases/import`) change the organisation's fields when
 * the body names a new field (`newCustomFields`, even one reusing an existing organisation field, which assigns it and
 * appends its staged options) or adds options to one (`optionAdditions`: the option list is the organisation's, shown
 * in every project the field is on, so adding to it counts as creating; release-0.11-fixes task-01 D2). True when
 * either array has an item; an absent or empty array creates nothing.
 */
export function csvImportCreatesFields(body: { newCustomFields?: unknown[]; optionAdditions?: unknown[] }): boolean {
  return (body.newCustomFields?.length ?? 0) > 0 || (body.optionAdditions?.length ?? 0) > 0
}

/**
 * BUG-570: a field's option list is the organisation's, so adding to it counts as creating (BUG-555, release-0.11-fixes
 * task-01 D2). The Testiny start can't refuse it, since the values aren't known until the job reads the cases, so the job a
 * project-limited key starts adds no options: a value not already listed is left off its cases, with a report warning
 * each. The same reading as `tokenMayCreateUsers`: `projectIds` set, an empty list included, is limited. Unlimited keys
 * and browser sessions (no `tokenAccess`) may.
 */
export function tokenMayAddFieldOptions(tokenAccess: { projectIds?: readonly string[] | null } | undefined): boolean {
  return !tokenAccess?.projectIds
}

/** The Testiny start creates fields unless `createFields` is false, and also for any `create` choice in the mapping. */
export function testinyStartCreatesFields(options: {
  createFields?: boolean
  fieldMapping?: Record<string, { action: string }>
} | undefined): boolean {
  if (options?.createFields !== false) return true
  return Object.values(options.fieldMapping ?? {}).some((choice) => choice.action === 'create')
}
