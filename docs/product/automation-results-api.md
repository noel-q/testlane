# Automated results API: posting CI test results to Testlane

> **Who it's for:** the owners of the CI pipelines that write automated test results into Testlane: Vendor A (Testlane Development Organisation, CTMS) and Vendor B (PRODUCT-A, PRODUCT-B), and internal tools such as ProjectHub and Helix. No access to the
> Testlane codebase is needed.
> **Where it goes:** this file, `docs/product/automation-results-api.md`; kept current by any change to
> `POST /api/projects/{projectId}/automation/results`, `POST /api/projects/{projectId}/automation/runs/complete` or
> `GET /api/runs?title=` (VF-40, Automated results ingestion API; WI-158a, JSON results).
> **Checked against:** branch `automation-results-json`, on a Lane 1 copy of Testlane. Every answer below is that copy's
> own, answered to the `curl` line above it; ids, refs and times are that copy's. Tokens are shown as `rly_…` and
> pre-signed URLs end `?X-Amz-…`.
> **Public reference:** the same endpoints for outside readers, with keys, errors and limits, are in
> [`api-reference-v1.md`](api-reference-v1.md), published on BookStack (the Testlane book's API reference chapter).

## Read this first

1. **One call per test run, or per shard.** After the tests finish, the pipeline posts its results with an API token,
   as **JSON** (§2, recommended), as the **JUnit XML** file the framework wrote (§3), or as **Playwright's own JSON
   report** (§3b). Testlane finds or makes the run,
   finds or makes the cases, and records one result per test.
2. **Two ways to name the cases** (JSON, `target`):
   - `automated` (the default, and JUnit's only way): Testlane keeps the pipeline's own cases in **Automated › `<source>`**,
     made on first post and found again by the test's identity.
   - `cases`: each result names an **existing case by its key** (`TC-1234`). Nothing new appears in Test Cases; the
     results land in the cases people already keep, in a run they made (a release run, found by title or id) or one
     Testlane makes. This is what pipelines writing into Testiny runs through the generic API do today.
3. **The token's user needs three project permissions**: create test runs, execute test runs and create test cases. A
   **Project Administrator** role on the project gives all three; an Editor does not.
4. **Up to 500 results** are recorded in the request (200). **501 to 10,000** are recorded by a background job (202):
   poll it. More than 10,000 is refused; split the post.
5. **Shards of one CI job post in parallel** with the same `run.key` (§5): they land in one run. Close it with one call
   when the last shard is in.
6. **Re-posting is safe.** The same results posted again find the same cases and, named the same way, the same run.
   Into a run a person made (or another source's run), a result already recorded follows the project's **Allow editing
   test results** policy (§5).

## 1. Set up once

1. **A service account.** An org admin creates a user for the pipeline (Admin › Users, or `POST /api/users` with
   `silentInvite: true`), named so it reads honestly as the executor of every result, for example "CI origami-api".
   Give it **org role Viewer** and a **Project Administrator project role on the one project it posts to**, nothing
   else: a leaked token then reaches one project only.
2. **Its token.** On **Admin › API Keys**, the admin creates a key that **acts as** the service account, with access
   **Run results** and limited to that one project (WI-188: it can then only upload runs and results, close runs
   and attach files to results, WI-192, and only there, whatever the account's roles), and copies it from the reveal-once dialog (the full token is shown that one time).
   Keep it in the pipeline's secret store.
3. **The project id.** Read it once from `GET /api/projects` with the token (the `id` of the project), or ask a Testlane
   admin. It is a 26-character ULID such as `01M78WP1X1XTS6PJJJJMHGP48F`.

Every route below also answers under `/api/v1/…` (for example `/api/v1/projects/{projectId}/automation/results`).

## 2. The JSON call

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $TESTLANE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @results.json \
  "https://testlane.example.com/api/projects/$TESTLANE_PROJECT_ID/automation/results?format=json"
```

With `format=json` the query takes **only** `format`; everything else goes in the body (another parameter is 400
`VALIDATION_ERROR`: "put source, run and fields in the body"). The body is strict: a member Testlane doesn't know, at any
level, is a 400 naming it, so a typo never passes silently.

### The body

```json
{
  "source": "origami-api",
  "target": "automated",
  "run": { "title": "Nightly", "titlePattern": "%{env_name} nightly", "key": ["run_id"], "milestoneId": "01M78YQ0C0TXEVA51XQM5Q3WBG", "complete": false },
  "fields": { "env_name": "staging", "aut_version": "4.2.0", "run_id": "4711" },
  "results": [
    { "title": "logs in", "path": ["LoginSpec"], "status": "failed", "duration": 1.234, "ts": 1794525600000,
      "error": "expected 200, got 500", "detailMessage": "Error: expected 200\n    at login.spec.ts:12:5",
      "errorLocation": { "file": "login.spec.ts", "line": 12, "column": 5, "step": "submit" },
      "attachments": [ { "file": "login.mp4", "size": 10997 } ] }
  ]
}
```

| Member | Required | Rule | What it does |
|---|---|---|---|
| `source` | yes | 1-32 of `a-z`, `0-9`, `-`, `_` | Names the pipeline: the folder of its own cases (`Automated/<source>`), part of each automated test's identity, the run's Source |
| `target` | no | `automated` (default) or `cases` | How results find their cases (Read this first, 2) |
| `run` | no | an object; every member optional | Which run, and how a new one is made (§5) |
| `run.id` | no | a run id | Write into this run: any active run of the project, manual or automated. Not with `run.key` |
| `run.key` | no | 1-10 field names, each in `fields` | The fields whose values identify the run, so parallel shards join one run (§5) |
| `run.title` | no | 1-500 characters, trimmed | The run to look for by title, and a new run's title (§5) |
| `run.titlePattern` | no | 1-500 characters | A new run's title from the fields: `%{name}` is replaced by the field's value |
| `run.milestoneId` | no | a milestone of the project | A new run goes on this milestone; a joined run keeps its own (`run.milestoneIgnored: true`). A closed milestone is never a refusal: the new run gets no milestone and the results are kept (`run.milestoneIgnored: true, milestoneClosed: true`) |
| `run.complete` | no | `true` or `false` | `true` closes the run after this post's results (§5). Not with attachments |
| `fields` | no | up to 20; name 1-32 of `a-z`, `0-9`, `_`; value 1-255 characters, trimmed | Environment fields shown on the run's Details tab. `env_name` is also the run's Environment |
| `results` | yes | 1 to 10,000 | One per test (below) |

**A result:**

| Member | Required | Rule | What it does |
|---|---|---|---|
| `key` | `cases`: yes | 1-100 characters | `cases`: the case's key (`TC-1234`, any letter case). `automated`: the test's identity, instead of its path and title |
| `title` | without `key`: yes | 1-500 characters | The test's name. `cases` ignores it |
| `path` | no | up to 20 items of 1-255 characters | Where the test sits (file, describe blocks). With `title`, its identity when it has no `key`. `cases` ignores it |
| `status` | yes | `passed`, `pass`, `failed`, `fail`, `blocked`, `skipped`, `skip`, `passed_warn` | `passed_warn` is recorded as **Passed** with the comment "Passed with warning" and the `error` |
| `duration` | no | seconds, ≥ 0 | The result's duration, kept in milliseconds (returned as `durationMs`; shown beside the result in the run's case panel) |
| `ts` | no | epoch milliseconds | When the test ran; ignored if more than 5 minutes in the future (then the time of the post) |
| `error` | no | up to 2,000 characters | The failure's message, first line of the comment |
| `detailMessage` | no | up to 100,000 characters | The stack or details, after a blank line |
| `errorLocation` | no | `{ file, line, column, step }`, each optional | Adds `at <file>:<line>:<column> in step <step>` |
| `attachments` | no | up to 20 per result, 1,000 per post | Files to upload for this result (§6) |
| `steps` | no | `[{ id?, title, status?, duration?, error? }]` | The try's steps, kept with it (§7, attempts): `status` `passed`, `failed`, `skipped` or `blocked` (else none), `duration` in seconds; at most 200 (more become a last step "… N more steps"), titles cut to 500 characters, errors to 2,000. A step without `title` takes its `id`, else "Step n". They are not the case's own steps |
| `fields` | no | strings | Testiny's per-result values for `fieldNames` (below) |

**The comment** on a failed or blocked result (and a skipped one that sends `error`) is `error`, a blank line,
`detailMessage`, a blank line, the location line. If it would be over 65,000 bytes, the location moves up after the
error and the detail is cut, ending `… (cut)`, so the message and the location always survive. A passed result has
no comment.

**Testiny's names** work as aliases, so a converter written for Testiny's `AutomationResults` ports with no renames:
`runGroupBy` is `run.key`, `runTitlePattern` is `run.titlePattern`, `milestoneId` is `run.milestoneId`, and
`fieldNames` with each result's `fields[]` is `fields` (the first result's values, in order). Sending an alias and its
Testlane name together is a 400. Testiny's `projectId`, `useServerTime`, `noSourceCreate` and `noFieldCreate` are
accepted and ignored.

### Example: results into a release run people made (`target: "cases"`)

The release run "Release 4.2 smoke" holds TC-1241 to TC-1243; the pipeline posts five keys.

```json
{ "source": "release-ci", "target": "cases", "run": { "title": "Release 4.2 smoke" },
  "results": [ { "key": "TC-1241", "status": "passed", "duration": 0.5 },
               { "key": "TC-1242", "status": "failed", "duration": 1.5, "error": "expected 200, got 500" },
               { "key": "TC-1243", "status": "blocked", "duration": 2.5 },
               { "key": "TC-1244", "status": "passed", "duration": 3.5 },
               { "key": "TC-1245", "status": "skipped", "duration": 4.5 } ] }
```
```
$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" --data-binary @cases-by-title.json "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/results?format=json"
HTTP 200
```
```json
{
  "data": {
    "run": { "id": "01M78Y31535JH2S6EBA7HGGZHW", "runRef": "RUN-0004", "title": "Release 4.2 smoke", "created": false },
    "source": "release-ci",
    "format": "json",
    "tests": { "total": 5, "duplicates": 0, "unnamed": 0 },
    "cases": { "created": 0, "existing": 5 },
    "results": { "pass": 2, "fail": 1, "blocked": 1, "skip": 1 },
    "written": [
      { "index": 0, "testRunCaseId": "01M78Y315BNFZGRQBJX8HDDY7J", "caseRef": "TC-1241" },
      { "index": 1, "testRunCaseId": "01M78Y315BXHJQ81FAH1SAKEK1", "caseRef": "TC-1242" },
      { "index": 2, "testRunCaseId": "01M78Y315B29PJQJ9JNYE29SWK", "caseRef": "TC-1243" },
      { "index": 3, "testRunCaseId": "01M78Y3RB79C0BVNDJ575ZP6GX", "caseRef": "TC-1244" },
      { "index": 4, "testRunCaseId": "01M78Y3RB7J8GS8JCT4KD3BQ3W", "caseRef": "TC-1245" }
    ],
    "errors": []
  }
}
```

TC-1244 and TC-1245 were added to the run, after the first three. With `target: "cases"`:

- **No case is created, moved, retitled, re-tagged or given an automation status.** An unknown key is that result's
  `CASE_NOT_FOUND`; a case in the Recycle Bin `RECYCLED`; an archived one `CASE_ARCHIVED`. The other results are written.
- A case not yet in the run is added. In a run a person made, a case with a **required custom field left empty** is not
  added: its result is `REQUIRED_FIELDS_UNFILLED` (fill the field or add the case in Testlane, then post again).
- A result a tester already recorded is replaced by the post's; the case's History keeps both.

### Example: the pipeline's own cases (`target: "automated"`)

The answer to the Playwright converter's post (§11): a new run, three new cases in `Automated › playwright-demo`, and
an upload slot per video and screenshot.

```
$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" --data-binary @body.json "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/results?format=json"
HTTP 200
```
```json
{
  "data": {
    "run": { "id": "01M78ZRJ0NAXEES8QHWTY6NSKD", "runRef": "RUN-0021", "title": "Playwright sample", "created": true },
    "source": "playwright-demo",
    "format": "json",
    "tests": { "total": 3, "duplicates": 0, "unnamed": 0 },
    "cases": { "created": 3, "existing": 0 },
    "results": { "pass": 2, "fail": 1, "blocked": 0, "skip": 0 },
    "written": [
      { "index": 0, "testRunCaseId": "01M78ZRJ0S6DZR4WRT0QPXYZQ6", "caseRef": "TC-4456" },
      { "index": 1, "testRunCaseId": "01M78ZRJ0SKRNKBK07YQ8M1SM6", "caseRef": "TC-4457" },
      { "index": 2, "testRunCaseId": "01M78ZRJ0SN89MB5XPC7RM59H0", "caseRef": "TC-4458" }
    ],
    "errors": [],
    "attachments": [
      { "index": 2, "refId": "test-results/login-Login-lands-on-the-dashboard/video.webm", "file": "video.webm",
        "testRunCaseId": "01M78ZRJ0SN89MB5XPC7RM59H0",
        "upload": { "uploadId": "01M78ZRJ5P8E9T2D6PEC5YWPKX", "url": "http://localhost:9000/testlane-lane1/org/01SEED00000000000000000001/project/01M78WP1X1XTS6PJJJJMHGP48F/attachment/01M78ZRJ5P8E9T2D6PEC5YWPKX?X-Amz-…", "method": "PUT", "headers": { "Content-Type": "video/webm" } },
        "complete": { "method": "POST", "path": "/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/attachments",
                      "body": { "entityType": "test_run_case", "entityId": "01M78ZRJ0SN89MB5XPC7RM59H0", "filename": "video.webm", "contentType": "video/webm", "upload": { "uploadId": "01M78ZRJ5P8E9T2D6PEC5YWPKX" } } } }
    ]
  }
}
```

(Trimmed to one of the four slots.) A new case is titled `<path joined with " › "> › <title>` (or, for a result with a
`key`, its `title`, else its key), Automation status "Automated", tag `automated`. **Identity:** a result with a `key`
is found again by the source and the key; one without, by the source, its path and its title, **exactly as a JUnit
test with that class and name**: a pipeline moving from JUnit to JSON (`path: ["LoginSpec"]`, `title: "logs in"` for
`classname="LoginSpec" name="logs in"`) keeps its cases. Renaming a test or changing its key makes a new case next time.

**Retries are tries.** The same identity more than once in one post (a retried test) is one result: the last occurrence
sets it, and every occurrence is kept as an **attempt** of that result, in the order sent, with its own status,
duration, comment and steps (§7). `tests.duplicates` counts the earlier tries.

## 3. The JUnit call

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $TESTLANE_TOKEN" \
  --data-binary @report.xml \
  "https://testlane.example.com/api/projects/$TESTLANE_PROJECT_ID/automation/results?source=origami-api&run=Nightly&field.env_name=staging&field.aut_version=4.2.0"
```

The body is the report file exactly as the framework wrote it (`--data-binary`, so line breaks survive). The target is
always `automated`; `run.id`, `run.key`, the title pattern, the milestone, `complete` and attachments are JSON only.

| Parameter | Required | Rule | What it does |
|---|---|---|---|
| `source` | yes | 1-32 of `a-z`, `0-9`, `-`, `_` | As in JSON |
| `run` | no | 1-500 characters, trimmed | The run title to reuse or create (§5) |
| `format` | no | `junit` (default) or `playwright` (§3b) | |
| `field.<name>` | no, up to 20 | as JSON's `fields` | Environment fields; `field.env_name` is also the run's Environment |

Any other parameter, or one sent twice, is 400 `VALIDATION_ERROR` naming it.

**How a report is read:** root `<testsuites>` or a single `<testsuite>`; every `<testcase>` is one test. **Class:**
`classname`, or the nearest enclosing `<testsuite name>`. **Name:** `name`; a `<testcase>` without one is left out
(`unnamed`). **Status:** a `<failure>` or `<error>` child is fail; else `<skipped>` is skip; else pass. **Comment:** on
fail `[<type>] <message>`, a line break and the element's text, cut to 4,000 characters; on skip the `<skipped
message>`. **Duration:** the `time` attribute (seconds). **Time of the results:** the first `timestamp` on a suite (no
offset means UTC), else the time of the post. **Reruns:** the same class and name twice is one result, the last sets
it, and each occurrence is kept as an attempt (§2, "Retries are tries").
UTF-8; a byte order mark is fine; XML entities from a `<!DOCTYPE>` are never expanded.

## 3b. The Playwright call

A Playwright suite posts the file its JSON reporter writes, as it is, with `format=playwright` and JUnit's query
parameters (`source`, `run`, `field.<name>`). Turn the reporter on in `playwright.config`
(`reporter: [['json', { outputFile: 'results.json' }]]`, next to any other reporter) or on the command line
(`npx playwright test --reporter=json > results.json`), then:

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $TESTLANE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @results.json \
  "https://testlane.example.com/api/projects/$TESTLANE_PROJECT_ID/automation/results?source=origami-ui&run=Nightly&format=playwright&field.env_name=staging"
```

**How the report is read:** every spec runs once per project, and each is one test. **Class:** the file and the
`describe` titles joined with " › ", then ` [<project>]` when the project has a name (`checkout.spec.ts › Checkout
[chromium]`), so two projects running the same spec are two cases. **Name:** the spec's title. **Tries:** the test's
`results`, in `retry` order: the last sets the result and every one is kept as an attempt (§7), so a test that failed
and passed on its retry shows Passed with 2 attempts. **Status:** `passed` pass; `failed`, `timedOut` and
`interrupted` fail; `skipped` skip. **`test.fail()`:** a test marked to fail is read as Playwright's own summary counts
it: a try that fails is **pass** ("Failed as expected (marked test.fail())."), and a try that passes, times out or is
interrupted is **fail** (a pass says "Expected to fail (marked test.fail()), but passed." unless it carries its own
error). **Tests that never started:** a test with no `results` (the run stopped first, for example at `maxFailures` or
`-x`) records no result and is never Skipped: its case is found or made as any test's is, its run case is kept, or
added, as **Not run**, a result it already has is never overwritten, and no attempt is written. The answer counts it in
`results.notRun` and lists it in `notRun` (§4). **Comment:** the error's message, a blank line, its stack (colour codes removed),
cut to 65,000 bytes; a skipped test's skip reason. **Duration** and **time:** each try's `duration` and `startTime`
(a time more than 5 minutes ahead is ignored). **Steps:** each try's top-level `test.step`s with their durations,
failed when they carry an error. **Time of the results:** the report's `stats.startTime`.

**Not read:** `attachments` (the files are on the CI machine, which Testlane can't reach: use the converter in §11 to
upload videos and screenshots), `config` (it holds the machine's paths), `stdout` and `stderr`, nested steps below the
top level, and the blob reporter's output (merge shards with `npx playwright merge-reports --reporter=json` first, or
post each shard with one `run`). A body that isn't JSON, or has no `suites`, is 400 `INVALID_REPORT` ("Not a
Playwright JSON report").

**Recommended fields** for either format (the Testiny pipelines send today, same names): `env_name`,
`env_host`, `env_os_info`, `env_arch`, `aut_version`. The Details tab labels a field by its name with `_` as a space,
first letter capitalised (`env_host` → "Env host").

## 4. The answers

### 200: recorded (500 results or fewer)

As in the examples above, for both formats:

- `run`: the run written to; `created` is false when an existing run was joined. `completed: true` when `run.complete`
  closed it; `milestoneIgnored: true` when a `run.milestoneId` was sent but the run already existed, or the milestone is
  closed (then also `milestoneClosed: true`, and the new run has no milestone).
- `tests`: `total` after duplicates, Playwright tests that never started included (they make cases too, §3b);
  `duplicates` the earlier tries of a result sent more than once (the last one sets the result; every try is kept as
  an attempt);
  `unnamed` (JUnit only) `<testcase>`s without a name.
- `cases`: `created` new cases (`automated` only); `existing` cases found.
- `results`: the results written, by status (`pass`, `fail`, `blocked`, `skip`; `passed_warn` counts as `pass`),
  and `notRun`: the Playwright tests that never started (§3b), which write nothing. `notRun` is in every answer,
  `0` when none.
- **`written`**: one entry per result written, in order: `index` (its position in the posted `results`, from 0; for
  JUnit, the test's position in the report), `testRunCaseId` and `caseRef`. Use `testRunCaseId` with the run-case
  routes, for example to link a Jira defect (§10).
- **`notRun`**: only when a Playwright report has tests that never started, one entry each, in order:
  `{ index, classname, name, testRunCaseId, reason }`, the reason "The run stopped before this test.". Their run cases
  stay Not run, or keep the result an earlier post gave them.
- **`errors`**: the results that got no result, each `{ index, test, code, message }` (§8). One result's error never
  fails the others.
- `attachments`: only when the post declared files (§6).

### 202: queued (501 to 10,000 results)

```
$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" --data-binary @json-1200.json "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/results?format=json"
HTTP 202
```
```json
{ "data": { "jobId": "01M78ZQRES31NWFYWHYY61R3B9", "status": "queued", "tests": { "total": 1200, "duplicates": 0, "unnamed": 0 } } }
```

Poll the job with the **same token** every few seconds until `status` is `succeeded` or `failed`. While it runs, the
answer has the counts only (`phase`, `processed` of `total`, `created`, `errorCount`; `resultEntityId` is the run's id
as soon as the run exists). Once it has finished, it also carries the summary the 200 would have had:

```
$ curl -sS -H "Authorization: Bearer rly_…" "http://localhost:3001/api/bulk-jobs/01M78ZQRES31NWFYWHYY61R3B9"
HTTP 200
```
```json
{
  "data": {
    "id": "01M78ZQRES31NWFYWHYY61R3B9",
    "jobType": "automation_ingest",
    "status": "succeeded",
    "resultEntityId": "01M78ZQWAYZY0DQWKJAVV0KJDX",
    "lastError": null,
    "progressPayload": {
      "phase": "done", "processed": 1200, "total": 1200, "created": 1200, "errorCount": 0,
      "runId": "01M78ZQWAYZY0DQWKJAVV0KJDX",
      "run": { "id": "01M78ZQWAYZY0DQWKJAVV0KJDX", "title": "bug437-json 2026-11-12 22:58 UTC", "runRef": "RUN-0020", "created": true },
      "source": "bug437-json",
      "format": "json",
      "tests": { "total": 1200, "unnamed": 0, "duplicates": 0 },
      "cases": { "created": 1200, "existing": 0 },
      "results": { "fail": 240, "pass": 480, "skip": 240, "blocked": 240, "notRun": 0 },
      "testErrors": []
    }
  }
}
```

(Trimmed: the job also carries `ready`, `startedAt`, `finishedAt` and `createdAt`.) This 1,200-result job took 17 s.

- The per-result errors are under **`testErrors`** (each with its `index`; at most 1,000 kept). The job keeps no
  `written` or `notRun` list (only the `results.notRun` count): read the run's cases (`GET /api/runs/{runId}/cases?projectId=…`) for their ids.
- The run is visible in Test Runs while the job fills it in, 500 results at a time, with a **Receiving results** pill.
- If the job **fails**, `lastError` says why and how to finish ("Re-post the same results with `"run": { "title": … }`
  to complete it"; for JUnit `run=…`). The run keeps what was written; re-posting adds the rest. Into a run a person
  made, the tests already written come back as `RESULT_EDIT_FORBIDDEN` when the edit policy refuses them (§5).
- A post with attachments can't be queued: keep it to 500 results (§6).

## 5. Which run

**Precedence:** `run.id`, else `run.key`, else `run.title`, else a new run.

- **`run.id`:** that run, if it is an active run of the project (manual or automated). Missing or another project's:
  404 `RUN_NOT_FOUND`; closed or archived: 409 `RUN_NOT_EXECUTABLE`; in the Recycle Bin: 409 `RUN_IN_RECYCLE_BIN`;
  being built: 409 `RUN_BUILDING`. All before anything is written.
- **`run.key` (parallel shards):** the values of the named fields identify the run. Every shard of one CI job posts
  **at the same time** with the same `source`, the same `run.key` and the same values; they land in **one run**. A
  shard waits while another is adding its cases to the run (at most 30 s, then 409 `RUN_BUSY`: post again). A run found
  by its key that is no longer active (closed, archived, in the bin) gives the key up, and a new run is made.
- **`run.title`:** `target: "automated"` (and JUnit's `run=`): the newest active automated run **of the same source**
  with exactly that title. `target: "cases"`: the newest active run of the project with exactly that title, manual or
  automated, any source. Titles match **without regard to case or accents**. When titles repeat, use `run.id`.
- **New run:** an automated run (Automated pill, Source and fields on its Details tab), titled from `run.titlePattern`
  if it gives a non-empty title (an unknown `%{name}` is empty), else `run.title`, else `<source> <YYYY-MM-DD HH:mm> UTC`.
  Use the pattern with `run.key`: without a key, a run titled by the pattern isn't found again by `run.title`. It goes on
  `run.milestoneId` when sent (another project's milestone: 404 `MILESTONE_NOT_FOUND`, nothing written).
- **A joined run** keeps its kind and its milestone. An automated run's fields are replaced by a post that sends
  `fields`; a run a person made keeps its own. A post into **its own pipeline's run** (an automated run of the same
  `source`) overwrites its results whatever the project's run policy (**Allow editing test results**) says, so
  re-posting stays safe. Into a run a person made, or another source's automated run, a result already recorded follows
  that policy test by test: when it doesn't let the token's user change it (Never; Admins only below Project
  Administrator), that test comes back in `errors` as `RESULT_EDIT_FORBIDDEN` and isn't written, and the rest of the
  post is. This holds for a re-post with the same status too; a first result is never refused (BUG-356).

### Four shards, one run

```
$ for s in 0 1 2 3; do curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" --data-binary @shard-$s.json "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/results?format=json" & done; wait
```

Each shard's body has `"run": { "key": ["run_id"], "titlePattern": "Nightly %{run_id}" }`, `"fields": { "run_id": "4711",
"env_name": "staging" }` and 50 results. All four answered 200 with
`"run": { "id": "01M78YNSFK4G024A6751QHVHEK", "runRef": "RUN-0010", "title": "Nightly 4711" }`, `created: true` for one
and `false` for three; the run holds the 200 cases in order.

### Closing the run

```
$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" -d '{"source":"origami-api","key":{"run_id":"4711"}}' "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/runs/complete"
HTTP 200
```
```json
{ "data": { "completed": [ { "id": "01M78YNSFK4G024A6751QHVHEK", "runRef": "RUN-0010", "title": "Nightly 4711" } ], "alreadyClosed": [], "notFound": [], "refused": [] } }
```

- The body is `{ "runIds": ["…", …] }` (1-100 ids) or `{ "source": "…", "key": { "name": "value" } }` (the run a
  `run.key` post made with those values). Each run is **closed** (Closed in Test Runs) and gives its key up, so the next
  post with the same values makes a new run.
- `alreadyClosed`: closed or archived runs (they only give the key up). `notFound`: ids not in this project, or the key.
  `refused`: `{ id, code, message }`, for example `JOB_IN_PROGRESS` while a job is still filling the run.
- The token needs the posting permissions and, per run, permission to edit runs (a Project Administrator has both).
- **`"run": { …, "complete": true }`** on a results post does the same after that post's results (after the job, for a
  202): the answer's `run.completed` is `true`. Not with attachments: upload the files first, then call `…/runs/complete`.

### Finding a run by its title

```
$ curl -sS -H "Authorization: Bearer rly_…" "http://localhost:3001/api/runs?projectId=01M78WP1X1XTS6PJJJJMHGP48F&title=release%204.2%20smoke"
HTTP 200
```
returns the run titled "Release 4.2 smoke" (RUN-0004) and nothing for `title=Release%204.2`: the title is matched
exactly (trimmed, any letter case), newest first, with the list's usual `status`, `limit`, `hasMore` and `next`.

## 6. Attachments (videos, screenshots)

1. **Declare** each file with its result: `{ "file": "login.mp4", "size": 10997 }` (`size` in bytes; `file` a name, no
   `/` or `\`; `contentType` optional, else from the extension: `.mp4`, `.webm`, `.png`, `.jpg`, `.jpeg`, `.gif`,
   `.webp`, `.txt`, `.log`, `.json`, `.zip`, anything else `application/octet-stream`; `refId` optional, your own
   reference, returned as sent).
2. **Upload** the bytes: the answer's `attachments` has one entry per declared file, in order, with `index` (its
   result) and an `upload`: `PUT` the bytes to `upload.url` with `upload.headers` (a file over the single-upload size
   gets `upload.multipart` instead: `PUT` each part to its URL and keep each part's `ETag`).
3. **Complete** it: `POST` `complete.body` to `complete.path` with the token (for a multipart upload add `s3UploadId`
   and `parts: [{ partNumber, etag }]` inside `upload`). The answer is 201 and the file shows in the result's
   attachments in Testlane.

```
$ curl -X PUT -H "Content-Type: video/mp4" --data-binary @login.mp4 "http://localhost:9000/testlane-lane1/org/01SEED00000000000000000001/project/01M78WP1X1XTS6PJJJJMHGP48F/attachment/01M78Z623YRXNY9Q852SMRZZP4?X-Amz-…"
HTTP 200
$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" -d '{"entityType":"test_run_case","entityId":"01M78Z623A51JNH2W0NAV1HFKD","filename":"login.mp4","contentType":"video/mp4","upload":{"uploadId":"01M78Z623YRXNY9Q852SMRZZP4"}}' "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/attachments"
HTTP 201
```

- Only on posts of **500 results or fewer** (a larger post with files: 400 `ATTACHMENTS_NEED_SMALL_POST`, nothing
  written). At most 20 files a result and 1,000 a post. The upload URL works for 15 minutes by default; anyone holding it can upload until then, so never log it.
- A file whose result wasn't written gets `error: { code: "RESULT_NOT_WRITTEN" }` and no URL. A refused file (too large,
  over the attachment limit: `FILE_TOO_LARGE`) gets its `error`; its result is still written.
- Videos (`.mp4`, `.webm`) play in Testlane: clicking one on the run case's side panel opens it in a player, with fullscreen and a Download link.

## 7. Where it shows in Testlane

- **Test Cases:** `automated` posts make the folder **Automated** with one sub-folder per source. Users may rename or
  move those cases and folders: Testlane finds a case again by its identity, never by its title or folder, and never
  changes a case it has already made. `cases` posts change nothing in Test Cases. While a source's folder (or, for a new
  source, **Automated**) is in the Recycle Bin, that pipeline's `automated` posts are refused (409 `FOLDER_RECYCLED`)
  until it is restored in Test Cases.
- **Test Runs:** an automated run has an **Automated** pill beside its status (in the run browser and the header) and
  Source and one row per field after Environment on its **Details** tab. The executor of every result is the service
  account. A result's comment holds the error; its attachments hold the uploaded files.
- **Attempts:** every try a post writes is kept as an attempt of its result, numbered from 1 per result: a retried
  test's earlier tries, then the final one, and each later post's tries after those.
  The newest try sets the result when it is posted; a person can set the result afterwards, which adds no attempt.
  `GET /api/runs/{runId}/cases/{runCaseId}/attempts?projectId=…` lists them newest first (status, duration, comment,
  steps, time, executor and a `postId` shared by one post's tries; at most 100, `?before=<attemptNo>` for more), and
  the run reads carry `attemptCount` per run case. On screen, the run case's side panel shows the duration beside the
  result and an **Attempts (n)** section: each try's number, status, duration, time and executor, opening to its error
  (the first 40 lines, then Show all) and its steps.
- **Admin › Automation** (Super Admins): every source a pipeline has posted (per project, with its run count and last
  run) and every field it has sent. A display name set there labels the run's Details tab ("Alpha suite (alpha)",
  "Environment name" for `env_name`); nothing a pipeline sends changes.
- **How long runs are kept:** automated runs stay until someone deletes them, unless a Super Admin sets a retention
  period in Admin › Automation (Off by default; 7, 30, 90 days or 1 year, for the org or per source). Then, once a day,
  automated runs older than the period go to the Recycle Bin (restorable there); a run someone **pinned** on its
  Details tab, a run a post is still filling, and every run of an archived project or a deactivated organisation stay.
  Restoring a run the job moved pins it, so the next pass keeps it. The settings change only from a signed-in browser:
  `PATCH /api/admin/automation/*` answers an API key with 403 `SESSION_REQUIRED`.
- **Audit Trail:** one "Automation ingested" entry per post with the counts and the target, and one "Automation
  completed" entry per run closed through `…/runs/complete` or `run.complete`.
- **Required custom fields** don't block an automated run (its cases are machine-made); a run a person made keeps the
  rule (§2, `REQUIRED_FIELDS_UNFILLED`).

## 8. Errors

The whole request is refused, and nothing is written, with:

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | a member or parameter missing, misspelt, of the wrong type or out of range; `target: "cases"` with a result without `key`; `run.id` with `run.key`; a `run.key` name not in `fields`; `run.complete` with attachments; over 1,000 attachments; a JSON post over 10,000 results. `error.details.issues` names it (for example `results.3.status`) |
| 400 | `INVALID_REPORT` | JSON: the body isn't valid JSON. JUnit: not well-formed XML, or no `<testsuites>`/`<testsuite>` root. Playwright: not JSON, or no `suites` array |
| 400 | `UNSUPPORTED_FORMAT` | `format` is not `json`, `junit` or `playwright` |
| 400 | `EMPTY_REPORT` | JUnit: no `<testcase>` with a name |
| 400 | `REPORT_TOO_LARGE` | JUnit or Playwright: more than 10,000 tests |
| 400 | `ATTACHMENTS_NEED_SMALL_POST` | more than 500 results and any attachment |
| 401 | `UNAUTHORIZED` | no token, or an unknown, revoked or expired one |
| 403 | `INSUFFICIENT_PERMISSIONS` | the token's user lacks one of the three permissions, isn't a member, or the project is archived (checked before the body is read) |
| 403 | `TOKEN_SCOPE` | the key's access level doesn't allow the call: a Read only key posting, or any key used beyond its access (WI-188). A key used on a project outside its list gets 403 `INSUFFICIENT_PERMISSIONS` instead |
| 404 | `RUN_NOT_FOUND` | `run.id` isn't a run of this project |
| 404 | `MILESTONE_NOT_FOUND` | `run.milestoneId` isn't a milestone of this project |
| 409 | `RUN_NOT_EXECUTABLE`, `RUN_IN_RECYCLE_BIN`, `RUN_BUILDING` | `run.id` is closed or archived, in the bin, or still being built |
| 409 | `RUN_BUSY` | another shard held the run key for 30 s; post again |
| 409 | `FOLDER_RECYCLED` | `target` "automated": the folder this source's cases go into (or, for a new source, Automated) is in the Recycle Bin; restore it in Test Cases, then post again. Also before a large post is queued (no 202); a queued job whose folder goes to the bin fails with the same message |
| 409 | `JOB_IN_PROGRESS` | a move, copy, import or add-to-run job is still working on the folder or run; post again when it finishes |
| 413 | `PAYLOAD_TOO_LARGE` | the body is over 20 MB |
| 429 | `RATE_LIMITED` | over the key's budget (1,200 calls a minute, 600 of them writes) or the address's (3,000); wait the seconds in the `Retry-After` header, then post again (WI-189) |
| 503 | `TESTLANE_BUSY` | Testlane's database is busy; post again in a moment |

**Errors your pipeline may see on any call** (not only this endpoint): `429 RATE_LIMITED` with a `Retry-After` header
(seconds to wait before retrying) and `403 TOKEN_SCOPE` (the key's access or project limit; don't retry, use the right
key). Both, with every other code and the retry advice, are on the **Errors and rate limits** page of the public reference
([`api-reference-v1.md`](api-reference-v1.md)).

The error body is `{ "error": { "code", "message", "details"? } }`. Two from the copy:

```
$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" --data-binary @json-bad-status.json "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/results?format=json"
HTTP 400
{ "error": { "code": "VALIDATION_ERROR", "message": "Request validation failed", "details": { …, "issues": [ { "path": [ "results", 0, "status" ], "message": "Invalid enum value. Expected 'passed' | 'pass' | 'failed' | 'fail' | 'blocked' | 'skipped' | 'skip' | 'passed_warn', received 'ok'" } ] } } }

$ curl -sS -X POST -H "Authorization: Bearer rly_…" -H "Content-Type: application/json" --data-binary @key-missing-field.json "http://localhost:3001/api/projects/01M78WP1X1XTS6PJJJJMHGP48F/automation/results?format=json"
HTTP 400
{ "error": { "code": "VALIDATION_ERROR", "message": "run.key names build_no, which is not in fields." } }
```

**Per result** (in `errors`, or the job's `testErrors`; the rest is recorded):

| Code | When | What to do |
|---|---|---|
| `CASE_NOT_FOUND` | `cases`: no case with that key in the project | check the key, post again |
| `RECYCLED` | the case is in the Recycle Bin | restore it, post again |
| `CASE_ARCHIVED` | the case is archived | unarchive it, post again |
| `REQUIRED_FIELDS_UNFILLED` | the case would join a run a person made, with a required field empty | fill the field or add the case in Testlane, post again |
| `CASES_UNAVAILABLE` | the case could not be added to the run | post again |
| `JOB_IN_PROGRESS` | a job is still moving or copying the case's folder | post again when it finishes |
| `RESULT_EDIT_FORBIDDEN` | the result is already recorded in a run a person made (or another source's run), and the project's **Allow editing test results** policy doesn't let the token's user change it | change it in Testlane, or ask an admin |
| `INTERNAL` | a server error, logged on Testlane's side | post again; tell the Testlane team if it repeats |

**Per file** (in `attachments`): `RESULT_NOT_WRITTEN`, `FILE_TOO_LARGE`, or the attachment service's own code.

## 9. Limits

| Limit | Value |
|---|---|
| Body | 20 MB |
| Results per post | 10,000 |
| Recorded in the request | 500 (more is a job, §4) |
| Environment fields | 20 per post; value 255 characters |
| Comment | JSON: 65,000 bytes (detail cut); JUnit: 4,000 characters |
| `error` / `detailMessage` | 2,000 / 100,000 characters |
| Attachments | 20 per result, 1,000 per post, posts of 500 results or fewer; each up to the attachment limit (100 MB by default) |
| Shard wait | 30 s for the run key |
| Time | Testlane's load balancer gives a request 60 s; post larger batches as a job |

## 10. From Testiny to Testlane

**Testiny's Automation CLI:** a pipeline that uploads with it replaces that step with one `curl` (§2 or §3). Its
`--source` is `source`, `--run-name` is `run.title` (JUnit `run=`), each `--field name=value` is a `fields` entry (JUnit
`field.name=value`), with the field names unchanged. A converter that writes Testiny's `AutomationResults` JSON keeps
working: post its output with `format=json` (the aliases in §2). The Testlane token replaces Testiny's API key, the project
id replaces Testiny's project.

**Testiny's generic API calls** (what pipelines writing into Testiny runs do today) map to fewer Testlane calls:

| In Testiny | In Testlane |
|---|---|
| Find the case by its title or id | Its key (`TC-1234`), straight in the result: `target: "cases"` |
| Find the run by its title | `GET /api/runs?projectId=…&title=…` (§5), or `run.title` in the post |
| Create a run, add the cases, set each status, add the comment | **One** JSON post with `target: "cases"` |
| Upload an attachment to a result | The post's `attachments` slots: `PUT`, then `complete` (§6) |
| Link a Jira issue to a result | `POST /api/runs/{runId}/cases/{runCaseId}/defects` with the `testRunCaseId` from `written` |
| Close the run | `POST …/automation/runs/complete`, or `run.complete: true` |

## 11. Playwright to Testlane: a converter to copy

`format=playwright` (§3b) posts the report as it is. This converter is for a pipeline that also uploads each test's
video and screenshots, which only the JSON call can do. A self-contained Node script (Node 18+, no dependencies) that reads Playwright's JSON reporter output
(`reporter: [['json', { outputFile: 'results.json' }]]`) and writes a Testlane body: the title from the test, the path
from the file and `describe` blocks, the status, duration and error (message, stack, location) from its last try, and
each video and screenshot as a declared file.

```js
// Playwright JSON report → Testlane results body. No dependencies (Node 18+).
// Usage: node playwright-to-testlane.mjs results.json body.json [source] [run title]
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, relative } from 'node:path'

const [input = 'results.json', output = 'body.json', source = 'playwright', title] = process.argv.slice(2)
const report = JSON.parse(readFileSync(input, 'utf8'))
const plain = (text = '') => text.replace(/\u001b\[[0-9;]*m/g, '')
const STATUS = { passed: 'passed', failed: 'failed', timedOut: 'failed', interrupted: 'failed', skipped: 'skipped' }

const results = []
function walk(suite, path) {
  const here = suite.title ? [...path, suite.title] : path
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests) {
      const last = test.results.at(-1)
      if (!last) continue
      const result = {
        title: spec.title,
        path: here,
        status: STATUS[last.status] ?? 'blocked',
        duration: last.duration / 1000,
        ts: Date.parse(last.startTime),
      }
      if (last.error) {
        const message = plain(last.error.message)
        result.error = message.split('\n')[0].slice(0, 2000)
        result.detailMessage = plain(last.error.stack ?? message).slice(0, 100000)
        const at = last.errorLocation
        if (at) result.errorLocation = { file: relative(process.cwd(), at.file), line: at.line, column: at.column }
      }
      const files = last.attachments.filter((a) => a.path && (a.name === 'video' || a.name === 'screenshot'))
      if (files.length > 0) {
        result.attachments = files.slice(0, 20).map((a) => ({
          refId: relative(process.cwd(), a.path), // where the file is, so the upload step can find it
          file: basename(a.path),
          size: statSync(a.path).size,
          contentType: a.contentType,
        }))
      }
      results.push(result)
    }
  }
  for (const child of suite.suites ?? []) walk(child, here)
}
for (const suite of report.suites) walk(suite, [])

const body = { source, results }
if (title) body.run = { title }
writeFileSync(output, JSON.stringify(body, null, 2))
console.log(`${results.length} results, ${results.filter((r) => r.attachments).length} with files → ${output}`)
```

Then post it and upload the files (`upload.sh`; needs `TESTLANE_URL`, `TESTLANE_PROJECT` and `TESTLANE_TOKEN`):

```bash
#!/bin/bash
# Post body.json to Testlane, then upload each declared file and complete it.
set -euo pipefail
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data-binary @body.json "$TESTLANE_URL/api/projects/$TESTLANE_PROJECT/automation/results?format=json" > answer.json
node -e '
const a = require("./answer.json").data
for (const s of a.attachments ?? []) {
  if (!s.upload?.url) { console.error(`${s.file}: ${s.error?.code ?? "multipart upload, see the guide"}`); continue }
  console.log([s.refId, s.upload.url, s.upload.headers["Content-Type"], JSON.stringify(s.complete.body), s.complete.path].join("\t"))
}' | while IFS=$'\t' read -r file url type complete path; do
  curl -sS -f -X PUT -H "Content-Type: $type" --data-binary "@$file" "$url"
  curl -sS -f -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
    -d "$complete" "$TESTLANE_URL$path" > /dev/null
  echo "uploaded $file"
done
```

On the copy, with a three-test Playwright project (two passing, one failing, video on, screenshot on failure):

```
$ npx playwright test
$ node playwright-to-testlane.mjs results.json body.json playwright-demo "Playwright sample"
3 results, 3 with files → body.json
$ TESTLANE_URL=http://localhost:3001 TESTLANE_PROJECT=01M78WP1X1XTS6PJJJJMHGP48F TESTLANE_TOKEN=rly_… ./upload.sh
uploaded test-results/login-Login-shows-the-sign-in-form/video.webm
uploaded test-results/login-Login-greets-a-signed-in-user/video.webm
uploaded test-results/login-Login-lands-on-the-dashboard/test-failed-1.png
uploaded test-results/login-Login-lands-on-the-dashboard/video.webm
```

The answer is the `target: "automated"` example in §2: RUN-0021 "Playwright sample", two passed and one failed with
its message and stack in the comment and a duration on each result, and the four files in the results' attachments.
For shards, add `"run": { "key": ["run_id"] }` and a `fields.run_id` your CI sets (its build number) to the body,
and call `…/runs/complete` once after the last shard.
