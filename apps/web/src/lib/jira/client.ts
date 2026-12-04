/**
 * Server-side Jira Cloud REST v3 client.
 * Credentials are passed in per call — this module never reads the config table directly.
 */

import type {
  CreateJiraIssueInput,
  JiraAuth,
  JiraCreatedIssue,
  JiraCredentials,
  JiraErrorCode,
  JiraIssueSummary,
  JiraIssueType,
  JiraProjectSummary,
} from './types'
import { describeFetchFailure, JiraError } from './errors'
import { FRESH_TOKEN_MS, getJiraOAuthAccessToken, getJiraOAuthAccessTokenWithAge } from './oauth'
import { JIRA_PROJECT_KEY_ERROR, jqlString, parseJiraProjectKey } from './jql'

export type { CreateJiraIssueInput, JiraAuth, JiraCreatedIssue, JiraCredentials, JiraAdapter } from './types'
export { JiraError } from './errors'
export { createMockJiraAdapter } from './mock-adapter'
export { createHttpJiraAdapter, resolveJiraAdapter } from './adapter'

export interface JiraConfig extends JiraCredentials {
  projectKey: string
  issueType: string
}

export type FetchFn = typeof fetch

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function basicAuthHeader(auth: Extract<JiraAuth, { kind: 'basic' }>): string {
  const raw = `${auth.email}:${auth.apiToken}`
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
}

async function readJiraErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as {
      errorMessages?: string[]
      errors?: Record<string, string>
      message?: string
    }
    const parts: string[] = []
    if (body.errorMessages?.length) parts.push(...body.errorMessages)
    if (body.errors) {
      for (const [k, v] of Object.entries(body.errors)) parts.push(`${k}: ${v}`)
    }
    if (body.message) parts.push(body.message)
    if (parts.length) return parts.join('; ')
  } catch {
    // ignore parse errors
  }
  return res.statusText || `HTTP ${res.status}`
}

function mapStatusToCode(status: number): JiraErrorCode {
  if (status === 401) return 'JIRA_AUTH_FAILED'
  if (status === 403) return 'JIRA_FORBIDDEN'
  if (status === 404) return 'JIRA_NOT_FOUND'
  return 'JIRA_CONNECTION_FAILED'
}

/**
 * BUG-384: the language Testlane asks Jira to answer in. Without it Node's fetch sends `Accept-Language: *`, and a service
 * account with no fixed language gets status, type and priority names (and errors) in a language Jira picks (Chinese
 * on Dev). One constant, so a later per-site language changes one place.
 */
export const JIRA_ACCEPT_LANGUAGE = 'en'

/**
 * Every Jira REST call. Basic auth sends email + API token; OAuth sends a bearer token from the
 * service-account cache and, on a 401, refreshes it and retries once (WI-75), unless the token is
 * under a minute old: then the 401 isn't an expiry (a wrong Cloud ID, a missing scope) and is
 * returned as is (WI-75/FU-1). The request's headers never reach an error message.
 */
export async function jiraFetch(
  credentials: JiraCredentials,
  path: string,
  init?: RequestInit,
  fetchFn: FetchFn = fetch,
): Promise<Response> {
  const base = trimSlash(credentials.apiBaseUrl)
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`
  const send = async (authorization: string): Promise<Response> => {
    try {
      return await fetchFn(url, {
        ...init,
        headers: {
          Accept: 'application/json',
          'Accept-Language': JIRA_ACCEPT_LANGUAGE,
          'Content-Type': 'application/json',
          Authorization: authorization,
          ...(init?.headers ?? {}),
        },
      })
    } catch (err) {
      throw new JiraError(
        `Could not reach Jira at ${base}: ${describeFetchFailure(err)}. Check the Cloud URL and that this Testlane process can make outbound HTTPS requests.`,
        'JIRA_CONNECTION_FAILED',
      )
    }
  }

  const auth = credentials.auth
  if (auth.kind === 'basic') return send(basicAuthHeader(auth))

  const { token, issuedAt } = await getJiraOAuthAccessTokenWithAge(auth, fetchFn)
  const res = await send(`Bearer ${token}`)
  if (res.status !== 401) return res
  if (Date.now() - issuedAt < FRESH_TOKEN_MS) return res
  await res.body?.cancel()
  const fresh = await getJiraOAuthAccessToken(auth, fetchFn, { forceRefresh: true })
  return send(`Bearer ${fresh}`)
}

/**
 * SN-06: one line as ADF text nodes, each `http://` or `https://` run its own node with a link mark (so Jira shows a
 * link), the text around it plain. Trailing `.`, `,`, `)` and `;` stay outside the link. Never an empty text node.
 */
function lineToAdfText(line: string): Array<Record<string, unknown>> {
  const nodes: Array<Record<string, unknown>> = []
  const urlPattern = /https?:\/\/\S+/g
  let last = 0
  for (const match of line.matchAll(urlPattern)) {
    let url = match[0]
    while (/[.,);]$/.test(url)) url = url.slice(0, -1)
    const start = match.index ?? 0
    if (start > last) nodes.push({ type: 'text', text: line.slice(last, start) })
    nodes.push({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] })
    last = start + url.length
  }
  if (last < line.length) nodes.push({ type: 'text', text: line.slice(last) })
  return nodes
}

/** Plain text → minimal Atlassian Document Format (Jira Cloud v3). */
export function plainTextToAdf(text: string): Record<string, unknown> {
  const paragraphs = text.split(/\r?\n/).map((line) => ({
    type: 'paragraph',
    content: line.length > 0 ? lineToAdfText(line) : [],
  }))

  return {
    type: 'doc',
    version: 1,
    content: paragraphs.length > 0 ? paragraphs : [{ type: 'paragraph', content: [] }],
  }
}

export async function testJiraConnection(
  credentials: JiraCredentials,
  fetchFn: FetchFn = fetch,
): Promise<{ displayName: string; accountId: string }> {
  const res = await jiraFetch(credentials, '/rest/api/3/myself', undefined, fetchFn)
  if (!res.ok) {
    const detail = await readJiraErrorMessage(res)
    throw new JiraError(
      `Jira connection test failed: ${detail}`,
      mapStatusToCode(res.status),
      res.status,
    )
  }
  const body = (await res.json()) as { displayName?: string; accountId?: string }

  // Signed in is not enough: a credential without read:jira-work should fail here, not on the
  // first search (WI-75).
  const read = await jiraFetch(credentials, '/rest/api/3/project/search?maxResults=1', undefined, fetchFn)
  if (!read.ok) {
    const detail = await readJiraErrorMessage(read)
    throw new JiraError(
      `Jira connection test: signed in, but reading projects failed: ${detail}`,
      mapStatusToCode(read.status),
      read.status,
    )
  }

  return {
    displayName:
      body.displayName ?? (credentials.auth.kind === 'basic' ? credentials.auth.email : 'service account'),
    accountId: body.accountId ?? '',
  }
}

export async function listJiraProjects(
  credentials: JiraCredentials,
  fetchFn: FetchFn = fetch,
): Promise<JiraProjectSummary[]> {
  const projects: JiraProjectSummary[] = []
  let startAt = 0
  const maxResults = 50

  for (;;) {
    const res = await jiraFetch(
      credentials,
      `/rest/api/3/project/search?startAt=${startAt}&maxResults=${maxResults}`,
      undefined,
      fetchFn,
    )
    if (!res.ok) {
      const detail = await readJiraErrorMessage(res)
      throw new JiraError(
        `Jira list projects failed: ${detail}`,
        'JIRA_PROJECTS_FAILED',
        res.status,
      )
    }
    const body = (await res.json()) as {
      values?: Array<{ id: string; key: string; name: string }>
      isLast?: boolean
    }
    for (const p of body.values ?? []) {
      projects.push({ id: p.id, key: p.key, name: p.name })
    }
    if (body.isLast || !body.values?.length) break
    startAt += body.values.length
  }

  return projects
}

/**
 * BUG-385: the issue types a Jira project can create, from Jira Cloud's paged create metadata (the replacement for the
 * deprecated `createmeta?projectKeys=…&expand=projects.issuetypes`). Every page is read; Jira's order is kept.
 */
export async function listJiraIssueTypes(
  credentials: JiraCredentials,
  projectKey: string,
  fetchFn: FetchFn = fetch,
): Promise<JiraIssueType[]> {
  const types: JiraIssueType[] = []
  const maxResults = 50
  let startAt = 0
  for (;;) {
    const res = await jiraFetch(
      credentials,
      `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?startAt=${startAt}&maxResults=${maxResults}`,
      undefined,
      fetchFn,
    )
    if (!res.ok) {
      const detail = await readJiraErrorMessage(res)
      throw new JiraError(
        `Jira list issue types failed: ${detail}`,
        'JIRA_ISSUE_TYPES_FAILED',
        res.status,
      )
    }
    type RawType = { id: string | number; name: string; subtask?: boolean; hierarchyLevel?: number }
    const body = (await res.json()) as { issueTypes?: RawType[]; values?: RawType[]; total?: number }
    // Jira's docs name the list `issueTypes`; `values` is the shape of its other paged answers.
    const page = body.issueTypes ?? body.values ?? []
    for (const t of page) {
      types.push({
        id: String(t.id),
        name: t.name,
        ...(typeof t.subtask === 'boolean' ? { subtask: t.subtask } : {}),
        ...(typeof t.hierarchyLevel === 'number' ? { hierarchyLevel: t.hierarchyLevel } : {}),
      })
    }
    startAt += page.length
    if (page.length === 0) break
    if (typeof body.total === 'number' ? startAt >= body.total : page.length < maxResults) break
  }
  return types
}

/** BUG-385: the types Testlane's one-step Create offers: standard ones only (no sub-tasks, no epics), in Jira's order. */
export function offeredIssueTypes(types: JiraIssueType[]): JiraIssueType[] {
  return types.filter((t) => t.subtask !== true && (t.hierarchyLevel === undefined || t.hierarchyLevel === 0))
}

const JIRA_SEARCH_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'priority',
  'assignee',
  'updated',
  'description',
] as const

type JiraAdfNode = {
  type?: string
  text?: string
  content?: JiraAdfNode[]
}

function adfToPlainText(node: unknown): string {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (typeof node !== 'object') return ''
  const n = node as JiraAdfNode
  if (n.text) return n.text
  // BUG-518: inline containers join their pieces on one line; every other block puts its children on their own lines.
  if (n.type === 'hardBreak') return '\n'
  const parts = (n.content ?? []).map(adfToPlainText)
  const glue = n.type === 'paragraph' || n.type === 'heading' ? '' : '\n'
  return parts.join(glue)
}

type JiraSearchIssue = {
  id: string
  key: string
  fields?: {
    summary?: string
    status?: { name?: string; statusCategory?: { key?: string } }
    issuetype?: { name?: string; hierarchyLevel?: number }
    priority?: { name?: string }
    assignee?: { displayName?: string }
    updated?: string
    description?: unknown
  }
}

async function searchJiraJql(
  credentials: JiraCredentials,
  jql: string,
  maxResults: number,
  fetchFn: FetchFn,
): Promise<JiraSearchIssue[]> {
  const res = await jiraFetch(
    credentials,
    '/rest/api/3/search/jql',
    {
      method: 'POST',
      body: JSON.stringify({
        jql,
        maxResults,
        fields: [...JIRA_SEARCH_FIELDS],
      }),
    },
    fetchFn,
  )
  if (!res.ok) {
    const detail = await readJiraErrorMessage(res)
    throw new JiraError(`Jira search failed: ${detail}`, 'JIRA_SEARCH_FAILED', res.status)
  }
  const body = (await res.json()) as { issues?: JiraSearchIssue[] }
  return body.issues ?? []
}

export async function searchJiraIssues(
  credentials: JiraCredentials,
  projectKey: string,
  term: string,
  maxResults = 20,
  fetchFn: FetchFn = fetch,
): Promise<JiraIssueSummary[]> {
  // N-BUG-36: validate here too, so a caller that skips the route check can't put JQL into the key.
  const key = parseJiraProjectKey(projectKey)
  if (!key) throw new JiraError(JIRA_PROJECT_KEY_ERROR, 'VALIDATION_ERROR', 400)
  const trimmed = term.trim()
  const jql =
    trimmed.length > 0
      ? `project = ${jqlString(key)} AND summary ~ ${jqlString(`${trimmed}*`)} ORDER BY updated DESC`
      : `project = ${jqlString(key)} ORDER BY updated DESC`
  return mapSearchIssues(credentials, await searchJiraJql(credentials, jql, maxResults, fetchFn))
}

/** Standard Jira issue key (`PROJ-123`). Rejects anything else so it cannot enter JQL. */
const JIRA_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/i
const JQL_KEY_CHUNK = 50

function mapSearchIssues(
  credentials: JiraCredentials,
  issues: JiraSearchIssue[],
): JiraIssueSummary[] {
  const base = trimSlash(credentials.siteUrl)
  return issues.map((issue) => ({
    id: issue.id,
    key: issue.key,
    summary: issue.fields?.summary ?? issue.key,
    status: issue.fields?.status?.name ?? '',
    browseUrl: `${base}/browse/${issue.key}`,
    issueType: issue.fields?.issuetype?.name,
    statusCategory: issue.fields?.status?.statusCategory?.key || undefined,
    issueTypeLevel: typeof issue.fields?.issuetype?.hierarchyLevel === 'number' ? issue.fields.issuetype.hierarchyLevel : undefined,
    priority: issue.fields?.priority?.name,
    assignee: issue.fields?.assignee?.displayName,
    updated: issue.fields?.updated,
    description: adfToPlainText(issue.fields?.description).trim() || undefined,
  }))
}

/**
 * Batched list hydration (VF-33k). Jira Cloud search is used instead of N
 * getIssue calls. Missing keys are omitted. Chunks at 50 to stay inside JQL
 * length / maxResults comfort.
 */
export async function getJiraIssuesByKeys(
  credentials: JiraCredentials,
  issueKeys: string[],
  fetchFn: FetchFn = fetch,
): Promise<JiraIssueSummary[]> {
  const cleaned = [...new Set(issueKeys.map((k) => k.trim()).filter((k) => JIRA_ISSUE_KEY_RE.test(k)))]
  if (cleaned.length === 0) return []

  const out: JiraIssueSummary[] = []
  for (let i = 0; i < cleaned.length; i += JQL_KEY_CHUNK) {
    const chunk = cleaned.slice(i, i + JQL_KEY_CHUNK)
    const jql = `key in (${chunk.map((k) => jqlString(k)).join(',')})`
    try {
      out.push(
        ...mapSearchIssues(
          credentials,
          await searchJiraJql(credentials, jql, chunk.length, fetchFn),
        ),
      )
    } catch (err) {
      if (err instanceof JiraError) {
        throw new JiraError(`Jira key lookup failed: ${err.message.replace(/^Jira search failed: /, '')}`, err.code, err.status)
      }
      throw err
    }
  }
  return out
}

export async function getJiraIssue(
  credentials: JiraCredentials,
  issueKey: string,
  fetchFn: FetchFn = fetch,
): Promise<JiraIssueSummary> {
  const res = await jiraFetch(
    credentials,
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,status,issuetype,priority,assignee,updated,description`,
    undefined,
    fetchFn,
  )
  if (!res.ok) {
    const detail = await readJiraErrorMessage(res)
    throw new JiraError(`Jira get issue failed: ${detail}`, mapStatusToCode(res.status), res.status)
  }
  const body = (await res.json()) as JiraSearchIssue & { id: string; key: string }
  const [mapped] = mapSearchIssues(credentials, [body])
  return mapped!
}

export async function lookupJiraAccountIdByEmail(
  credentials: JiraCredentials,
  email: string,
  fetchFn: FetchFn = fetch,
): Promise<string | null> {
  const q = encodeURIComponent(email.trim())
  const res = await jiraFetch(
    credentials,
    `/rest/api/3/user/search?query=${q}&maxResults=5`,
    undefined,
    fetchFn,
  )
  if (!res.ok) {
    const detail = await readJiraErrorMessage(res)
    throw new JiraError(
      `Jira assignee lookup failed: ${detail}`,
      'JIRA_ASSIGNEE_LOOKUP_FAILED',
      res.status,
    )
  }

  const users = (await res.json()) as Array<{
    accountId?: string
    emailAddress?: string
    active?: boolean
  }>
  const exact = users.find(
    (u) => u.emailAddress?.toLowerCase() === email.trim().toLowerCase() && u.accountId,
  )
  if (exact?.accountId) return exact.accountId
  const first = users.find((u) => u.accountId && u.active !== false)
  return first?.accountId ?? null
}

/** Parse JIRA_DUE_DAYS (default 7). Invalid / negative values fall back to 7. */
export function getJiraDueDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.JIRA_DUE_DAYS?.trim()
  if (!raw) return 7
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 0) return 7
  return n
}

/** YYYY-MM-DD in local calendar (Jira REST due date format). */
export function formatJiraDueDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Resolve due date for create: explicit input, else today + JIRA_DUE_DAYS. */
export function resolveJiraDueDate(
  inputDueDate: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const trimmed = inputDueDate?.trim()
  if (trimmed && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  const days = getJiraDueDays(env)
  const due = new Date()
  due.setHours(0, 0, 0, 0)
  due.setDate(due.getDate() + days)
  return formatJiraDueDate(due)
}

export async function createJiraIssueWithCredentials(
  credentials: JiraCredentials,
  input: CreateJiraIssueInput,
  fetchFn: FetchFn = fetch,
): Promise<JiraCreatedIssue> {
  let assigneeAccountId = input.assigneeAccountId?.trim() || undefined
  if (!assigneeAccountId && input.assigneeEmail?.trim()) {
    assigneeAccountId =
      (await lookupJiraAccountIdByEmail(credentials, input.assigneeEmail.trim(), fetchFn)) ??
      undefined
  }

  const fields: Record<string, unknown> = {
    project: { key: input.projectKey },
    summary: input.summary.trim(),
    // BUG-385: by id when the form sent one (a project whose types aren't named Bug, Story or Task); else by name.
    issuetype: input.issueTypeId ? { id: input.issueTypeId } : { name: input.issueType },
    // Required by some Jira projects (field config); always send YYYY-MM-DD.
    duedate: resolveJiraDueDate(input.dueDate),
  }

  if (input.description?.trim()) {
    fields.description = plainTextToAdf(input.description.trim())
  }

  if (assigneeAccountId) {
    fields.assignee = { id: assigneeAccountId }
  }

  if (input.labels?.length) {
    fields.labels = input.labels
  }

  const res = await jiraFetch(
    credentials,
    '/rest/api/3/issue',
    {
      method: 'POST',
      body: JSON.stringify({ fields }),
    },
    fetchFn,
  )

  if (!res.ok) {
    const detail = await readJiraErrorMessage(res)
    throw new JiraError(`Jira create issue failed: ${detail}`, 'JIRA_CREATE_FAILED', res.status)
  }

  const created = (await res.json()) as { id: string; key: string; self: string }
  const base = trimSlash(credentials.siteUrl)
  return {
    id: created.id,
    key: created.key,
    self: created.self,
    browseUrl: `${base}/browse/${created.key}`,
  }
}

// ---------------------------------------------------------------------------
// Legacy env-var helpers (off-plan MVP stopgap — superseded by config table)
// ---------------------------------------------------------------------------

/** Read Jira settings from process env. Returns null when base URL is unset. */
export function getJiraConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): JiraConfig | null {
  const baseUrlRaw = env.JIRA_BASE_URL?.trim()
  if (!baseUrlRaw) return null

  const email = env.JIRA_EMAIL?.trim()
  const apiToken = env.JIRA_API_TOKEN?.trim()
  const projectKey = env.JIRA_PROJECT_KEY?.trim()
  const issueType = env.JIRA_ISSUE_TYPE?.trim() || 'Bug'

  if (!email || !apiToken || !projectKey) {
    throw new JiraError(
      'JIRA_BASE_URL is set but JIRA_EMAIL, JIRA_API_TOKEN, and/or JIRA_PROJECT_KEY are missing.',
      'JIRA_NOT_CONFIGURED',
    )
  }

  const siteUrl = trimSlash(baseUrlRaw)
  return {
    siteUrl,
    apiBaseUrl: siteUrl,
    auth: { kind: 'basic', email, apiToken },
    projectKey,
    issueType,
  }
}

export function isJiraConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return getJiraConfigFromEnv(env) !== null
  } catch {
    return false
  }
}

/** Non-secret status payload for admin UI (env stopgap). */
export function getJiraPublicStatus(env: NodeJS.ProcessEnv = process.env): {
  configured: boolean
  baseUrl: string | null
  projectKey: string | null
  issueType: string | null
  emailConfigured: boolean
  tokenConfigured: boolean
} {
  const baseUrl = env.JIRA_BASE_URL?.trim() ? trimSlash(env.JIRA_BASE_URL.trim()) : null
  const emailConfigured = Boolean(env.JIRA_EMAIL?.trim())
  const tokenConfigured = Boolean(env.JIRA_API_TOKEN?.trim())
  const projectKey = env.JIRA_PROJECT_KEY?.trim() || null
  const issueType = env.JIRA_ISSUE_TYPE?.trim() || (baseUrl ? 'Bug' : null)

  let configured = false
  try {
    configured = getJiraConfigFromEnv(env) !== null
  } catch {
    configured = false
  }

  return {
    configured,
    baseUrl,
    projectKey,
    issueType,
    emailConfigured,
    tokenConfigured,
  }
}

/** @deprecated Prefer createJiraIssueWithCredentials — env-only MVP path. */
export async function lookupJiraAccountIdByEmailFromEnv(
  email: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const config = getJiraConfigFromEnv(env)
  if (!config) {
    throw new JiraError(
      'Jira is not configured (set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PROJECT_KEY).',
      'JIRA_NOT_CONFIGURED',
    )
  }
  return lookupJiraAccountIdByEmail(config, email)
}

/** @deprecated Prefer createJiraIssueWithCredentials — env-only MVP path. */
export async function createJiraIssue(
  input: Omit<CreateJiraIssueInput, 'projectKey' | 'issueType'> & {
    assigneeAccountId?: string
    assigneeEmail?: string
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<JiraCreatedIssue> {
  const config = getJiraConfigFromEnv(env)
  if (!config) {
    throw new JiraError(
      'Jira is not configured (set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PROJECT_KEY).',
      'JIRA_NOT_CONFIGURED',
    )
  }
  return createJiraIssueWithCredentials(
    config,
    {
      projectKey: config.projectKey,
      issueType: config.issueType,
      summary: input.summary,
      description: input.description,
      assigneeAccountId: input.assigneeAccountId,
      assigneeEmail: input.assigneeEmail,
      labels: input.labels,
    },
    fetch,
  )
}
