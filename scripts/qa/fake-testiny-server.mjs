#!/usr/bin/env node
/**
 * Fake Testiny server for WI-141's QA (the Import dialog's Testiny source and the scale rehearsal). Node only, no
 * dependency. Serves generated data in the shapes of Testiny's REST API (packages/db/src/testiny/__fixtures__),
 * deterministic from --seed. Never a real Testiny, and never real customer content.
 *
 *   node scripts/qa/fake-testiny-server.mjs --key <fake key> --tls-cert cert.pem --tls-key key.pem \
 *     --cases 20000 --folders 400 --depth 5 --text-share 0.07 --rate-limit-every 500 --fail-from 3000 --fail-count 5 --history 5
 *
 * The lane serves Testlane's production build, which accepts only https on port 443 (task-05's Decided), so the default
 * port is 443 with a self-signed `localhost` certificate; `--http` serves plain http for a dev server with
 * TESTINY_ALLOW_HTTP_LOCALHOST. It binds every interface (macOS refuses 443 on localhost alone) and answers loopback
 * callers only. Address: https://localhost. docs/qa-fixtures/fake-testiny-server.md has the rest.
 */
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const USAGE = 'Usage: fake-testiny-server.mjs --key <key> (--tls-cert <pem> --tls-key <pem> | --http) [--port 443] [--cases 20000] [--folders 400] [--depth 5] [--text-share 0.07] [--projects 1] [--seed 1] [--rate-limit-every 0] [--rate-limit-burst 0] [--fail-from 0] [--fail-count 0] [--delay-ms 0] [--history 4] [--attachments-per-case 0] [--attachment-bytes 200000] [--large-attachments 0] [--oversize-attachments 0] [--missing-attachments 0] [--inline-image-every 50] [--bad-blob-every 0] [--bad-case-page 0]'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument ${arg}`)
    const name = arg.slice(2)
    if (name === 'http' || name === 'help') out[name] = true
    else out[name] = argv[++i]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help || !args.key || (!args.http && (!args['tls-cert'] || !args['tls-key']))) {
  console.error(USAGE)
  process.exit(args.help ? 0 : 2)
}
const num = (name, fallback) => (args[name] === undefined ? fallback : Number(args[name]))
const config = {
  port: num('port', args.http ? 4789 : 443),
  cases: num('cases', 20000),
  folders: num('folders', 400),
  depth: num('depth', 5),
  textShare: num('text-share', 0.07),
  projects: num('projects', 1),
  seed: num('seed', 1),
  rateLimitEvery: num('rate-limit-every', 0),
  /** BUG-364: the next N requests answer 429 (retry-after 2), a long run of rate limiting; counts down as served. */
  rateLimitBurst: num('rate-limit-burst', 0),
  failFrom: num('fail-from', 0),
  failCount: num('fail-count', 0),
  delayMs: num('delay-ms', 0),
  /** WI-174: saved states per case in `history/entity/testcase` (creation plus edits); every ninth case has one. */
  history: num('history', 4),
  /**
   * WI-185: files on project 501's cases, as Testiny's ATTACHMENT comments (Riley's sample 1). A fraction spreads them:
   * 0.8 puts 4,000 files on 5,000 cases. Each is 25%-250% of --attachment-bytes; --large-attachments of them are
   * 20-40 MB, --oversize-attachments list 110 MB (over Testlane's default limit; never served whole), and
   * --missing-attachments answer 404 on download.
   */
  attachmentsPerCase: num('attachments-per-case', 0),
  attachmentBytes: num('attachment-bytes', 200_000),
  largeAttachments: num('large-attachments', 0),
  oversizeAttachments: num('oversize-attachments', 0),
  missingAttachments: num('missing-attachments', 0),
  /** WI-185 task-02: every Nth case has an inline image in its first step (an `img` node with a blob id). */
  inlineImageEvery: num('inline-image-every', 50),
  /** N-BUG-46: every nth file download answers 400 with a JSON ApiError (a file Testiny won't serve). */
  badBlobEvery: num('bad-blob-every', 0),
  /** N-BUG-46: the nth case-page read (`testcase/find`, no map, not id-only) and every one after it answer 400. */
  badCasePage: num('bad-case-page', 0),
}

// ── Generated data ──────────────────────────────────────────────────────────────────────────────────────────────────

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const AREAS = ['Sign-in', 'Checkout', 'Search', 'Reports', 'Profile', 'Billing', 'Notifications', 'Uploads', 'Settings', 'Audit', 'Exports', 'Sharing']
const ASPECTS = ['Validation', 'Permissions', 'Happy path', 'Edge cases', 'Localisation', 'Accessibility', 'Performance', 'Errors']
const VERBS = ['Open', 'Select', 'Enter', 'Submit', 'Clear', 'Upload', 'Sort', 'Filter', 'Export', 'Refresh']
const THINGS = ['the form', 'the first row', 'a long name', 'an empty value', 'the date picker', 'the save button', 'the side panel', 'the menu']
const TYPES = ['FUNCTIONAL', 'REGRESSION', 'SMOKE', 'ACCEPTANCE']
const CASE_STATUSES = ['Draft', 'Ready', 'In review', 'Deprecated']
const COMPONENTS = ['Web', 'Mobile', 'API', 'Batch']
/** N-BUG-47: a dropdown and a multi-select whose values are ids, labelled by `displayValue` (assumed shape). */
const APPROVERS = [{ value: 228, displayValue: 'Jane Doe' }, { value: 229, displayValue: 'Raj Patel' }, { value: 230, displayValue: 'Mei Chen' }]
const REGIONS = [{ value: 1, displayValue: 'EMEA' }, { value: 2, displayValue: 'APAC' }, { value: 3, displayValue: 'Americas' }]
/** N-BUG-52: a Testiny field whose display name is "Status", beside the built-in Status. */
const CTMS_STATUSES = ['Approved', 'Pending', 'Retired']
const USERS = [
  { id: 11, email: 'qa.lead@example.com', first_name: 'QA', last_name: 'Lead' },
  { id: 12, email: 'tester.one@example.com', first_name: 'Tester', last_name: 'One' },
  { id: 13, email: 'tester.two@example.com', first_name: 'Tester', last_name: 'Two' },
]
/** One case per project names an owner Testiny doesn't list (the importer's OWNER_UNKNOWN warning). */
const UNKNOWN_OWNER = 999

const slate = (...c) => JSON.stringify({ t: 'slate', v: 1, c })
/** WI-185: blob entity ids: an inline image's from its case, an attachment's by number (both small positive ints). */
const inlineBlobId = (caseId) => 5_000_000 + caseId
const attachmentBlobId = (projectId, k) => (projectId - 500) * 10_000_000 + 900_000_000 + k + 1
const p = (...children) => ({ t: 'p', children })
const text = (value, marks = {}) => ({ text: value, ...marks })

function buildProject(projectId, size) {
  const rand = mulberry32(config.seed * 7919 + projectId)
  const pick = (list) => list[Math.floor(rand() * list.length)]
  // Small positive ints, as Testiny's are: project 501's cases are 1,000,001 up, its folders 100,001 up.
  const folderBase = (projectId - 500) * 100_000
  const caseBase = (projectId - 500) * 1_000_000

  // Folders: a few roots, then each folder under a random earlier one, never deeper than `depth`.
  const folders = []
  const depthOf = []
  const roots = Math.max(1, Math.min(size.folders, Math.ceil(size.folders / 25)))
  for (let i = 0; i < size.folders; i++) {
    let parentIndex = -1
    if (i >= roots) {
      parentIndex = Math.floor(rand() * i)
      while (parentIndex >= 0 && depthOf[parentIndex] >= size.depth) parentIndex = folders[parentIndex].parentIndex
    }
    depthOf.push(parentIndex < 0 ? 1 : depthOf[parentIndex] + 1)
    // Real sort_index values can be far outside an int (seen: -938,246,027,330).
    const sortIndex = rand() < 0.05 ? -Math.floor(rand() * 1e12) : Math.floor(rand() * 1000) - 500
    folders.push({
      parentIndex,
      row: {
        id: folderBase + i + 1,
        project_id: projectId,
        title: parentIndex < 0 ? `${AREAS[i % AREAS.length]} ${i + 1}` : `${pick(ASPECTS)} ${i + 1}`,
        testcase_folder_parent_id: parentIndex < 0 ? 0 : folderBase + parentIndex + 1,
        sort_index: sortIndex,
        description: i % 40 === 0 ? slate(p(text('Generated folder notes.'))) : null,
      },
    })
  }

  const longStepsIndex = Math.min(776, size.cases - 1)
  const unknownOwnerIndex = Math.min(1234, size.cases - 1)
  const cases = []
  const folderOfCase = new Map()
  for (let i = 0; i < size.cases; i++) {
    const id = caseBase + i + 1
    const isText = i !== longStepsIndex && rand() < size.textShare
    const owner = i === unknownOwnerIndex ? { id: UNKNOWN_OWNER } : pick(USERS)
    const stepCount = i === longStepsIndex ? 130 : 1 + Math.floor(rand() * 8)
    const rows = Array.from({ length: stepCount }, (_, s) => {
      const action = [text(`${pick(VERBS)} `), text(pick(THINGS), rand() < 0.2 ? { bold: true } : {})]
      const actionCell = [p(...action)]
      // WI-185 task-02: shaped as Riley's sample 3 (fileName, mimeType, ar, width, blobId: the blob entity id).
      if (s === 0 && config.inlineImageEvery > 0 && (i + 1) % config.inlineImageEvery === 0) {
        actionCell.push({ t: 'img', width: 89, children: [text('')], fileName: `screen-${id}.png`, mimeType: 'image/webp', ar: 1.17, blobId: inlineBlobId(id) })
      }
      const expected =
        (i + s) % 7 === 0
          ? [{ t: 'ul', children: [{ t: 'li', children: [p(text('Saved'))] }, { t: 'li', children: [p(text('No error shown', { italic: true }))] }] }]
          : [p(text(`Step ${s + 1} result is shown`, rand() < 0.1 ? { underlined: true } : {}))]
      return { t: 'tr', rid: String(s), children: [{ t: 'td', children: actionCell }, { t: 'td', children: expected }] }
    })
    const folderIndex = rand() < 0.04 || folders.length === 0 ? -1 : Math.floor(rand() * folders.length)
    if (folderIndex >= 0) folderOfCase.set(id, folders[folderIndex].row.id)
    cases.push({
      id,
      project_id: projectId,
      title: `${pick(AREAS)}: ${pick(VERBS).toLowerCase()} ${pick(THINGS)} (${i + 1})`,
      template: isText ? 'TEXT' : 'STEPS',
      owner_user_id: owner.id,
      ...(owner.id === UNKNOWN_OWNER ? {} : { $owner_name: `${owner.first_name} ${owner.last_name}` }),
      priority: Math.floor(rand() * 4),
      testcase_type: pick(TYPES),
      precondition_text: rand() < 0.6 ? slate(p(text('Signed in as a '), text('project member', { bold: true }))) : null,
      content_text: isText ? null : slate({ t: 't', columns: 2, children: rows }),
      steps_text: isText ? slate(p(text('Follow the checklist in the summary.'))) : null,
      expected_result_text: isText ? slate(p(text('Every item passes.'))) : null,
      created_at: '2026-05-22T01:49:11.853Z',
      created_by: 11,
      modified_at: '2026-06-18T18:03:01.523Z',
      modified_by: 11,
      cf__summary: slate(p(text(`Generated case ${i + 1} for the scale rehearsal.`))),
      cf__component: pick(COMPONENTS),
      cf__isautomated: rand() < 0.15,
      // N-BUG-47, N-BUG-52 (from the id, not `rand`, so the rest of the data stays as it was): ids Testiny labels, a user
      // id (every fifth case names one Testiny doesn't list), and the "Status" clash field.
      cf__approver: APPROVERS[id % APPROVERS.length].value,
      cf__regions: REGIONS.filter((_, r) => (id >> r) & 1).map((r) => r.value),
      cf__qareviewer: id % 5 === 0 ? UNKNOWN_OWNER : USERS[id % USERS.length].id,
      cf__ctmsstatus: CTMS_STATUSES[id % CTMS_STATUSES.length],
      // N-BUG-49, N-BUG-50: every third case's description has lines typed as "- " and "1. " (text, not a list) and
      // an empty paragraph between two others.
      ...(id % 3 === 0
        ? { description: slate(p(text('Typed in Testiny:')), p(text('- an item typed as text')), p(text('1. a step typed as text')), p(text('')), p(text('After one empty paragraph.'))) }
        : {}),
      // WI-186: Testiny's built-in Status and Estimate, and a sort_index that shuffles each folder's order (from the id,
      // not `rand`, so the rest of the generated data stays as it was); every 97th is far outside an int, as real ones are.
      status: CASE_STATUSES[id % CASE_STATUSES.length],
      ...(id % 3 === 0 ? {} : { estimate: (id % 8) * 15 }),
      sort_index: id % 97 === 0 ? -938_246_027_330 + id : ((id * 2_654_435_761) % 10_007) - 5_000,
    })
  }
  // WI-186: Jira issues Testiny cached (requirements on a Jira Cloud site, defects on a Jira Server one), and their
  // case links: every 7th case links a requirement, every 11th a defect. Small positive ids, per project.
  const workItemBase = (projectId - 500) * 10_000
  const workItems = []
  for (let r = 0; r < 30; r++) {
    workItems.push({
      id: workItemBase + r + 1,
      project_id: projectId,
      integration_id: 1,
      workitem_key: `GP${projectId - 500}-${r + 1}`,
      workitem_summary: `${AREAS[r % AREAS.length]} requirement ${r + 1}`,
      workitem_status: ['To Do', 'In Progress', 'Done'][r % 3],
      workitem_type: 'REQUIREMENT',
      workitem_type_name: 'Story',
      created_by: 11,
      created_at: '2026-05-20T09:00:00.000Z',
    })
  }
  for (let d = 0; d < 10; d++) {
    workItems.push({
      id: workItemBase + 100 + d + 1,
      project_id: projectId,
      integration_id: 2,
      workitem_key: `BUG-${projectId - 500}${d + 1}`,
      workitem_summary: `${pick(VERBS)} fails on ${pick(THINGS)}`,
      workitem_status: d % 2 ? 'Open' : 'Resolved',
      workitem_type: 'DEFECT',
      workitem_type_name: 'Bug',
    })
  }
  const workItemLinks = []
  for (const [i, c] of cases.entries()) {
    if (i % 7 === 0) workItemLinks.push({ workitem_id: workItemBase + ((i / 7) % 30) + 1, testcase_id: c.id })
    if (i % 11 === 0) workItemLinks.push({ workitem_id: workItemBase + 100 + ((i / 11) % 10) + 1, testcase_id: c.id })
  }

  // WI-186: case comments: every 13th case has one by a listed user, every 26th a second by a user Testiny doesn't list.
  const comments = []
  for (const [i, c] of cases.entries()) {
    if (i % 13 !== 0) continue
    comments.push({ id: c.id * 10 + 1, text: slate(p(text('Checked on the latest build.'))), created_by: 12, created_at: '2026-06-01T10:00:00.000Z', comment_testcase_values: { comment_id: c.id * 10 + 1, testcase_id: c.id } })
    if (i % 26 === 0) {
      comments.push({ id: c.id * 10 + 2, text: 'Please retest after the fix.', created_by: UNKNOWN_OWNER, $created_by_name: 'Former Tester', created_at: '2026-06-02T15:30:00.000Z', comment_testcase_values: { comment_id: c.id * 10 + 2, testcase_id: c.id } })
    }
  }

  // WI-185: attachments as Testiny's ATTACHMENT comments, one per file as the Attachments tab makes them (sample 1).
  const blobs = new Map()
  if (projectId === 501 && size.attachmentsPerCase > 0) {
    let k = 0
    for (const [i, c] of cases.entries()) {
      const count = Math.floor((i + 1) * size.attachmentsPerCase) - Math.floor(i * size.attachmentsPerCase)
      for (let f = 0; f < count; f++, k++) {
        const id = attachmentBlobId(projectId, k)
        const large = k % 397 === 5 && k < 397 * size.largeAttachments
        const oversize = k % 211 === 7 && k < 211 * size.oversizeAttachments
        const missing = k % 173 === 11 && k < 173 * size.missingAttachments
        const bytes = oversize ? 110 * 1024 * 1024 : large ? (20 + ((k * 13) % 21)) * 1024 * 1024 : Math.round(size.attachmentBytes * (0.25 + ((k * 7919) % 1000) / 444))
        const [ext, mime] = [['png', 'image/png'], ['pdf', 'application/pdf'], ['txt', 'text/plain'], ['jpg', 'image/jpeg']][k % 4]
        const filename = `evidence ${k + 1}.${ext}`
        const blobKey = (id * 2_654_435_761).toString(16).padStart(32, '0').slice(-32)
        blobs.set(id, { bytes, mime, filename, blobKey, missing })
        const commentId = 70_000_000 + k + 1
        comments.push({
          id: commentId, project_id: projectId, parent_id: 0, status: 'OPEN', type: 'ATTACHMENT', target: 'TC', text: '',
          created_by: [11, 12, 13, UNKNOWN_OWNER][k % 4], created_at: '2026-06-03T12:00:00.000Z',
          attachment: [{ id, blobId: blobKey, title: '', filename, mimeType: mime, size: bytes }],
          comment_testcase_values: { comment_id: commentId, testcase_id: c.id },
        })
      }
    }
  }
  // WI-185 task-02: each inline image's blob (no key: its URL uses 0).
  for (const c of cases) {
    if (c.content_text?.includes('"t":"img"')) blobs.set(inlineBlobId(c.id), { bytes: 0, image: true, mime: 'image/webp', filename: `screen-${c.id}.png`, blobKey: '0', missing: false })
  }

  // WI-187: three plans with fixed case lists (a slice of the project's cases, in a shuffled order) and one plan defined
  // by a Testiny query, which lists no cases.
  const planBase = (projectId - 500) * 1_000
  const plans = [
    { id: planBase + 1, project_id: projectId, title: 'Release regression', description: slate(p(text('Everything before a release.'))), created_by: 11, created_at: '2026-05-01T09:00:00.000Z', modified_at: '2026-05-02T09:00:00.000Z' },
    { id: planBase + 2, project_id: projectId, title: 'Smoke', description: null, created_by: 12, created_at: '2026-05-03T09:00:00.000Z' },
    { id: planBase + 3, project_id: projectId, title: 'Sign-in deep dive', description: slate(p(text('Owned by a user Testiny no longer lists.'))), created_by: UNKNOWN_OWNER, created_at: '2026-05-04T09:00:00.000Z' },
    { id: planBase + 4, project_id: projectId, title: 'High priority (query)', query: { priority: { op: 'in', value: [1] } }, created_by: 11, created_at: '2026-05-05T09:00:00.000Z' },
  ]
  const planCases = {
    [planBase + 1]: cases.filter((_, i) => i % 3 === 0).map((c, i) => ({ id: c.id, sort_index: (i * 7) % 11 })),
    [planBase + 2]: cases.slice(0, 12).map((c, i) => ({ id: c.id, sort_index: 12 - i })),
    [planBase + 3]: cases.filter((c) => c.title.startsWith('Sign-in')).map((c) => ({ id: c.id, sort_index: 0 })),
  }

  // WI-187 task-02: two milestones, one with a start date and a status.
  const milestones = [
    { id: planBase + 11, project_id: projectId, title: 'Release 11.0', description: slate(p(text('The November release.'))), start_date: '2026-11-01', due_date: '2026-12-01', status: 'OPEN', created_by: 11, created_at: '2026-10-01T10:00:00.000Z' },
    { id: planBase + 12, project_id: projectId, title: 'Release 11.1', due_date: '2027-01-15', created_by: 12, created_at: '2026-10-20T10:00:00.000Z' },
  ]

  return {
    blobs,
    comments,
    workItems,
    workItemLinks,
    milestones,
    plans,
    planCases,
    project: { id: projectId, name: projectId === 501 ? 'Generated Project' : `Generated Project ${projectId - 500}`, project_key: `GP${projectId - 500}`, is_archived: false },
    folders: folders.map((f) => f.row),
    cases,
    folderOfCase,
  }
}

/**
 * WI-174: a case's saved states, newest first, in the shape of Testiny Server v1.31 (a recorded sample (not published)): full
 * snapshots with `valid_from`/`valid_to`, `modified_at`, `modified_by` and `_etag`. The newest is the case as
 * `testcase/find` returns it. Going back, each older state undoes one edit, in turn the title, the priority and the
 * last step (the action of a TEXT case). The last edit is the case's `modified_by`; the earlier ones rotate through the
 * users, and case 1235 of each project has one edit by a Testiny user nobody knows.
 */
function caseHistory(project, testcase) {
  const index = testcase.id - (project.project.id - 500) * 1_000_000 - 1
  const count = index % 9 === 8 ? 1 : Math.max(1, config.history)
  const { $owner_name: _ownerName, ...current } = testcase
  const states = [current]
  for (let k = count - 1; k >= 1; k--) {
    const newer = states[0]
    const older = { ...newer }
    const edit = (k - 1) % 3
    if (edit === 0) older.title = `Draft ${k} of ${testcase.title}`
    else if (edit === 1) older.priority = ((newer.priority ?? 0) + 1) % 4
    else if (older.template === 'TEXT') older.steps_text = slate(p(text(`Earlier checklist (${k}).`)))
    else {
      const doc = JSON.parse(newer.content_text)
      const table = doc.c[0]
      // A one-step case had another first step; a longer one had one step fewer.
      const earlier = [{ t: 'tr', rid: `old-${k}`, children: [{ t: 'td', children: [p(text(`Earlier step (${k})`))] }, { t: 'td', children: [p(text('Shown'))] }] }]
      older.content_text = JSON.stringify({ ...doc, c: [{ ...table, children: table.children.length > 1 ? table.children.slice(0, -1) : earlier }] })
    }
    states.unshift(older)
  }
  // State 1 is the creation; state k (1 < k < count) is k days later; the newest keeps the case's own modified_at.
  const created = Date.parse(testcase.created_at)
  return states
    .map((state, i) => {
      const k = i + 1
      const at = k === 1 ? testcase.created_at : k === count ? testcase.modified_at : new Date(created + k * 86_400_000).toISOString()
      const editor = k === count ? testcase.modified_by : k === 1 ? testcase.created_by : index === 1234 && k === 2 ? UNKNOWN_OWNER : USERS[(index + k) % USERS.length].id
      return { ...state, modified_at: at, modified_by: editor, _etag: `e${testcase.id.toString(36)}${k}`, valid_from: at, valid_to: null }
    })
    .map((state, i, all) => ({ ...state, valid_to: i + 1 < all.length ? all[i + 1].valid_from : null }))
    .reverse()
}

const started = Date.now()
const projects = new Map()
for (let i = 0; i < Math.max(1, config.projects); i++) {
  const projectId = 501 + i
  // The first project has the full size; the others are small, for the dialog's project list.
  const size = i === 0 ? config : { ...config, cases: 5 + ((i * 37) % 60), folders: 3, depth: 2 }
  projects.set(projectId, buildProject(projectId, size))
}
const FIELDS = {
  fields: [
    { table: 'testcases', name: 'priority', type: 'integer', is_builtin: true, options: {} },
    { table: 'testcases', name: 'testcase_type', type: 'string', is_builtin: true, options: {} },
    { table: 'testcases', name: 'status', type: 'string', is_builtin: true, options: { fixedValues: CASE_STATUSES.map((value) => ({ value })) } },
    { table: 'testcases', name: 'estimate', type: 'integer', is_builtin: true, options: {} },
    { table: 'testcases', name: 'summary', display_name: 'Summary', type: 'text', is_builtin: false, options: { projectIds: [...projects.keys()] } },
    { table: 'testcases', name: 'component', display_name: 'Component', type: 'string', is_builtin: false, options: { projectIds: [...projects.keys()], fixedValues: COMPONENTS.map((value) => ({ value })) } },
    { table: 'testcases', name: 'isautomated', display_name: 'Is Automated', type: 'boolean', is_builtin: false, options: { projectIds: [...projects.keys()] } },
    // N-BUG-47: ids with labels, and a user field (type `user`: an assumed type string, unconfirmed).
    { table: 'testcases', name: 'approver', display_name: 'Approver', type: 'string', is_builtin: false, options: { projectIds: [...projects.keys()], fixedValues: APPROVERS } },
    { table: 'testcases', name: 'regions', display_name: 'Regions', type: 'list', is_builtin: false, options: { projectIds: [...projects.keys()], fixedValues: REGIONS } },
    { table: 'testcases', name: 'qareviewer', display_name: 'QA Reviewer', type: 'user', is_builtin: false, options: { projectIds: [...projects.keys()] } },
    // N-BUG-52: its name clashes with the built-in Status, so Testlane imports it as "Status (ctmsstatus)".
    { table: 'testcases', name: 'ctmsstatus', display_name: 'Status', type: 'string', is_builtin: false, options: { projectIds: [...projects.keys()], fixedValues: CTMS_STATUSES.map((value) => ({ value })) } },
  ],
}

/** WI-186: a Jira Cloud and a Jira Server site, as `integration/all` lists them (shape from Testiny's CLI names). */
const INTEGRATIONS = [
  { id: 1, type: 'JIRA_CLOUD', name: 'Example Jira Cloud', url: 'https://example.atlassian.net' },
  { id: 2, type: 'JIRA_SERVER', name: 'Example Jira Server', url: 'https://jira.example.com' },
]

// ── Requests ────────────────────────────────────────────────────────────────────────────────────────────────────────

const stats = { requests: 0, served429: 0, served503: 0, served401: 0, served400: 0, byRoute: {}, downloads: 0, downloadBytes: 0, repeatDownloads: 0, blobRequests: 0, casePages: 0 }
/** WI-185: blob ids served whole, to count a file downloaded twice. */
const downloaded = new Set()

/** WI-185 task-02: a real PNG (stripes in a colour from the seed), so an inline image shows in the browser. */
function makePng(width, height, seed) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height)
  const [r, g, b] = [(seed * 53) % 200, (seed * 97) % 200, 160]
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const stripe = Math.floor((x + y) / 12) % 2 === 0
      raw.set(stripe ? [r, g, b] : [240, 244, 248], y * (width * 3 + 1) + 1 + x * 3)
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** A file's bytes, made on request from its id (never kept): a 64 KB pattern repeated. */
function blobBytes(id, n) {
  const block = Buffer.alloc(Math.min(n, 65_536))
  for (let i = 0; i < block.length; i++) block[i] = (i * 31 + id) % 256
  if (block.length === n) return block
  const out = Buffer.allocUnsafe(n)
  for (let at = 0; at < n; at += block.length) block.copy(out, at, 0, Math.min(block.length, n - at))
  return out
}

/** WI-185: `blob/raw/<id>/<key or 0>/<file name>` (sample 1's download; an inline image's key is 0, sample 2). */
function serveBlob(route, res) {
  const match = /^blob\/raw\/(\d+)\/([0-9a-f]{32}|0)\/([^/]+)$/.exec(route)
  const id = match ? Number(match[1]) : NaN
  const blob = [...projects.values()].map((p) => p.blobs.get(id)).find(Boolean)
  if (!match || !blob || blob.missing || blob.blobKey !== match[2] || decodeURIComponent(match[3]) !== blob.filename) {
    res.statusCode = 404
    return res.end(JSON.stringify({ type: 'ApiError', code: 'NOT_FOUND', message: 'Blob not found' }))
  }
  if (downloaded.has(id)) stats.repeatDownloads += 1
  downloaded.add(id)
  stats.downloads += 1
  // An inline image is a real PNG (Testiny sent a PNG named .png as image/webp in Riley's sample 3).
  if (blob.image) {
    const png = makePng(240, 160, id)
    stats.downloadBytes += png.length
    res.setHeader('content-type', blob.mime)
    res.setHeader('content-length', String(png.length))
    return res.end(png)
  }
  stats.downloadBytes += blob.bytes
  res.setHeader('content-type', blob.mime)
  res.setHeader('content-length', String(blob.bytes))
  // An oversized file: the importer must stop reading, so send only a little and close.
  if (blob.bytes > 100 * 1024 * 1024) return res.end(blobBytes(id, 1024))
  res.end(blobBytes(id, blob.bytes))
}

function page(rows, body) {
  const offset = Number(body.pagination?.offset ?? 0)
  const limit = Number(body.pagination?.limit ?? 100)
  return { data: rows.slice(offset, offset + limit), meta: body.includeTotalCount ? { totalCount: rows.length } : {} }
}

function projectOf(body) {
  const id = body.filter?.project_id
  return typeof id === 'number' ? projects.get(id) : undefined
}

function answer(route, body) {
  switch (route) {
    case 'account/me':
      return { loggedIn: true, email: 'qa.lead@example.com', tenant: { name: 'Example Trials Ltd' }, apiLimits: { items: { read: 2000, write: 1000 } } }
    case 'project/find': {
      const all = [...projects.values()].map((p) => p.project)
      const id = body.filter?.id
      return page(typeof id === 'number' ? all.filter((p) => p.id === id) : all, { ...body, includeTotalCount: true })
    }
    case 'custom-field/all':
      return FIELDS
    case 'integration/all':
      return INTEGRATIONS
    case 'workitem/find': {
      // WI-186: through the `wi_tc_values` mapping (`map.ids` lists the cases), or by `filter.id` `in`.
      const all = [...projects.values()]
      const pid = body.filter?.project_id
      const scope = typeof pid === 'number' ? all.filter((p) => p.project.id === pid) : all
      if (body.map) {
        const caseIds = new Set((body.map.ids ?? []).map((i) => i.testcase_id))
        const rows = scope.flatMap((p) =>
          p.workItemLinks.filter((l) => caseIds.has(l.testcase_id)).map((l) => ({ ...p.workItems.find((w) => w.id === l.workitem_id), wi_tc_values: l })),
        )
        return page(rows, { ...body, includeTotalCount: true })
      }
      const wanted = new Set(body.filter?.id?.value ?? [])
      return page(scope.flatMap((p) => p.workItems.filter((w) => wanted.has(w.id))), { ...body, includeTotalCount: true })
    }
    case 'comment/find': {
      // WI-186: case comments through the case mapping (`map.ids` lists the cases).
      const caseIds = new Set((body.map?.ids ?? []).map((i) => i.testcase_id))
      const all = [...projects.values()].flatMap((p) => p.comments)
      return page(all.filter((c) => caseIds.has(c.comment_testcase_values.testcase_id)), { ...body, includeTotalCount: true })
    }
    case 'milestone/find':
      return page(projectOf(body)?.milestones ?? [], { ...body, includeTotalCount: true })
    case 'testplan/find': {
      const project = projectOf(body)
      const after = body.filter?.id?.op === 'gt' ? Number(body.filter.id.value) : 0
      return page((project?.plans ?? []).filter((pl) => pl.id > after), { ...body, includeTotalCount: true })
    }
    case 'user/find':
      return page(USERS, { ...body, includeTotalCount: true })
    case 'testcase-folder/find':
      return page(projectOf(body)?.folders ?? [], { ...body, includeTotalCount: true })
    case 'testcase/find': {
      const project = projectOf(body)
      if (!project) return page([], body)
      // WI-187: a plan's cases through the case ↔ plan mapping.
      const planId = body.map?.ids?.[0]?.testplan_id
      if (planId !== undefined) {
        const rows = (project.planCases[planId] ?? []).map((c) => ({ id: c.id, testcase_testplan_values: { testcase_id: c.id, testplan_id: planId, sort_index: c.sort_index } }))
        return page(rows, { ...body, includeTotalCount: true })
      }
      // WI-175: `id: { op: 'in', value: [...] }` reads chosen cases; `gt` is the keyset after the last committed page.
      const idFilter = body.filter?.id
      const chosen = idFilter?.op === 'in' && Array.isArray(idFilter.value) ? new Set(idFilter.value.map(Number)) : null
      if (body.map) {
        const folderId = body.map.ids?.[0]?.testcase_folder_id
        // With a folder in `ids`: that folder's cases. Without (WI-175): the folder of each chosen case that has one.
        const rows = project.cases
          .filter((c) => (folderId === undefined ? chosen?.has(c.id) && project.folderOfCase.has(c.id) : project.folderOfCase.get(c.id) === folderId))
          .map((c) => ({ id: c.id, testcase_folder_testcase_values: { testcase_folder_id: project.folderOfCase.get(c.id), testcase_id: c.id } }))
        return page(rows, { ...body, includeTotalCount: true })
      }
      const after = idFilter?.op === 'gt' ? Number(idFilter.value) : 0
      const matching = chosen ? project.cases.filter((c) => chosen.has(c.id)) : after > 0 ? project.cases.filter((c) => c.id > after) : project.cases
      const result = page(matching, body)
      if (body.idOnly) result.data = result.data.map((c) => ({ id: c.id }))
      return result
    }
    case 'history/entity/testcase': {
      // WI-174: one case per request, as the History tab asks (`{ id, filter: { project_id }, maxSteps, omit }`).
      const project = projectOf(body)
      const testcase = project?.cases.find((c) => c.id === body.id)
      const maxSteps = Number(body.maxSteps ?? 100)
      const to = new Date().toISOString()
      if (!testcase) return { data: [], to, maxSteps }
      return { data: [{ id: testcase.id, values: caseHistory(project, testcase).slice(0, maxSteps) }], to, maxSteps }
    }
    default:
      return null
  }
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

async function handle(req, res) {
  if (!isLoopback(req.socket.remoteAddress)) {
    res.statusCode = 403
    return res.end()
  }
  const url = new URL(req.url, 'https://localhost')
  let raw = ''
  for await (const chunk of req) raw += chunk
  res.setHeader('content-type', 'application/json')

  // QA control: counters, and bursts switched on mid-run (`?reset=1&failFrom=…&failCount=…&rateLimitEvery=…&delayMs=…`).
  if (url.pathname === '/__control') {
    if (url.searchParams.has('reset')) {
      Object.assign(stats, { requests: 0, served429: 0, served503: 0, served401: 0, served400: 0, byRoute: {}, downloads: 0, downloadBytes: 0, repeatDownloads: 0, blobRequests: 0, casePages: 0 })
      downloaded.clear()
    }
    for (const [param, key] of [['failFrom', 'failFrom'], ['failCount', 'failCount'], ['rateLimitEvery', 'rateLimitEvery'], ['rateLimitBurst', 'rateLimitBurst'], ['delayMs', 'delayMs'], ['badBlobEvery', 'badBlobEvery'], ['badCasePage', 'badCasePage']]) {
      if (url.searchParams.has(param)) config[key] = Number(url.searchParams.get(param))
    }
    const { rateLimitEvery, rateLimitBurst, failFrom, failCount, delayMs, badBlobEvery, badCasePage } = config
    return res.end(JSON.stringify({ ...stats, config: { rateLimitEvery, rateLimitBurst, failFrom, failCount, delayMs, badBlobEvery, badCasePage } }))
  }

  const route = url.pathname.replace(/^\/api\/v1\//, '')
  if (req.headers['x-api-key'] !== args.key) {
    stats.served401 += 1
    res.statusCode = 401
    return res.end(JSON.stringify({ message: 'Unauthorized' }))
  }
  stats.requests += 1
  // A download is counted under `blob/raw` (its route names a file).
  const routeKey = route.startsWith('blob/raw/') ? 'blob/raw' : route
  stats.byRoute[routeKey] = (stats.byRoute[routeKey] ?? 0) + 1
  const n = stats.requests
  if (config.rateLimitBurst > 0 || (config.rateLimitEvery > 0 && n % config.rateLimitEvery === 0)) {
    if (config.rateLimitBurst > 0) config.rateLimitBurst -= 1
    stats.served429 += 1
    res.statusCode = 429
    res.setHeader('retry-after', '2')
    return res.end(JSON.stringify({ message: 'Too many requests' }))
  }
  if (config.failFrom > 0 && n >= config.failFrom && n < config.failFrom + config.failCount) {
    stats.served503 += 1
    res.statusCode = 503
    return res.end(JSON.stringify({ message: 'Service unavailable' }))
  }
  if (config.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, config.delayMs))
  if (req.method === 'GET' && route.startsWith('blob/raw/')) {
    stats.blobRequests += 1
    if (config.badBlobEvery > 0 && stats.blobRequests % config.badBlobEvery === 0) {
      stats.served400 += 1
      res.statusCode = 400
      return res.end(JSON.stringify({ type: 'ApiError', code: 'API_VALIDATION_ERROR', message: 'Blob request refused (fake server --bad-blob-every)' }))
    }
    return serveBlob(route, res)
  }
  let body = {}
  try {
    body = raw ? JSON.parse(raw) : {}
  } catch {
    res.statusCode = 400
    return res.end(JSON.stringify({ message: 'Bad JSON' }))
  }
  if (route === 'testcase/find' && !body.map && !body.idOnly) {
    stats.casePages += 1
    if (config.badCasePage > 0 && stats.casePages >= config.badCasePage) {
      stats.served400 += 1
      res.statusCode = 400
      return res.end(JSON.stringify({ type: 'ApiError', code: 'API_VALIDATION_ERROR', message: 'Case page refused (fake server --bad-case-page)' }))
    }
  }
  const result = answer(route, body)
  if (result === null) {
    res.statusCode = 404
    return res.end(JSON.stringify({ message: 'Not found' }))
  }
  if (n % 1000 === 0) console.log(`${new Date().toISOString()} ${n} requests (${stats.served429} × 429, ${stats.served503} × 503)`)
  res.end(JSON.stringify(result))
}

const server = args.http
  ? createHttpServer(handle)
  : createHttpsServer({ cert: readFileSync(args['tls-cert']), key: readFileSync(args['tls-key']) }, handle)
server.listen(config.port, () => {
  // `--port 0` takes a free port: the line below names the one it got.
  config.port = server.address().port
  const main = projects.get(501)
  const textCases = main.cases.filter((c) => c.template === 'TEXT').length
  const files = [...main.blobs.values()].filter((b) => b.blobKey !== '0')
  console.log(
    `fake Testiny on ${args.http ? 'http' : 'https'}://localhost:${config.port} · project 501: ${main.cases.length} cases ` +
      `(${textCases} Text), ${main.folders.length} folders, depth ≤ ${config.depth}, ${main.folderOfCase.size} filed · ` +
      `${files.length} attachments (${Math.round(files.reduce((n, b) => n + b.bytes, 0) / 1048576)} MB), ${main.blobs.size - files.length} inline images · ` +
      `${projects.size} project(s) · generated in ${Date.now() - started} ms`,
  )
})
process.on('SIGINT', () => {
  console.log(`stopping: ${JSON.stringify(stats)}`)
  process.exit(0)
})
