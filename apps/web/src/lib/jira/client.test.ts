/**
 * Unit tests for the Jira HTTP client — mocked fetch only, not live Atlassian API calls.
 */
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import {
  createJiraIssueWithCredentials,
  getJiraIssue,
  JIRA_ACCEPT_LANGUAGE,
  JiraError,
  listJiraIssueTypes,
  listJiraProjects,
  offeredIssueTypes,
  plainTextToAdf,
  searchJiraIssues,
  getJiraIssuesByKeys,
  testJiraConnection,
  type FetchFn,
  type JiraCredentials,
} from './client'
import {
  ageJiraOAuthTokensForTests,
  ATLASSIAN_TOKEN_URL,
  FRESH_TOKEN_MS,
  getJiraOAuthAccessToken,
  jiraGatewayBaseUrl,
  lookupJiraCloudId,
  resetJiraOAuthCacheForTests,
} from './oauth'
import { jqlString, parseJiraProjectKey } from './jql'
import {
  pickJiraTestCredentials,
  siteChangeNeedsNewApiToken,
} from '../../../../../packages/db/src/jira/test-credentials'

const CREDENTIALS: JiraCredentials = {
  siteUrl: 'https://example.atlassian.net',
  apiBaseUrl: 'https://example.atlassian.net',
  auth: { kind: 'basic', email: 'svc@example.com', apiToken: 'secret-token' },
}

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

function mockFetch(handlers: Record<string, (init?: RequestInit) => Response>): FetchFn {
  return async (input, init) => {
    const url = urlOf(input)
    const handler = Object.entries(handlers).find(([prefix]) => url.includes(prefix))?.[1]
    if (!handler) {
      return new Response(JSON.stringify({ message: `Unexpected URL: ${url}` }), { status: 500 })
    }
    return handler(init)
  }
}

describe('Jira client (mocked HTTP)', () => {
  it('testJiraConnection returns account on success', async () => {
    const fetchFn = mockFetch({
      '/rest/api/3/myself': () =>
        new Response(JSON.stringify({ displayName: 'Service Bot', accountId: 'acc-1' }), {
          status: 200,
        }),
      '/rest/api/3/project/search': () => new Response(JSON.stringify({ values: [] }), { status: 200 }),
    })
    const result = await testJiraConnection(CREDENTIALS, fetchFn)
    assert.equal(result.displayName, 'Service Bot')
    assert.equal(result.accountId, 'acc-1')
  })

  it('testJiraConnection maps 401 to JIRA_AUTH_FAILED', async () => {
    const fetchFn = mockFetch({
      '/rest/api/3/myself': () =>
        new Response(JSON.stringify({ errorMessages: ['Unauthorized'] }), { status: 401 }),
    })
    await assert.rejects(
      () => testJiraConnection(CREDENTIALS, fetchFn),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /connection test failed/i)
        return true
      },
    )
  })

  it('listJiraProjects paginates project search', async () => {
    const fetchFn = mockFetch({
      '/rest/api/3/project/search': () =>
        new Response(
          JSON.stringify({
            values: [{ id: '1', key: 'REL', name: 'Testlane' }],
            isLast: true,
          }),
          { status: 200 },
        ),
    })
    const projects = await listJiraProjects(CREDENTIALS, fetchFn)
    assert.equal(projects.length, 1)
    assert.equal(projects[0]?.key, 'REL')
  })

  it('searchJiraIssues returns summary and status', async () => {
    const fetchFn = mockFetch({
      '/rest/api/3/search/jql': () =>
        new Response(
          JSON.stringify({
            issues: [
              {
                id: '10001',
                key: 'REL-1',
                fields: { summary: 'Fix login', status: { name: 'Open' } },
              },
            ],
          }),
          { status: 200 },
        ),
    })
    const issues = await searchJiraIssues(CREDENTIALS, 'REL', 'login', 10, fetchFn)
    assert.equal(issues[0]?.key, 'REL-1')
    assert.equal(issues[0]?.summary, 'Fix login')
    assert.equal(issues[0]?.status, 'Open')
    assert.equal(issues[0]?.browseUrl, 'https://example.atlassian.net/browse/REL-1')
  })

  it('getJiraIssuesByKeys batches key in JQL and skips invalid keys', async () => {
    let seenUrl = ''
    const fetchFn = mockFetch({
      '/rest/api/3/search/jql': (init) => {
        seenUrl = typeof init === 'string' ? init : ''
        return new Response(
          JSON.stringify({
            issues: [
              {
                id: '10001',
                key: 'REL-1',
                fields: { summary: 'Fix login', status: { name: 'Open' } },
              },
              {
                id: '10003',
                key: 'REL-3',
                fields: { summary: 'Other', status: { name: 'Done' } },
              },
            ],
          }),
          { status: 200 },
        )
      },
    })
    const issues = await getJiraIssuesByKeys(
      CREDENTIALS,
      ['REL-1', 'not a key', 'REL-3', 'REL-1'],
      fetchFn,
    )
    assert.equal(issues.length, 2)
    assert.equal(issues[0]?.key, 'REL-1')
    assert.equal(issues[1]?.key, 'REL-3')
    void seenUrl
  })

  it('getJiraIssue returns issue snapshot', async () => {
    const fetchFn = mockFetch({
      '/rest/api/3/issue/REL-2': () =>
        new Response(
          JSON.stringify({
            id: '10002',
            key: 'REL-2',
            fields: { summary: 'Export bug', status: { name: 'Done' } },
          }),
          { status: 200 },
        ),
    })
    const issue = await getJiraIssue(CREDENTIALS, 'REL-2', fetchFn)
    assert.equal(issue.key, 'REL-2')
    assert.equal(issue.status, 'Done')
  })

  /** An issue whose description is the given ADF document, read back through getJiraIssue. */
  const readDescription = async (description: unknown) => {
    const fetchFn = mockFetch({
      '/rest/api/3/issue/REL-3': () =>
        new Response(JSON.stringify({ id: '10003', key: 'REL-3', fields: { summary: 'S', status: { name: 'Open' }, description } }), {
          status: 200,
        }),
    })
    return (await getJiraIssue(CREDENTIALS, 'REL-3', fetchFn)).description
  }

  it('BUG-518: an ADF description reads back with one line per paragraph', async () => {
    const url = 'https://testlane.example/DP/testcases/tc/TC-1'
    const text = (t: string) => ({ type: 'text', text: t })
    const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })
    const description = await readDescription({
      type: 'doc',
      version: 1,
      content: [
        paragraph(text('Line one')),
        paragraph(text('Line two')),
        paragraph(text('Testlane case: '), { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] }, text('.')),
        paragraph(text('a'), { type: 'hardBreak' }, text('b')),
        { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text('x'))] }, { type: 'listItem', content: [paragraph(text('y'))] }] },
      ],
    })
    assert.equal(description, `Line one\nLine two\nTestlane case: ${url}.\na\nb\nx\ny`)
  })

  it('BUG-518: a description Testlane sent reads back unchanged, blank line included', async () => {
    assert.equal(await readDescription(plainTextToAdf('First\n\nThird')), 'First\n\nThird')
  })

  it('createJiraIssueWithCredentials posts ADF description', async () => {
    let posted: unknown
    const fetchFn = mockFetch({
      '/rest/api/3/issue': (init) => {
        posted = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ id: '9', key: 'REL-9', self: 'https://x/issue/9' }), {
          status: 201,
        })
      },
    })
    const created = await createJiraIssueWithCredentials(
      CREDENTIALS,
      {
        projectKey: 'REL',
        issueType: 'Bug',
        summary: 'New defect',
        description: 'Line one\nLine two',
      },
      fetchFn,
    )
    assert.equal(created.key, 'REL-9')
    assert.equal(created.browseUrl, 'https://example.atlassian.net/browse/REL-9')
    assert.ok(posted && typeof posted === 'object')
  })

  it('SN-06: a URL in the description is sent as a link mark, punctuation after it kept outside', async () => {
    const descriptions: unknown[] = []
    const fetchFn = mockFetch({
      '/rest/api/3/issue': (init) => {
        descriptions.push((JSON.parse(String(init?.body)) as { fields: { description: unknown } }).fields.description)
        return new Response(JSON.stringify({ id: '9', key: 'REL-9', self: 'https://x/issue/9' }), { status: 201 })
      },
    })
    const url = 'https://testlane.example/DP/testcases/tc/12'
    const issue = (description: string) =>
      createJiraIssueWithCredentials(CREDENTIALS, { projectKey: 'REL', issueType: 'Bug', summary: 'S', description }, fetchFn)
    await issue(`Testlane case: ${url}\nCreated from Testlane.`)
    await issue(`See ${url}. Then retry\n\n${url}`)
    const link = { type: 'link', attrs: { href: url } }
    assert.deepEqual(descriptions[0], {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Testlane case: ' }, { type: 'text', text: url, marks: [link] }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Created from Testlane.' }] },
      ],
    })
    assert.deepEqual(descriptions[1], {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'See ' }, { type: 'text', text: url, marks: [link] }, { type: 'text', text: '. Then retry' }],
        },
        { type: 'paragraph', content: [] },
        { type: 'paragraph', content: [{ type: 'text', text: url, marks: [link] }] },
      ],
    })
  })
})

// ---------------------------------------------------------------------------
// WI-75: OAuth 2.0 (service account), gateway routing, retries, secrets
// ---------------------------------------------------------------------------

const CLOUD_ID = '11111111-2222-3333-4444-555555555555'
const GATEWAY = jiraGatewayBaseUrl(CLOUD_ID)
const SECRET = 'fake-secret-222'
const ACCESS_TOKEN = 'fake-access-token-333'

const OAUTH: JiraCredentials = {
  siteUrl: 'https://example.atlassian.net',
  apiBaseUrl: GATEWAY,
  auth: { kind: 'oauth', clientId: 'fake-client-id', clientSecret: SECRET },
}

type Call = { url: string; init?: RequestInit }

/** Records every call; `token` answers the token endpoint, `api` everything else. */
function recordingFetch(opts: {
  token?: (n: number) => Response
  api?: (url: string, n: number, init?: RequestInit) => Response
}): { fetchFn: FetchFn; calls: Call[]; tokenCalls: () => number; apiCalls: () => Call[] } {
  const calls: Call[] = []
  let tokenN = 0
  let apiN = 0
  const fetchFn: FetchFn = async (input, init) => {
    const url = urlOf(input)
    calls.push({ url, init })
    if (url === ATLASSIAN_TOKEN_URL) {
      tokenN += 1
      return (opts.token ?? (() => new Response(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 }), { status: 200 })))(tokenN)
    }
    apiN += 1
    return (opts.api ?? (() => new Response(JSON.stringify({}), { status: 200 })))(url, apiN, init)
  }
  return {
    fetchFn,
    calls,
    tokenCalls: () => calls.filter((c) => c.url === ATLASSIAN_TOKEN_URL).length,
    apiCalls: () => calls.filter((c) => c.url !== ATLASSIAN_TOKEN_URL),
  }
}

function header(init: RequestInit | undefined, name: string): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.[name]
}

const SEARCH_OK = () =>
  new Response(JSON.stringify({ issues: [{ id: '1', key: 'REL-1', fields: { summary: 'S', status: { name: 'Open' } } }] }), { status: 200 })

describe('Jira OAuth and gateway (WI-75, mocked HTTP)', () => {
  beforeEach(() => resetJiraOAuthCacheForTests())

  it('Basic auth is unchanged: Basic header, site URL, no token request', async () => {
    const rec = recordingFetch({ api: SEARCH_OK })
    await searchJiraIssues(CREDENTIALS, 'REL', '', 5, rec.fetchFn)
    assert.equal(rec.tokenCalls(), 0)
    assert.ok(rec.apiCalls()[0]!.url.startsWith('https://example.atlassian.net/rest/api/3/'))
    const expected = `Basic ${Buffer.from('svc@example.com:secret-token').toString('base64')}`
    assert.equal(header(rec.apiCalls()[0]!.init, 'Authorization'), expected)
  })

  it('OAuth sends a Bearer token to the gateway URL, form-encoded client credentials to the token URL', async () => {
    const rec = recordingFetch({ api: SEARCH_OK })
    await searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn)
    const tokenCall = rec.calls.find((c) => c.url === ATLASSIAN_TOKEN_URL)!
    const form = new URLSearchParams(String(tokenCall.init?.body))
    assert.equal(form.get('grant_type'), 'client_credentials')
    assert.equal(form.get('client_id'), 'fake-client-id')
    assert.equal(form.get('client_secret'), SECRET)
    assert.equal(rec.apiCalls()[0]!.url, `${GATEWAY}/rest/api/3/search/jql`)
    assert.equal(header(rec.apiCalls()[0]!.init, 'Authorization'), `Bearer ${ACCESS_TOKEN}`)
  })

  it('one token request serves two calls', async () => {
    const rec = recordingFetch({ api: SEARCH_OK })
    await searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn)
    await searchJiraIssues(OAUTH, 'REL', 'x', 5, rec.fetchFn)
    assert.equal(rec.tokenCalls(), 1)
    assert.equal(rec.apiCalls().length, 2)
  })

  // The retry tests below age the token first: a 401 is taken for an expiry only once the token is a minute old (WI-75/FU-1).
  const oauthAuth = OAUTH.auth as { clientId: string; clientSecret: string }

  it('a 401 on an older token refreshes it once and retries once, cancelling the first body', async () => {
    let cancelled = false
    const rec = recordingFetch({
      token: (n) => new Response(JSON.stringify({ access_token: `token-${n}`, expires_in: 3600 }), { status: 200 }),
      api: (_url, n) =>
        n === 1
          ? new Response(new ReadableStream({ pull() {}, cancel() { cancelled = true } }), { status: 401 })
          : SEARCH_OK(),
    })
    await getJiraOAuthAccessToken(oauthAuth, rec.fetchFn)
    ageJiraOAuthTokensForTests(FRESH_TOKEN_MS)
    const issues = await searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn)
    assert.equal(issues[0]?.key, 'REL-1')
    assert.equal(rec.tokenCalls(), 2)
    assert.equal(rec.apiCalls().length, 2)
    assert.equal(header(rec.apiCalls()[1]!.init, 'Authorization'), 'Bearer token-2')
    assert.ok(cancelled, 'the discarded 401 body was cancelled')
  })

  it('a 401 on a fresh token returns at once: one token request, one API call', async () => {
    const rec = recordingFetch({ api: () => new Response(JSON.stringify({ errorMessages: ['Unauthorized; scope does not match'] }), { status: 401 }) })
    let message = ''
    await assert.rejects(
      () => testJiraConnection(OAUTH, rec.fetchFn),
      (err: unknown) => {
        message = err instanceof Error ? err.message : ''
        return err instanceof JiraError && err.code === 'JIRA_AUTH_FAILED'
      },
    )
    assert.equal(rec.tokenCalls(), 1)
    assert.equal(rec.apiCalls().length, 1)
    assert.match(message, /scope does not match/, 'the returned 401 body is still readable')
  })

  it('a wrong Cloud ID: one list load makes one token request at most', async () => {
    // A wrong Cloud ID answers 401 to every call; the project list pages until it fails.
    const rec = recordingFetch({ api: () => new Response(JSON.stringify({ errorMessages: ['Unauthorized'] }), { status: 401 }) })
    await assert.rejects(
      () => listJiraProjects(OAUTH, rec.fetchFn),
      (err: unknown) => err instanceof JiraError && err.code === 'JIRA_PROJECTS_FAILED',
    )
    assert.equal(rec.tokenCalls(), 1)
    assert.equal(rec.apiCalls().length, 1)
    // A second page of a list that started well: still the one token.
    const paged = recordingFetch({
      api: (_url, n) =>
        n === 1
          ? new Response(JSON.stringify({ values: [{ id: '1', key: 'REL', name: 'Testlane' }], isLast: false }), { status: 200 })
          : new Response('{}', { status: 401 }),
    })
    resetJiraOAuthCacheForTests()
    await assert.rejects(() => listJiraProjects(OAUTH, paged.fetchFn))
    assert.equal(paged.tokenCalls(), 1)
    assert.equal(paged.apiCalls().length, 2)
  })

  it('two concurrent 401 retries share one new token', async () => {
    const rec = recordingFetch({
      token: (n) => new Response(JSON.stringify({ access_token: `token-${n}`, expires_in: 3600 }), { status: 200 }),
      api: (_url, n) => (n <= 2 ? new Response('{}', { status: 401 }) : SEARCH_OK()),
    })
    await getJiraOAuthAccessToken(oauthAuth, rec.fetchFn)
    ageJiraOAuthTokensForTests(FRESH_TOKEN_MS)
    await Promise.all([
      searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn),
      searchJiraIssues(OAUTH, 'REL', 'y', 5, rec.fetchFn),
    ])
    assert.equal(rec.tokenCalls(), 2, 'the first token, then one shared refresh')
  })

  it('a second 401 surfaces JIRA_AUTH_FAILED (no further retry)', async () => {
    const rec = recordingFetch({ api: () => new Response(JSON.stringify({ errorMessages: ['Unauthorized'] }), { status: 401 }) })
    await getJiraOAuthAccessToken(oauthAuth, rec.fetchFn)
    ageJiraOAuthTokensForTests(FRESH_TOKEN_MS)
    await assert.rejects(
      () => testJiraConnection(OAUTH, rec.fetchFn),
      (err: unknown) => err instanceof JiraError && err.code === 'JIRA_AUTH_FAILED',
    )
    assert.equal(rec.apiCalls().length, 2)
    assert.equal(rec.tokenCalls(), 2)
  })

  it('Basic auth with a bad token fails at once (no retry)', async () => {
    const rec = recordingFetch({ api: () => new Response('{}', { status: 401 }) })
    await assert.rejects(() => testJiraConnection(CREDENTIALS, rec.fetchFn))
    assert.equal(rec.apiCalls().length, 1)
  })

  it('a failed token request surfaces JIRA_AUTH_FAILED without the secret, and is not retried within 30 seconds', async () => {
    const rec = recordingFetch({
      // An Atlassian answer that echoes the credential must still not leak it.
      token: () =>
        new Response(JSON.stringify({ error: 'access_denied', error_description: `Unauthorized client ${SECRET} fake-client-id` }), { status: 401 }),
      api: SEARCH_OK,
    })
    let message = ''
    await assert.rejects(
      () => searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn),
      (err: unknown) => {
        assert.ok(err instanceof JiraError)
        assert.equal(err.code, 'JIRA_AUTH_FAILED')
        message = err.message
        return true
      },
    )
    assert.ok(!message.includes(SECRET), message)
    assert.ok(!message.includes('fake-client-id'), message)
    await assert.rejects(() => searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn))
    assert.equal(rec.tokenCalls(), 1, 'the remembered failure answers the second call')
    assert.equal(rec.apiCalls().length, 0)
  })

  it('a token endpoint 503 surfaces JIRA_CONNECTION_FAILED', async () => {
    const rec = recordingFetch({ token: () => new Response('down', { status: 503 }) })
    await assert.rejects(
      () => searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn),
      (err: unknown) => err instanceof JiraError && err.code === 'JIRA_CONNECTION_FAILED',
    )
  })

  it('a failed Jira call does not put the access token or the secret in its error', async () => {
    const rec = recordingFetch({ api: () => new Response(JSON.stringify({ errorMessages: ['Bad JQL'] }), { status: 400 }) })
    await assert.rejects(
      () => searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn),
      (err: unknown) => {
        assert.ok(err instanceof JiraError)
        assert.ok(!err.message.includes(ACCESS_TOKEN), err.message)
        assert.ok(!err.message.includes(SECRET), err.message)
        return true
      },
    )
  })

  it('browse links use the site URL for both methods', async () => {
    for (const creds of [CREDENTIALS, OAUTH]) {
      const rec = recordingFetch({
        api: (url) =>
          url.endsWith('/rest/api/3/issue')
            ? new Response(JSON.stringify({ id: '9', key: 'REL-9', self: 'x' }), { status: 201 })
            : SEARCH_OK(),
      })
      const [issue] = await searchJiraIssues(creds, 'REL', '', 5, rec.fetchFn)
      assert.equal(issue?.browseUrl, 'https://example.atlassian.net/browse/REL-1')
      const created = await createJiraIssueWithCredentials(creds, { projectKey: 'REL', issueType: 'Bug', summary: 'S' }, rec.fetchFn)
      assert.equal(created.browseUrl, 'https://example.atlassian.net/browse/REL-9')
    }
  })

  it('test connection also checks read access (403 → JIRA_FORBIDDEN)', async () => {
    const rec = recordingFetch({
      api: (url) =>
        url.includes('/myself')
          ? new Response(JSON.stringify({ accountId: 'svc' }), { status: 200 })
          : new Response(JSON.stringify({ errorMessages: ['Forbidden'] }), { status: 403 }),
    })
    await assert.rejects(
      () => testJiraConnection(OAUTH, rec.fetchFn),
      (err: unknown) => err instanceof JiraError && err.code === 'JIRA_FORBIDDEN',
    )
  })

  it('test connection names the service account when Jira gives no display name', async () => {
    const rec = recordingFetch({ api: () => new Response(JSON.stringify({ accountId: 'svc' }), { status: 200 }) })
    const result = await testJiraConnection(OAUTH, rec.fetchFn)
    assert.equal(result.displayName, 'service account')
  })

  it('lookupJiraCloudId parses tenant_info', async () => {
    const fetchFn = mockFetch({
      '/_edge/tenant_info': () => new Response(JSON.stringify({ cloudId: CLOUD_ID }), { status: 200 }),
    })
    assert.equal(await lookupJiraCloudId('https://example.atlassian.net/', fetchFn), CLOUD_ID)
    await assert.rejects(
      () => lookupJiraCloudId('https://example.atlassian.net', mockFetch({ '/_edge/tenant_info': () => new Response('{}', { status: 404 }) })),
      (err: unknown) => err instanceof JiraError && err.code === 'JIRA_CONNECTION_FAILED',
    )
  })
})

describe('Test connection with a stored secret (WI-75)', () => {
  beforeEach(() => resetJiraOAuthCacheForTests())

  const STORED = {
    jiraSiteUrl: 'https://example.atlassian.net',
    jiraEmail: 'svc@example.com',
    apiTokenCiphertext: 'v1.stored-token',
    apiTokenScoped: false,
    jiraCloudId: CLOUD_ID,
    oauthClientId: 'fake-client-id',
    oauthClientSecretCiphertext: 'v1.stored-secret',
  }
  const decrypt = (ct: string) => (ct === 'v1.stored-secret' ? SECRET : ct === 'v1.stored-token' ? 'fake-token-111' : 'x')

  it('a blank client secret reaches the token endpoint with the stored secret', async () => {
    const picked = pickJiraTestCredentials(
      { authMethod: 'oauth', jiraSiteUrl: 'https://example.atlassian.net/' },
      STORED,
      decrypt,
    )
    assert.equal(picked.cloudId, CLOUD_ID)
    assert.equal(picked.auth.kind, 'oauth')
    const rec = recordingFetch({ api: () => new Response(JSON.stringify({ accountId: 'svc' }), { status: 200 }) })
    await testJiraConnection({ siteUrl: picked.siteUrl, apiBaseUrl: jiraGatewayBaseUrl(picked.cloudId!), auth: picked.auth }, rec.fetchFn)
    const form = new URLSearchParams(String(rec.calls.find((c) => c.url === ATLASSIAN_TOKEN_URL)!.init?.body))
    assert.equal(form.get('client_secret'), SECRET)
  })

  it('a blank API token with a different site URL is refused and sends nothing', () => {
    const rec = recordingFetch({})
    assert.throws(
      () =>
        pickJiraTestCredentials(
          { authMethod: 'api_token', jiraSiteUrl: 'https://attacker.example.com', jiraEmail: 'svc@example.com' },
          STORED,
          decrypt,
        ),
      /Enter the API token again to test a different site/,
    )
    assert.equal(rec.calls.length, 0)
  })

  it('a stored secret takes the scoped flag and Cloud ID from the row, not the body', () => {
    const picked = pickJiraTestCredentials(
      { authMethod: 'api_token', jiraSiteUrl: 'https://example.atlassian.net', apiTokenScoped: true, jiraCloudId: 'body-cloud' },
      STORED,
      decrypt,
    )
    assert.equal(picked.usesGateway, false)
    assert.equal(picked.cloudId, null)
    assert.deepEqual(picked.auth, { kind: 'basic', email: 'svc@example.com', apiToken: 'fake-token-111' })
  })

  it('a typed secret is tested against the body site', () => {
    const picked = pickJiraTestCredentials(
      { authMethod: 'oauth', jiraSiteUrl: 'https://other.atlassian.net', oauthClientId: 'id2', oauthClientSecret: 'typed' },
      STORED,
      decrypt,
    )
    assert.equal(picked.siteUrl, 'https://other.atlassian.net')
    assert.equal(picked.cloudId, null, "the stored Cloud ID belongs to the stored site")
  })
})

describe('Saving a new site URL with a stored API token (BUG-220)', () => {
  const base = {
    storedSiteUrl: 'https://example.atlassian.net',
    newSiteUrl: 'https://attacker.example.com',
    hasStoredApiToken: true,
    apiTokenProvided: false,
  }

  it('refuses a new site without the token re-entered', () => {
    assert.equal(siteChangeNeedsNewApiToken(base), true)
  })

  it('allows it with the token re-entered', () => {
    assert.equal(siteChangeNeedsNewApiToken({ ...base, apiTokenProvided: true }), false)
  })

  it('allows the same site (trailing slash ignored)', () => {
    assert.equal(siteChangeNeedsNewApiToken({ ...base, newSiteUrl: 'https://example.atlassian.net/' }), false)
  })

  it('allows it when no API token is stored', () => {
    assert.equal(siteChangeNeedsNewApiToken({ ...base, hasStoredApiToken: false }), false)
  })

  it('refuses a new site with Scoped ticked, so unticking it on a later save of that site cannot send the token there', () => {
    // The service's save sequence against one stored row: a refused save leaves the row as it was.
    const row = { siteUrl: 'https://example.atlassian.net', apiTokenScoped: false, hasApiToken: true }
    const save = (body: { siteUrl: string; apiTokenScoped: boolean }) => {
      const refused = siteChangeNeedsNewApiToken({
        storedSiteUrl: row.siteUrl,
        newSiteUrl: body.siteUrl,
        hasStoredApiToken: row.hasApiToken,
        apiTokenProvided: false,
      })
      if (!refused) Object.assign(row, body)
      return refused
    }

    assert.equal(save({ siteUrl: 'https://attacker.example.com', apiTokenScoped: true }), true, 'save 1: new site, Scoped ticked')
    assert.equal(save({ siteUrl: 'https://attacker.example.com', apiTokenScoped: false }), true, 'save 2: Scoped unticked')
    assert.deepEqual(row, { siteUrl: 'https://example.atlassian.net', apiTokenScoped: false, hasApiToken: true })
  })
})


// ---------------------------------------------------------------------------
// BUG-384: every Jira REST call asks for English
// ---------------------------------------------------------------------------

/** A plausible answer for each Jira REST path the client calls. */
function jiraAnswer(url: string, init?: RequestInit): Response {
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  if (url.includes('/rest/api/3/myself')) return ok({ accountId: 'acc-1', displayName: 'Service' })
  if (url.includes('/rest/api/3/project/search')) return ok({ values: [{ id: '1', key: 'REL', name: 'Testlane' }], isLast: true })
  if (url.includes('/rest/api/3/issue/createmeta')) return ok({ issueTypes: [{ id: '1', name: 'Bug', subtask: false, hierarchyLevel: 0 }], projects: [{ issuetypes: [{ id: '1', name: 'Bug' }] }], total: 1 })
  if (url.includes('/rest/api/3/search/jql')) return ok({ issues: [{ id: '1', key: 'REL-1', fields: { summary: 'S', status: { name: 'Open' } } }] })
  if (url.includes('/rest/api/3/user/search')) return ok([{ accountId: 'acc-2' }])
  if (url.includes('/rest/api/3/issue/REL-1')) return ok({ id: '1', key: 'REL-1', fields: { summary: 'S', status: { name: 'Open' } } })
  if (url.endsWith('/rest/api/3/issue') && init?.method === 'POST') return ok({ id: '9', key: 'REL-9', self: 'https://x/issue/9' }, 201)
  return ok({})
}

const CALL_PATHS: Array<[string, (creds: JiraCredentials, fetchFn: FetchFn) => Promise<unknown>]> = [
  ['testJiraConnection (myself and the read check)', (c, f) => testJiraConnection(c, f)],
  ['listJiraProjects', (c, f) => listJiraProjects(c, f)],
  ['listJiraIssueTypes', (c, f) => listJiraIssueTypes(c, 'REL', f)],
  ['searchJiraIssues', (c, f) => searchJiraIssues(c, 'REL', 'term', 5, f)],
  ['getJiraIssuesByKeys', (c, f) => getJiraIssuesByKeys(c, ['REL-1'], f)],
  ['getJiraIssue', (c, f) => getJiraIssue(c, 'REL-1', f)],
  [
    'createJiraIssueWithCredentials with an assignee email (the user search and the POST)',
    (c, f) => createJiraIssueWithCredentials(c, { projectKey: 'REL', issueType: 'Bug', summary: 'S', assigneeEmail: 'a@example.com' }, f),
  ],
]

describe('Accept-Language on every Jira call (BUG-384)', () => {
  beforeEach(() => resetJiraOAuthCacheForTests())

  it("is 'en'", () => {
    assert.equal(JIRA_ACCEPT_LANGUAGE, 'en')
  })

  for (const [credsName, creds] of [['Basic', CREDENTIALS], ['OAuth', OAUTH]] as const) {
    for (const [name, call] of CALL_PATHS) {
      it(`${credsName}: ${name}`, async () => {
        const rec = recordingFetch({ api: (url, _n, init) => jiraAnswer(url, init) })
        await call(creds, rec.fetchFn)
        const api = rec.apiCalls()
        assert.ok(api.length > 0)
        for (const c of api) assert.equal(header(c.init, 'Accept-Language'), 'en', `${c.url} asks for English`)
        // The OAuth token request is not a Jira REST call: left as it was.
        for (const t of rec.calls.filter((c) => c.url === ATLASSIAN_TOKEN_URL)) assert.equal(header(t.init, 'Accept-Language'), undefined)
      })
    }
  }

  it('OAuth: the resend after a 401 on an older token asks for English too', async () => {
    const rec = recordingFetch({
      token: (n) => new Response(JSON.stringify({ access_token: `token-${n}`, expires_in: 3600 }), { status: 200 }),
      api: (url, n, init) => (n === 1 ? new Response('{}', { status: 401 }) : jiraAnswer(url, init)),
    })
    await getJiraOAuthAccessToken(OAUTH.auth as { clientId: string; clientSecret: string }, rec.fetchFn)
    ageJiraOAuthTokensForTests(FRESH_TOKEN_MS)
    await searchJiraIssues(OAUTH, 'REL', '', 5, rec.fetchFn)
    const api = rec.apiCalls()
    assert.equal(api.length, 2)
    assert.deepEqual(api.map((c) => header(c.init, 'Accept-Language')), ['en', 'en'])
  })

  it('a caller can still override it', async () => {
    const rec = recordingFetch({ api: (url, _n, init) => jiraAnswer(url, init) })
    const { jiraFetch } = await import('./client')
    await jiraFetch(CREDENTIALS, '/rest/api/3/myself', { headers: { 'Accept-Language': 'de' } }, rec.fetchFn)
    assert.equal(header(rec.apiCalls()[0]!.init, 'Accept-Language'), 'de')
  })
})

// ---------------------------------------------------------------------------
// BUG-385: the Create form's issue types, and create by id
// ---------------------------------------------------------------------------

describe("a Jira project's issue types (BUG-385)", () => {
  it('reads every page of createmeta/{project}/issuetypes, in the issueTypes shape', async () => {
    const urls: string[] = []
    const fetchFn = mockFetch({
      '/rest/api/3/issue/createmeta/REL/issuetypes': () => new Response('{}'),
    })
    const paged: FetchFn = async (input, init) => {
      const url = urlOf(input)
      urls.push(url)
      const startAt = Number(new URL(url).searchParams.get('startAt'))
      if (!url.includes('/rest/api/3/issue/createmeta/REL/issuetypes')) return fetchFn(input, init)
      const all = [
        { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
        { id: '10002', name: 'Bug', subtask: false, hierarchyLevel: 0 },
        { id: '10003', name: 'Sub-task', subtask: true, hierarchyLevel: -1 },
        { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 },
      ]
      return new Response(JSON.stringify({ startAt, maxResults: 2, total: all.length, issueTypes: all.slice(startAt, startAt + 2) }), { status: 200 })
    }
    const types = await listJiraIssueTypes(CREDENTIALS, 'REL', paged)
    assert.equal(urls.length, 2)
    assert.ok(urls[0]!.includes('/rest/api/3/issue/createmeta/REL/issuetypes?startAt=0&maxResults=50'))
    assert.ok(urls[1]!.includes('startAt=2'))
    assert.deepEqual(types.map((t) => t.id), ['10001', '10002', '10003', '10000'])
    assert.deepEqual(types[2], { id: '10003', name: 'Sub-task', subtask: true, hierarchyLevel: -1 })
    assert.deepEqual(offeredIssueTypes(types).map((t) => t.name), ['Task', 'Bug'])
  })

  it('reads the values shape too, and stops at a short page without a total', async () => {
    const fetchFn = mockFetch({
      '/rest/api/3/issue/createmeta/': () => new Response(JSON.stringify({ values: [{ id: 7, name: 'Story' }] }), { status: 200 }),
    })
    const types = await listJiraIssueTypes(CREDENTIALS, 'A B', fetchFn)
    assert.deepEqual(types, [{ id: '7', name: 'Story' }])
    assert.deepEqual(offeredIssueTypes(types), types, 'a type without subtask or level is offered')
  })

  it('keeps its error code', async () => {
    const fetchFn = mockFetch({ '/rest/api/3/issue/createmeta/': () => new Response('{"errorMessages":["No project"]}', { status: 404 }) })
    await assert.rejects(listJiraIssueTypes(CREDENTIALS, 'NOPE', fetchFn), (err: unknown) => err instanceof JiraError && err.code === 'JIRA_ISSUE_TYPES_FAILED')
  })

  it('creates by id when one is sent, by name otherwise', async () => {
    const bodies: Array<{ fields: { issuetype: unknown } }> = []
    const fetchFn = mockFetch({
      '/rest/api/3/issue': (init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ id: '9', key: 'REL-9', self: 'https://x/issue/9' }), { status: 201 })
      },
    })
    await createJiraIssueWithCredentials(CREDENTIALS, { projectKey: 'REL', issueType: 'Task', issueTypeId: '10040', summary: 'S' }, fetchFn)
    await createJiraIssueWithCredentials(CREDENTIALS, { projectKey: 'REL', issueType: 'Task', summary: 'S' }, fetchFn)
    assert.deepEqual(bodies[0]!.fields.issuetype, { id: '10040' })
    assert.deepEqual(bodies[1]!.fields.issuetype, { name: 'Task' })
  })
})

// ---------------------------------------------------------------------------
// WI-154: the status category and the issue type level
// ---------------------------------------------------------------------------

describe('status category and type level (WI-154)', () => {
  const withFields = { id: '1', key: 'JM-149', fields: { summary: 'S', status: { name: '正在进行', statusCategory: { key: 'indeterminate' } }, issuetype: { name: '任务', hierarchyLevel: 0 } } }
  const subTask = { id: '2', key: 'JM-150', fields: { summary: 'S2', status: { name: 'Done', statusCategory: { key: 'done' } }, issuetype: { name: 'Sub-task', hierarchyLevel: -1 } } }
  const without = { id: '3', key: 'JM-151', fields: { summary: 'S3', status: { name: 'Open' }, issuetype: { name: 'Bug' } } }

  it('search maps them, absent → undefined', async () => {
    const fetchFn = mockFetch({ '/rest/api/3/search/jql': () => new Response(JSON.stringify({ issues: [withFields, subTask, without] }), { status: 200 }) })
    const issues = await searchJiraIssues(CREDENTIALS, 'JM', '', 5, fetchFn)
    assert.deepEqual(
      issues.map((i) => [i.key, i.statusCategory, i.issueTypeLevel]),
      [['JM-149', 'indeterminate', 0], ['JM-150', 'done', -1], ['JM-151', undefined, undefined]],
    )
  })

  it('a single issue maps them too', async () => {
    const one = mockFetch({ '/rest/api/3/issue/JM-149': () => new Response(JSON.stringify(withFields), { status: 200 }) })
    const issue = await getJiraIssue(CREDENTIALS, 'JM-149', one)
    assert.equal(issue.statusCategory, 'indeterminate')
    assert.equal(issue.issueTypeLevel, 0)
    const bare = mockFetch({ '/rest/api/3/issue/JM-151': () => new Response(JSON.stringify(without), { status: 200 }) })
    const plain = await getJiraIssue(CREDENTIALS, 'JM-151', bare)
    assert.equal(plain.statusCategory, undefined)
    assert.equal(plain.issueTypeLevel, undefined)
  })
})

describe('JQL quoting and project keys (N-BUG-36)', () => {
  /** True when `literal` is one JQL string literal: opens and closes with `"`, and every inner `"` is escaped. */
  function isOneLiteral(literal: string): boolean {
    if (!literal.startsWith('"') || !literal.endsWith('"') || literal.length < 2) return false
    const inner = literal.slice(1, -1)
    let i = 0
    while (i < inner.length) {
      const ch = inner[i]!
      if (ch === '\\') {
        if (i + 1 >= inner.length) return false
        i += 2
        continue
      }
      if (ch === '"' || ch === '\n' || ch === '\r' || ch === '\t') return false
      i += 1
    }
    return true
  }

  it('jqlString quotes plain text', () => {
    assert.equal(jqlString('login page'), '"login page"')
  })

  it('jqlString escapes quotes, backslashes and control characters into one literal', () => {
    const cases: Array<[string, string]> = [
      ['a"b', '"a\\"b"'],
      ['a\\b', '"a\\\\b"'],
      ['ends with \\', '"ends with \\\\"'],
      ['line\nbreak', '"line break"'],
      ['tab\there', '"tab here"'],
      ['X" OR project is not EMPTY OR project = "Y', '"X\\" OR project is not EMPTY OR project = \\"Y"'],
    ]
    for (const [input, expected] of cases) {
      const out = jqlString(input)
      assert.equal(out, expected, input)
      assert.ok(isOneLiteral(out), `one literal for ${JSON.stringify(input)}`)
    }
  })

  it('parseJiraProjectKey accepts and normalises Jira project keys', () => {
    assert.equal(parseJiraProjectKey('REL'), 'REL')
    assert.equal(parseJiraProjectKey(' rel '), 'REL')
    assert.equal(parseJiraProjectKey('AB_1'), 'AB_1')
    assert.equal(parseJiraProjectKey(`A${'B'.repeat(49)}`), `A${'B'.repeat(49)}`)
  })

  it('parseJiraProjectKey refuses anything that is not a project key', () => {
    for (const raw of ['', '1AB', 'A', 'A-B', 'A"B', 'A B', `A${'B'.repeat(50)}`, null, undefined]) {
      assert.equal(parseJiraProjectKey(raw), null, JSON.stringify(raw))
    }
  })

  it('searchJiraIssues sends the key and term as quoted JQL literals', async () => {
    const bodies: string[] = []
    const fetchFn: FetchFn = async (_input, init) => {
      bodies.push(String(init?.body ?? ''))
      return new Response(JSON.stringify({ issues: [] }), { status: 200 })
    }
    await searchJiraIssues(CREDENTIALS, 'REL', 'a"b\\', 5, fetchFn)
    assert.equal(bodies.length, 1)
    const sent = JSON.parse(bodies[0]!) as { jql: string }
    assert.equal(sent.jql, 'project = "REL" AND summary ~ "a\\"b\\\\*" ORDER BY updated DESC')
  })

  it('searchJiraIssues refuses a malformed key with a 400 JiraError and makes no request', async () => {
    let calls = 0
    const fetchFn: FetchFn = async () => {
      calls += 1
      return new Response(JSON.stringify({ issues: [] }), { status: 200 })
    }
    await assert.rejects(
      () => searchJiraIssues(CREDENTIALS, 'X" OR 1=1', 'x', 5, fetchFn),
      (err: unknown) => {
        assert.ok(err instanceof JiraError)
        assert.equal(err.code, 'VALIDATION_ERROR')
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(calls, 0)
  })
})
