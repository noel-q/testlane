/**
 * Connect (WI-141): who an API key belongs to and which Testiny projects it can see, with case counts. The key is
 * used for this one call and not kept (D1). The route checks the session and the import permission first.
 */

import { logger as defaultLogger } from '../logger'
import { normaliseTestinyAddress } from './allowlist'
import { createTestinyClient, isMissingTotalError, type TestinyClient, type TestinyClientOptions } from './client'
import { TestinyError } from './errors'
import type { TestinyAccountMe, TestinyProject, TestinyTestCaseFolder } from './types'

export { isTestinyEnabled, normaliseTestinyAddress, testinyAllowedHosts } from './allowlist'
export { TestinyError, type TestinyErrorCode } from './errors'

/** Case counts, and step 1's project reads, are read at most this many at a time. */
const COUNT_CONCURRENCY = 4
/** BUG-388: more of the key's own projects than this, and Connect lists them with `omitForbidden` instead. */
const MAX_PERMISSION_PROJECTS = 100

export interface TestinyConnectResult {
  testinyUser: { email: string | null }
  organisation: string | null
  projects: Array<{ id: number; name: string; key: string | null; caseCount: number | null }>
}

type ConnectDeps = Pick<TestinyClientOptions, 'fetchFn' | 'sleep'> & {
  env?: Record<string, string | undefined>
  /** Tests pass a recorder; `info` is optional there (no line then). */
  logger?: Pick<typeof defaultLogger, 'warn'> & Partial<Pick<typeof defaultLogger, 'info'>>
}

/** BUG-388: a value typed in the project field: all digits is a Testiny project ID, anything else its key. */
export function projectFilterFor(value: string): { id: number } | { project_key: string } {
  const trimmed = value.trim()
  return /^\d+$/.test(trimmed) ? { id: Number(trimmed) } : { project_key: trimmed }
}

const usable = (p: TestinyProject | null | undefined): p is TestinyProject & { id: number } =>
  typeof p?.id === 'number' && p.is_archived !== true

type ListStep = 'permissions' | 'listing' | 'project'

function organisationName(tenant: TestinyAccountMe['tenant']): string | null {
  if (typeof tenant === 'string') return tenant || null
  return tenant?.name ?? tenant?.display_name ?? null
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * BUG-386: `account/me` answered, but not as signed in. One log line with `loggedIn` and `isApiKey` only (no email,
 * no tenant), then `TESTINY_AUTH_FAILED` saying so. Connect and Start share it.
 */
export function assertTestinySignedIn(
  me: TestinyAccountMe | null | undefined,
  context: { origin: string; logger?: Pick<typeof defaultLogger, 'warn'> },
): void {
  if (me?.loggedIn === true) return
  const loggedIn = me?.loggedIn
  ;(context.logger ?? defaultLogger).warn('testiny key not signed in', { origin: context.origin, loggedIn, isApiKey: me?.isApiKey })
  throw new TestinyError(
    'TESTINY_AUTH_FAILED',
    `Testiny answered, but says this API key isn't signed in (account/me: loggedIn is ${String(loggedIn)}).`,
  )
}

/** A Testiny project by id; null when Testiny won't show it to this key or has no such row. */
async function readProjectById(client: TestinyClient, id: number): Promise<TestinyProject | null> {
  try {
    const found = await client.find<TestinyProject>('project', { filter: { id }, pagination: { limit: 1 } })
    return (found?.data ?? []).find((p) => p?.id === id) ?? null
  } catch (err) {
    if (err instanceof TestinyError && err.code === 'TESTINY_READ_DENIED') return null
    throw err
  }
}

/**
 * BUG-388: the projects a key can read, in three steps, because Testiny refuses a project-limited key the whole
 * unfiltered listing (`API_ACCESS_DENIED`): (1) the key's own permissions, as Testiny's web app reads them, each project
 * read by id; (2) the listing with `omitForbidden`, which `findAll` pages to Testiny's total; (3) none worked: ask
 * for the project (`TESTINY_PROJECT_REQUIRED`). Archived projects are dropped here rather than by a filter, whose
 * syntax may differ on Server v1.31.
 */
async function listKeyProjects(client: TestinyClient): Promise<{ step: ListStep; projects: TestinyProject[] }> {
  let tenantWide = false
  try {
    const permissions = await client.get<unknown>('permission/me/projects')
    if (Array.isArray(permissions)) {
      const ids = permissions
        .map((entry) => (entry && typeof entry === 'object' ? (entry as { projectId?: unknown }).projectId : undefined))
        .filter((id): id is number => typeof id === 'number' && Number.isInteger(id))
      // projectId 0 is permission on the whole tenant: the listing works for such a key. Never ask for project 0.
      tenantWide = ids.includes(0)
      const distinct = [...new Set(ids.filter((id) => id > 0))]
      if (!tenantWide && distinct.length > 0 && distinct.length <= MAX_PERMISSION_PROJECTS) {
        const read = await mapWithConcurrency(distinct, COUNT_CONCURRENCY, (id) => readProjectById(client, id))
        const kept = read.filter(usable)
        if (kept.length > 0) return { step: 'permissions', projects: kept }
      }
    }
  } catch (err) {
    // A Testiny without the route (404), an answer that isn't the list, or a refusal of it: try the listing.
    const fallThrough =
      err instanceof TestinyError &&
      (err.code === 'TESTINY_UNEXPECTED_RESPONSE' || err.code === 'TESTINY_READ_DENIED' || err.code === 'TESTINY_REQUEST_FAILED')
    if (!fallThrough) throw err
  }

  try {
    const projects: TestinyProject[] = []
    for await (const page of client.findAll<TestinyProject>('project', { omitForbidden: true })) {
      projects.push(...page.items.filter(usable))
    }
    if (projects.length > 0 || tenantWide) return { step: 'listing', projects }
  } catch (err) {
    // A Testiny that ignores the flag refuses the listing; one that sends no total can't be paged safely.
    const fallThrough = err instanceof TestinyError && (err.code === 'TESTINY_READ_DENIED' || isMissingTotalError(err))
    if (!fallThrough) throw err
  }

  throw new TestinyError(
    'TESTINY_PROJECT_REQUIRED',
    "This API key is limited to some Testiny projects, so Testiny won't list them. Enter the Testiny project's key or ID to connect to it.",
  )
}

/** BUG-388: Connect with a project typed in: read just that one, by id or by key. */
async function readTypedProject(client: TestinyClient, value: string): Promise<TestinyProject> {
  const filter = projectFilterFor(value)
  const found = await client.find<TestinyProject>('project', { filter, pagination: { limit: 1 } })
  const wanted = value.trim().toLowerCase()
  const project = (found?.data ?? []).find(
    (p) => usable(p) && ('id' in filter ? p.id === filter.id : (p.project_key ?? '').toLowerCase() === wanted),
  )
  if (!project) {
    throw new TestinyError('TESTINY_PROJECT_NOT_FOUND', `This API key can't see a Testiny project with the key or ID "${value.trim()}".`)
  }
  return project
}

export interface TestinyFolderListResult {
  folders: Array<{ id: number; title: string; parentId: number | null }>
}

/**
 * WI-175 (D5): the Testiny project's folders, for the dialog's Choose folders step. No case counts (one read per
 * folder is too costly at large sizes). A top-level folder's parent is 0 on a self-hosted Testiny Server; a parent outside the project
 * is treated as top level too: both come back `null`. The key is used for this call only, never kept or logged.
 */
export async function listTestinyFolders(
  input: { address: string; apiKey: string; testinyProjectId: number },
  deps: ConnectDeps = {},
): Promise<TestinyFolderListResult> {
  const origin = normaliseTestinyAddress(input.address, deps.env)
  const client = createTestinyClient({ origin, apiKey: input.apiKey, ...deps })
  const me = await client.me()
  assertTestinySignedIn(me, { origin, logger: deps.logger })
  const rows: Array<{ id: number; title: string; parent: unknown }> = []
  for await (const page of client.findAll<TestinyTestCaseFolder>('testcase-folder', { filter: { project_id: input.testinyProjectId } })) {
    for (const folder of page.items) {
      if (typeof folder?.id !== 'number') continue
      const title = (folder.title ?? '').trim().slice(0, 255) || `Testiny folder ${folder.id}`
      rows.push({ id: folder.id, title, parent: folder.testcase_folder_parent_id })
    }
  }
  const ids = new Set(rows.map((r) => r.id))
  return {
    folders: rows.map((r) => ({
      id: r.id,
      title: r.title,
      parentId: typeof r.parent === 'number' && r.parent !== r.id && ids.has(r.parent) ? r.parent : null,
    })),
  }
}

export async function connectTestiny(
  input: { address: string; apiKey: string; project?: string },
  deps: ConnectDeps = {},
): Promise<TestinyConnectResult> {
  const origin = normaliseTestinyAddress(input.address, deps.env)
  const client = createTestinyClient({ origin, apiKey: input.apiKey, ...deps })
  const info = deps.logger ? deps.logger.info?.bind(deps.logger) : defaultLogger.info.bind(defaultLogger)

  const me = await client.me()
  assertTestinySignedIn(me, { origin, logger: deps.logger })

  const listed = input.project?.trim()
    ? { step: 'project' as const, projects: [await readTypedProject(client, input.project)] }
    : await listKeyProjects(client)
  info?.('testiny connect listed projects', { origin, step: listed.step, projects: listed.projects.length })

  const counted = await mapWithConcurrency(listed.projects, COUNT_CONCURRENCY, async (project) => {
    let total: unknown
    try {
      const result = await client.find<unknown>('testcase', {
        filter: { project_id: project.id },
        idOnly: true,
        pagination: { limit: 1 },
        includeTotalCount: true,
      })
      total = result?.meta?.totalCount
    } catch (err) {
      // BUG-388: a count the key may not read shows "Count unavailable" instead of failing Connect.
      if (!(err instanceof TestinyError && err.code === 'TESTINY_READ_DENIED')) throw err
    }
    return {
      id: project.id as number,
      name: project.name ?? `Project ${project.id}`,
      key: project.project_key ?? null,
      caseCount: typeof total === 'number' ? total : null,
    }
  })

  return {
    testinyUser: { email: me.email ?? null },
    organisation: organisationName(me.tenant),
    projects: counted.sort((a, b) => a.name.localeCompare(b.name)),
  }
}
