/**
 * WI-209: `pnpm api:v1-check` calls a running Testlane's /api/v1 with an API key and checks every answer's status and body
 * against docs/product/openapi-v1.yaml. One row per call; exit 0 when every row passed or was Skipped, 1 otherwise,
 * 2 when it isn't configured.
 *
 * Read mode (the default): GETs only, in the one configured project. Write mode (`--write`): the CI upload flow as a Run
 * results key does it, on a local or lane build only; any other host gets GETs only, whatever the flags. Every call goes
 * through check-guard.ts's one request function, which refuses a non-GET to a non-local host before it is sent.
 *
 * Configuration: TESTLANE_API_BASE_URL (ending /api/v1), TESTLANE_API_KEY, TESTLANE_API_PROJECT_ID, optional TESTLANE_API_READ_KEY,
 * from the environment or the git-ignored .env.api-check.local at the repo root (the environment wins). Keys are
 * printed only as their 12-character prefix; a response body is never printed or saved.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseEnv } from 'dotenv'
import { parse as parseYaml } from 'yaml'
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { WriteRefusedError, createGuardedRequest, isLocalHost } from '../src/lib/api/openapi/check-guard'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const ENV_FILE = resolve(repoRoot, '.env.api-check.local')
const DEFAULT_SPEC = resolve(repoRoot, 'docs/product/openapi-v1.yaml')
/** What the UI shows of a key (`API_TOKEN_DISPLAY_LENGTH`, packages/db/src/auth/api-token.ts). */
const KEY_PREFIX_LENGTH = 12
const SOURCE = 'api-v1-check'
const POLL_LIMIT_MS = 120_000
const POLL_EVERY_MS = 3_000

// --- configuration -----------------------------------------------------------------------------------------------

interface Config {
  baseUrl: string
  key: string
  projectId: string
  readKey?: string
  write: boolean
  report?: string
  spec: string
}

function usage(missing: string[]): never {
  console.error(
    [
      `api:v1-check is not configured${missing.length > 0 ? `: set ${missing.join(', ')}` : ''}.`,
      '',
      'Set these in the environment, or in .env.api-check.local at the repo root (git-ignored):',
      '  TESTLANE_API_BASE_URL    the API, ending in /api/v1 (for example http://localhost:3002/api/v1)',
      '  TESTLANE_API_KEY         the API key the calls use (rly_…)',
      '  TESTLANE_API_PROJECT_ID  the one project it reads (and, with --write, writes)',
      '  TESTLANE_API_READ_KEY    optional: a Read only key, for write mode\'s 403 TOKEN_SCOPE check',
      '',
      'Flags: --write (local or lane builds only), --report <path> (the rows as JSON), --spec <path> (another copy of the spec).',
    ].join('\n'),
  )
  process.exit(2)
}

function loadConfig(argv: string[]): Config {
  let write = false
  let report: string | undefined
  let spec = DEFAULT_SPEC
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--write') write = true
    else if (arg === '--report' || arg === '--spec') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        console.error(`${arg} needs a path.`)
        process.exit(2)
      }
      if (arg === '--report') report = resolve(process.cwd(), value)
      else spec = resolve(process.cwd(), value)
      i += 1
    } else {
      console.error(`Unknown argument ${arg}. Flags: --write, --report <path>, --spec <path>.`)
      process.exit(2)
    }
  }
  const file = existsSync(ENV_FILE) ? parseEnv(readFileSync(ENV_FILE)) : {}
  const get = (name: string): string | undefined => process.env[name]?.trim() || file[name]?.trim() || undefined
  const baseUrl = get('TESTLANE_API_BASE_URL')?.replace(/\/+$/, '')
  const key = get('TESTLANE_API_KEY')
  const projectId = get('TESTLANE_API_PROJECT_ID')
  const missing = [
    ...(baseUrl ? [] : ['TESTLANE_API_BASE_URL']),
    ...(key ? [] : ['TESTLANE_API_KEY']),
    ...(projectId ? [] : ['TESTLANE_API_PROJECT_ID']),
  ]
  if (missing.length > 0) usage(missing)
  if (!/^https?:\/\/[^/]+\/api\/v1$/.test(baseUrl!)) {
    console.error('TESTLANE_API_BASE_URL must be the API itself, ending in /api/v1 (for example http://localhost:3002/api/v1).')
    process.exit(2)
  }
  if (!existsSync(spec)) {
    console.error(`The spec ${spec} doesn't exist.`)
    process.exit(2)
  }
  return { baseUrl: baseUrl!, key: key!, projectId: projectId!, readKey: get('TESTLANE_API_READ_KEY'), write, report, spec }
}

const keyPrefix = (key: string): string => `${key.slice(0, KEY_PREFIX_LENGTH)}…`

/** Every 26-character id in a path or query, cut to its first 6 characters. */
const shortIds = (text: string): string => text.replace(/(?<![0-9A-Za-z])[0-9A-Za-z]{26}(?![0-9A-Za-z])/g, (id) => `${id.slice(0, 6)}…`)

// --- the spec ----------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>

/** The document with every local `$ref` replaced by what it points at (the spec has no cycles). */
function resolveRefs(root: Json): Json {
  const lookup = (pointer: string): unknown =>
    pointer
      .replace(/^#\//, '')
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce<unknown>((node, part) => (node as Json | undefined)?.[part], root)
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const ref = (node as Json).$ref
      if (typeof ref === 'string' && ref.startsWith('#/')) return walk(lookup(ref))
      return Object.fromEntries(Object.entries(node as Json).map(([k, v]) => [k, walk(v)]))
    }
    return node
  }
  return walk(root) as Json
}

class Spec {
  private readonly paths: Json
  private readonly ajv = new Ajv2020({ allErrors: true, strict: false })
  private readonly validators = new Map<string, ValidateFunction | null>()

  constructor(file: string) {
    this.paths = (resolveRefs(parseYaml(readFileSync(file, 'utf8')) as Json).paths ?? {}) as Json
    addFormats(this.ajv)
  }

  /** The statuses the operation lists, or null when the spec has no such operation. */
  statuses(method: string, template: string): string[] | null {
    const op = (this.paths[template] as Json | undefined)?.[method.toLowerCase()] as Json | undefined
    return op ? Object.keys((op.responses ?? {}) as Json) : null
  }

  /** The validator for one status's JSON body, or null when that status has no JSON schema. */
  validator(method: string, template: string, status: string): ValidateFunction | null {
    const id = `${method} ${template} ${status}`
    if (!this.validators.has(id)) {
      const op = (this.paths[template] as Json)[method.toLowerCase()] as Json
      const response = (op.responses as Json)[status] as Json
      const schema = ((response.content as Json | undefined)?.['application/json'] as Json | undefined)?.schema as Json | undefined
      this.validators.set(id, schema ? this.ajv.compile(schema) : null)
    }
    return this.validators.get(id)!
  }
}

// --- calls and rows ----------------------------------------------------------------------------------------------

type Result = 'Pass' | 'Fail' | 'Skipped' | 'Not run'

interface Row {
  result: Result
  method: string
  path: string
  expected: string
  got: string
  schema: string
  ms: number | null
  note?: string
  problems?: string[]
}

class RateLimited extends Error {
  constructor(readonly retryAfter: string) {
    super('rate limited')
  }
}

interface CallOptions {
  /** Statuses this call should answer. */
  expect: number[]
  /** The `error.code` an expected error should carry. */
  code?: string
  query?: Record<string, string | number | undefined>
  json?: unknown
  form?: FormData
  /** The key to send; null sends no Authorization header. */
  key?: string | null
}

class Checker {
  readonly rows: Row[] = []
  private readonly request = createGuardedRequest()

  constructor(
    private readonly config: Config,
    private readonly spec: Spec,
  ) {}

  skip(method: string, template: string, reason: string): void {
    this.rows.push({ result: 'Skipped', method, path: template, expected: '-', got: '-', schema: '-', ms: null, note: reason })
  }

  /** One API call: sent through the guard, its status checked against `expect` and the spec, its body against the schema. */
  async call(method: string, template: string, params: Record<string, string>, options: CallOptions): Promise<{ status: number; body: Json | null }> {
    let path = template.replace(/\{([A-Za-z]+)\}/g, (_, name: string) => encodeURIComponent(params[name] ?? ''))
    const query = Object.entries(options.query ?? {}).filter(([, v]) => v !== undefined)
    if (query.length > 0) path += `?${new URLSearchParams(query.map(([k, v]) => [k, String(v)])).toString()}`
    const key = options.key === undefined ? this.config.key : options.key
    const headers: Record<string, string> = {}
    if (key) headers.Authorization = `Bearer ${key}`
    let body: BodyInit | undefined
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(options.json)
    } else if (options.form) {
      body = options.form
    }
    const row: Row = {
      result: 'Pass',
      method,
      path: shortIds(path),
      expected: options.expect.join('|'),
      got: '-',
      schema: '-',
      ms: null,
    }
    this.rows.push(row)
    const started = performance.now()
    let response: Response
    try {
      response = await this.request(method, `${this.config.baseUrl}${path}`, { headers, body })
    } catch (err) {
      row.result = 'Fail'
      row.note = err instanceof WriteRefusedError ? err.message : `Request failed: ${err instanceof Error ? err.message : String(err)}`
      return { status: 0, body: null }
    }
    row.ms = Math.round(performance.now() - started)
    row.got = String(response.status)
    const text = await response.text()
    let parsed: Json | null = null
    try {
      parsed = JSON.parse(text) as Json
    } catch {
      parsed = null
    }
    const problems: string[] = []
    const listed = this.spec.statuses(method, template)
    if (!listed) problems.push(`The spec has no ${method} ${template}.`)
    else if (!listed.includes(String(response.status))) problems.push(`The spec doesn't list ${response.status} for ${method} ${template}.`)
    else if (parsed === null) {
      row.schema = 'fail'
      problems.push('The body is not JSON.')
    } else {
      const validate = this.spec.validator(method, template, String(response.status))
      if (validate && !validate(parsed)) {
        row.schema = 'fail'
        for (const error of validate.errors ?? []) problems.push(`${error.instancePath || '/'} ${error.message ?? ''}`.trim())
      } else {
        row.schema = validate ? 'pass' : '-'
      }
    }
    if (!options.expect.includes(response.status)) {
      const code = (parsed?.error as Json | undefined)?.code
      problems.push(`Expected ${options.expect.join(' or ')}, got ${response.status}${typeof code === 'string' ? ` ${code}` : ''}.`)
    } else if (options.code) {
      const code = (parsed?.error as Json | undefined)?.code
      if (code !== options.code) problems.push(`Expected error code ${options.code}, got ${String(code)}.`)
      else row.note = options.code
    }
    if (problems.length > 0) {
      row.result = 'Fail'
      row.problems = problems
    }
    if (response.status === 429) throw new RateLimited(response.headers.get('retry-after') ?? '?')
    return { status: response.status, body: parsed }
  }

  /** The pre-signed storage PUT: not a Testlane API call, so no spec row to check, but it goes through the same guard. */
  async put(url: string, headers: Record<string, string>, bytes: Uint8Array): Promise<boolean> {
    const row: Row = { result: 'Pass', method: 'PUT', path: '(pre-signed storage URL)', expected: '200', got: '-', schema: '-', ms: null }
    this.rows.push(row)
    const started = performance.now()
    try {
      const response = await this.request('PUT', url, { headers, body: bytes })
      row.ms = Math.round(performance.now() - started)
      row.got = String(response.status)
      await response.arrayBuffer()
      if (response.status !== 200) {
        row.result = 'Fail'
        row.problems = [`Expected 200, got ${response.status}.`]
      }
      return response.status === 200
    } catch (err) {
      row.result = 'Fail'
      row.note = err instanceof Error ? err.message : String(err)
      return false
    }
  }
}

const data = (body: Json | null): Json => ((body?.data ?? {}) as Json)
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : [])
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

// --- read mode ---------------------------------------------------------------------------------------------------

interface ReadFindings {
  meId?: string
  caseIds: string[]
}

async function readMode(c: Checker, projectId: string): Promise<ReadFindings> {
  const me = await c.call('GET', '/me', {}, { expect: [200] })
  await c.call('GET', '/projects', {}, { expect: [200] })
  await c.call('GET', '/projects/{projectId}/folders', { projectId }, { expect: [200] })
  await c.call('GET', '/projects/{projectId}/milestones', { projectId }, { expect: [200] })
  const cases = await c.call('GET', '/projects/{projectId}/cases', { projectId }, { expect: [200], query: { limit: 5 } })
  const runs = await c.call('GET', '/runs', {}, { expect: [200], query: { projectId, limit: 5 } })
  const newest = list(data(runs.body).runs)[0]?.id as string | undefined
  if (newest) {
    await c.call('GET', '/runs/{runId}', { runId: newest }, { expect: [200], query: { projectId } })
    const runCases = await c.call('GET', '/runs/{runId}/cases', { runId: newest }, { expect: [200], query: { projectId, limit: 5 } })
    const first = list(data(runCases.body).memberships)[0]?.testRunCaseId as string | undefined
    if (first) {
      await c.call('GET', '/runs/{runId}/cases/{runCaseId}/comments', { runId: newest, runCaseId: first }, { expect: [200] })
      await c.call('GET', '/runs/{runId}/cases/{runCaseId}/attempts', { runId: newest, runCaseId: first }, { expect: [200], query: { projectId } })
    } else {
      c.skip('GET', '/runs/{runId}/cases/{runCaseId}/comments', 'The newest run has no cases.')
      c.skip('GET', '/runs/{runId}/cases/{runCaseId}/attempts', 'The newest run has no cases.')
    }
  } else {
    for (const template of ['/runs/{runId}', '/runs/{runId}/cases', '/runs/{runId}/cases/{runCaseId}/comments', '/runs/{runId}/cases/{runCaseId}/attempts']) {
      c.skip('GET', template, 'The project has no run yet.')
    }
  }
  // A made-up id: no such job.
  await c.call('GET', '/bulk-jobs/{jobId}', { jobId: 'APIV1CHECK'.padEnd(26, '0') }, { expect: [404], code: 'JOB_NOT_FOUND' })
  await c.call('GET', '/me', {}, { expect: [401], code: 'UNAUTHORIZED', key: null })
  return {
    meId: data(me.body).id as string | undefined,
    caseIds: list(data(cases.body).cases).map((item) => item.id as string),
  }
}

// --- write mode --------------------------------------------------------------------------------------------------

async function writeMode(c: Checker, config: Config, found: ReadFindings): Promise<void> {
  const projectId = config.projectId
  if (found.caseIds.length < 2) {
    throw new Error('Write mode needs a project with at least two cases: add them, or point TESTLANE_API_PROJECT_ID at another project.')
  }
  const [caseA, caseB] = found.caseIds
  const stamp = new Date().toISOString()
  const title = `${SOURCE} ${stamp}`

  // The CI flow: a run from one case, a second case added, results, a comment, a Jira link, files, then closed.
  const created = await c.call('POST', '/runs', {}, { expect: [201], json: { projectId, name: title, caseIds: [caseA] } })
  const runId = data(created.body).id as string | undefined
  if (!runId) throw new Error('POST /runs made no run; the rest of the flow needs it.')
  await c.call('POST', '/runs/{runId}/cases', { runId }, { expect: [200], json: { projectId, caseIds: [caseB] } })
  const detail = await c.call('GET', '/runs/{runId}', { runId }, { expect: [200], query: { projectId } })
  await c.call('GET', '/runs/{runId}/cases', { runId }, { expect: [200], query: { projectId, limit: 5 } })
  const byCase = new Map(list(data(detail.body).testRunCases).map((item) => [item.originalTestCaseId as string, item.testRunCaseId as string]))
  const runCaseA = byCase.get(caseA)
  const runCaseB = byCase.get(caseB)
  if (!runCaseA || !runCaseB) throw new Error('The run doesn\'t hold both cases; the rest of the flow needs them.')

  await c.call('POST', '/runs/{runId}/cases/{runCaseId}/result', { runId, runCaseId: runCaseA }, {
    expect: [200],
    json: { status: 'pass', comment: `Recorded by ${SOURCE}` },
  })
  await c.call('POST', '/runs/{runId}/cases/{runCaseId}/comments', { runId, runCaseId: runCaseA }, {
    expect: [201],
    json: { content: `${SOURCE} comment ${stamp}` },
  })
  await c.call('GET', '/runs/{runId}/cases/{runCaseId}/comments', { runId, runCaseId: runCaseA }, { expect: [200] })
  await c.call('GET', '/runs/{runId}/cases/{runCaseId}/attempts', { runId, runCaseId: runCaseA }, { expect: [200], query: { projectId } })
  await c.call('POST', '/runs/{runId}/cases/{runCaseId}/defects', { runId, runCaseId: runCaseA }, {
    expect: [201],
    json: { projectId, defectRef: 'API-CHECK-1' },
  })
  await c.call('POST', '/runs/{runId}/import/results', { runId }, {
    expect: [200],
    json: { items: [{ testRunCaseId: runCaseB, status: 'pass', executedAt: stamp, executedBy: found.meId, comment: `Recorded by ${SOURCE}` }] },
  })

  // A small text file, both ways: the three-step pre-signed upload, then one multipart/form-data upload.
  const bytes = new TextEncoder().encode(`${title}\n`)
  const target = { entityType: 'test_run_case', entityId: runCaseA, filename: `${SOURCE}.txt`, contentType: 'text/plain' }
  const upload = await c.call('POST', '/projects/{projectId}/attachments/uploads', { projectId }, {
    expect: [201],
    json: { ...target, sizeBytes: bytes.byteLength },
  })
  const uploadData = data(upload.body)
  if (typeof uploadData.url === 'string' && typeof uploadData.uploadId === 'string') {
    const stored = await c.put(uploadData.url, (uploadData.headers ?? {}) as Record<string, string>, bytes)
    if (stored) {
      await c.call('POST', '/projects/{projectId}/attachments', { projectId }, {
        expect: [201],
        json: { ...target, upload: { uploadId: uploadData.uploadId } },
      })
    } else {
      c.skip('POST', '/projects/{projectId}/attachments', 'The storage PUT failed, so there is nothing to complete.')
    }
  } else {
    c.skip('POST', '/projects/{projectId}/attachments', 'The upload answer had no single-PUT url.')
  }
  const form = new FormData()
  form.set('entityType', 'test_run_case')
  form.set('entityId', runCaseA)
  form.set('file', new Blob([bytes], { type: 'text/plain' }), `${SOURCE}-form.txt`)
  await c.call('POST', '/projects/{projectId}/attachments', { projectId }, { expect: [201], form })

  // A small JSON report (200) and a 501-test one (202, then its job polled), both on the run key, then closed by key.
  const reportBody = (results: Json[]): Json => ({
    source: SOURCE,
    run: { title, key: ['check'] },
    fields: { check: stamp },
    results,
  })
  await c.call('POST', '/projects/{projectId}/automation/results', { projectId }, {
    expect: [200],
    query: { format: 'json' },
    json: reportBody([
      { title: `${SOURCE} passes`, path: [SOURCE], status: 'passed', duration: 0.1 },
      { title: `${SOURCE} fails`, path: [SOURCE], status: 'failed', error: `Recorded by ${SOURCE}` },
    ]),
  })
  const large = await c.call('POST', '/projects/{projectId}/automation/results', { projectId }, {
    expect: [202],
    query: { format: 'json' },
    json: reportBody(Array.from({ length: 501 }, (_, i) => ({ title: `${SOURCE} large ${String(i + 1).padStart(3, '0')}`, path: [SOURCE, 'large'], status: 'passed' }))),
  })
  const jobId = data(large.body).jobId as string | undefined
  if (jobId) {
    const deadline = Date.now() + POLL_LIMIT_MS
    for (;;) {
      const job = await c.call('GET', '/bulk-jobs/{jobId}', { jobId }, { expect: [200] })
      const status = data(job.body).status
      if (status === 'succeeded') break
      if (status === 'failed' || job.status !== 200) {
        const last = c.rows[c.rows.length - 1]
        last.result = 'Fail'
        last.problems = [...(last.problems ?? []), `The job ended ${String(status)}.`]
        break
      }
      if (Date.now() > deadline) {
        const last = c.rows[c.rows.length - 1]
        last.result = 'Fail'
        last.problems = [...(last.problems ?? []), `The job was still ${String(status)} after ${POLL_LIMIT_MS / 1000} s.`]
        break
      }
      await sleep(POLL_EVERY_MS)
    }
  } else {
    c.skip('GET', '/bulk-jobs/{jobId}', 'The large report answered no job.')
  }
  await c.call('POST', '/projects/{projectId}/automation/runs/complete', { projectId }, {
    expect: [200],
    json: { source: SOURCE, key: { check: stamp } },
  })
  // A Run results key may close a run: status sealed and nothing else.
  await c.call('PATCH', '/runs/{runId}', { runId }, { expect: [200], json: { projectId, status: 'sealed' } })

  if (config.readKey) {
    await c.call('POST', '/runs', {}, {
      expect: [403],
      code: 'TOKEN_SCOPE',
      key: config.readKey,
      json: { projectId, name: `${title} (read only key, refused)`, caseIds: [caseA] },
    })
  } else {
    c.skip('POST', '/runs', 'TESTLANE_API_READ_KEY is not set: the Read only key\'s 403 TOKEN_SCOPE check is Not run.')
  }
}

// --- output ------------------------------------------------------------------------------------------------------

function print(rows: Row[]): void {
  const widths = { result: 7, method: 6, path: 0, expected: 8, got: 3 }
  widths.path = Math.min(80, Math.max(4, ...rows.map((row) => row.path.length)))
  const pad = (text: string, width: number) => (text.length >= width ? text : text + ' '.repeat(width - text.length))
  console.log(`${pad('Result', widths.result)}  ${pad('Method', widths.method)}  ${pad('Path', widths.path)}  ${pad('Expected', widths.expected)}  Got  Schema  ms`)
  for (const row of rows) {
    console.log(
      `${pad(row.result, widths.result)}  ${pad(row.method, widths.method)}  ${pad(row.path, widths.path)}  ${pad(row.expected, widths.expected)}  ${pad(row.got, widths.got)}  ${pad(row.schema, 6)}  ${row.ms ?? '-'}${row.note ? `  ${row.note}` : ''}`,
    )
    for (const problem of row.problems ?? []) console.log(`         ${problem}`)
  }
}

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2))
  const local = isLocalHost(config.baseUrl)
  const write = config.write && local
  console.log(`api:v1-check against ${config.baseUrl}, project ${shortIds(config.projectId)}, key ${keyPrefix(config.key)}${config.readKey ? `, Read only key ${keyPrefix(config.readKey)}` : ''}`)
  console.log(`Spec: ${config.spec}`)
  if (config.write && !local) {
    console.log(`Write mode refused: ${new URL(config.baseUrl).host} is not localhost, 127.0.0.1 or [::1]. Going on read-only (GET calls only).`)
  }
  console.log(`Mode: ${write ? 'write (the CI upload flow, then a Read only key\'s refusal)' : 'read (GET calls only)'}\n`)

  const checker = new Checker(config, new Spec(config.spec))
  let stopped: string | undefined
  try {
    const found = await readMode(checker, config.projectId)
    if (write) await writeMode(checker, config, found)
  } catch (err) {
    if (err instanceof RateLimited) {
      stopped = `Rate limited (429): Retry-After ${err.retryAfter} s. The remaining calls are Not run.`
      checker.rows.push({ result: 'Not run', method: '-', path: '(the remaining calls)', expected: '-', got: '-', schema: '-', ms: null, note: 'Rate limited' })
    } else {
      stopped = err instanceof Error ? err.message : String(err)
      checker.rows.push({ result: 'Fail', method: '-', path: '(stopped)', expected: '-', got: '-', schema: '-', ms: null, note: stopped })
    }
  }

  print(checker.rows)
  const count = (result: Result) => checker.rows.filter((row) => row.result === result).length
  const failed = count('Fail') + count('Not run')
  console.log(
    `\n${checker.rows.length} rows: ${count('Pass')} passed, ${count('Fail')} failed, ${count('Skipped')} skipped, ${count('Not run')} not run.${stopped ? ` Stopped: ${stopped}` : ''}`,
  )
  if (config.report) {
    writeFileSync(
      config.report,
      `${JSON.stringify(
        {
          baseUrl: config.baseUrl,
          mode: write ? 'write' : 'read',
          key: keyPrefix(config.key),
          at: new Date().toISOString(),
          rows: checker.rows,
          totals: { rows: checker.rows.length, pass: count('Pass'), fail: count('Fail'), skipped: count('Skipped'), notRun: count('Not run') },
        },
        null,
        2,
      )}\n`,
    )
    console.log(`Report: ${config.report}`)
  }
  process.exit(failed > 0 ? 1 : 0)
}

void main()
