# Testlane API reference (v1)

The source of the **API reference** chapter in the Testlane book on BookStack. Each `# Page:` line starts one BookStack page;
publish the pages in this order. Every request and answer below is a real call, with ids shortened to `01J…`.

# Page: Getting started with the Testlane API

## What the API is for

The Testlane API lets scripts and CI pipelines work with test runs: find a project and its cases, create a run, record
results, add comments and Jira links, attach screenshots and videos, and close the run. A CI pipeline can also post its
whole test report in one call (see **CI test reports**).

The endpoints in this reference are the public API. They live under `/api/v1` and change only by adding things. Testlane's
web app calls other, unversioned paths; those can change without notice, so don't build on them. An OpenAPI 3.1 file,
`openapi-v1.yaml`, describes exactly these endpoints and loads into Postman, Bruno or a code generator; ask the Testlane team
for it. Where it and this reference differ, this reference is the authority.

## Base URL

```
https://testlane.example.com/api/v1
```

Dev is the live Testlane with real data. Try things in a project made for testing, not in a team's working project.

## Your first call

Make an API key (see **API keys and access**), then ask Testlane who the key acts as:

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/me"
```

```json
{
  "data": {
    "id": "01J…",
    "name": "Service User",
    "email": "ci@example.com",
    "role": "Viewer",
    "roleLevel": 6,
    "roleDefinitionId": "01J…",
    "orgId": "01J…",
    "canImport": false,
    "hasPassword": true,
    "homeOrgId": "01J…",
    "isSuperAdmin": false,
    "org": { "id": "01J…", "slug": "testlane-dev", "name": "Testlane Development Organisation" },
    "canCreateApiTokens": false,
    "apiKey": { "access": "results", "projectIds": ["01J…"] }
  }
}
```

## Conventions

- **JSON in and out.** Send `Content-Type: application/json` with a body. Every answer is either `{ "data": … }` or
  `{ "error": { "code", "message", "details"?, "requestId" } }`. An error's `requestId` is also sent as the
  `X-Request-Id` header.
- **Ids** are 26-character strings. Anything else where an id is expected is a 400 `VALIDATION_ERROR`.
- **Dates** are ISO 8601 in UTC, for example `2026-11-12T23:53:53.000Z`. Dates you send need a time zone offset (`Z` or
  `+01:00`).
- **Safe retries with external ids.** Runs, comments and attachments accept `externalSource` and `externalId`: your own
  name for the record. Sending the same pair again returns the first record with 200 instead of making a second one (201).
  These fields need the import permission, which only organisation administrators hold. A CI key without it gets the
  same safety from the CI report endpoint's run key (see **CI test reports**).

## Paging

Large lists are paged. Send `limit`; while the answer says `"hasMore": true`, send the same request again with the
parameters from `next` added.

| List | Paged by | `limit` | Without `limit` |
| --- | --- | --- | --- |
| A project's cases | `offset` | 1-500 | 100 with an API key |
| Runs | `before` and `beforeId` (newest first) | 1-100 | 20 |
| A run's cases | `offset` | 1-250 | 250 |

Not paged: projects, folders, milestones, a result's comments, and one run (which carries all its cases).

```json
"hasMore": true,
"next": { "offset": 2 },
"total": 3
```

## Versioning

`/api/v1` changes only by adding fields and endpoints, so ignore fields you don't know. A change that breaks callers would
come as `/api/v2`, with notice.

# Page: API keys and access

## Making a key

An organisation administrator makes keys on **Admin › API Keys**, acting as any user they manage. Users whose role
allows it make their own on **My Account › API keys**. The full key (`rly_…`) is shown once, when it is made: store it
in your pipeline's secret store. A key can have an expiry date and can be revoked at any time on the same page.

## Sending the key

Send the key on every call, in the `Authorization` header and nowhere else:

```
Authorization: Bearer rly_…
```

A key in a URL or a cookie is ignored (401).

## Access levels

Each key is made with one access level. It can't be changed later: revoke the key and make another.

| Access | What the key may call |
| --- | --- |
| **Full** | Everything its user may do through the API |
| **Read only** | `GET` and `HEAD` calls only |
| **Run results** | Every endpoint in this reference, with two limits (below) |

A **Run results** key reaches every endpoint in this reference, reads included: it can create runs, add cases to them,
record results, post test reports, comment, link Jira issues and close runs. Two limits: it can close a run
(`PATCH /runs/{runId}` with `status: "sealed"`) but not archive, reopen or rename it, and it attaches files only to
results (`test_run_case`, `run_step_result`), not to test cases or defects. It can't call anything outside this
reference, such as creating or editing test cases or plans. Give it to a pipeline you trust with the project's runs.

The key's user's role still applies on top: a key never does more than its user. A call beyond the key's access answers
403 `TOKEN_SCOPE`:

```json
{ "error": { "code": "TOKEN_SCOPE", "message": "This API key is read only." } }
```

## Project limits

A key reaches all the projects its user can reach, or only the projects chosen when it was made (up to 50). A limited key
also can't call organisation-level endpoints (users, administration) and can't clone a project, and a Testiny import it
starts adds no users to the organisation (BUG-469). A project outside its
list answers exactly as a project the user can't reach (403 `INSUFFICIENT_PERMISSIONS` or 404), so a key can't find
out which projects exist.

## What no key can do

Some actions need a signed-in browser and answer 403 `SESSION_REQUIRED` to any key: managing keys, setting passwords,
changing roles, permissions or email addresses, and switching organisation. A key can't create, re-invite or grant
Administrator or Super Admin (403 `TOKEN_ROLE_CEILING`). None of the endpoints in this reference is affected.

## Which organisation a key uses

A key always acts in its user's own organisation, whatever organisation that user has open in the browser.

## Recommended set-up for CI

1. A service user for the pipeline, named so it reads honestly as the executor of every result (for example
   "CI checkout-ui"), with organisation role Viewer and, on the project, a role that may create and execute runs
   (Project Administrator does; the built-in Editor can't create runs). The CI report endpoint also needs Create test
   cases.
2. A **Run results** key acting as that user, limited to that one project. A leaked key then reaches one project, and
   only its runs and results.

## Check a key

`GET /api/v1/me`

Who the key acts as, its organisation, and the key's own access and projects. Access: any. Needs: nothing.

The answer is shown under **Your first call**. `apiKey.projectIds` is `null` for a key that reaches all its user's
projects. With a Read only key:

```json
"apiKey": { "access": "read", "projectIds": null }
```

Errors you may see: 401 `UNAUTHORIZED` (no key, an unknown, revoked or expired key, or a deactivated user).

# Page: Errors and rate limits

## The error envelope

Every error has a `code` you can rely on and a `message` you can show or log:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": { "formErrors": [], "fieldErrors": { "name": ["String must contain at least 1 character(s)"] } },
    "requestId": "3f9c2a1b04d7"
  }
}
```

`details` comes with validation errors: `fieldErrors` names each wrong field. Some endpoints add `details.issues`, a list
of `{ path, message }`. Every error carries `requestId` (12 hex characters), the same value as its `X-Request-Id`
header: quote it when you report a problem. A 500 also carries `details.errorId`, the same value as `requestId`.

## Error codes

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | A missing or wrong field or parameter; `details` says which |
| 400 | `INVALID_JSON` | The body isn't valid JSON |
| 401 | `UNAUTHORIZED` | No key, or an unknown, revoked or expired key, or the key's user is deactivated |
| 403 | `INSUFFICIENT_PERMISSIONS` | The key's user lacks the permission, or can't reach the project |
| 403 | `TOKEN_SCOPE` | Beyond the key's access level or project limit: "This API key is read only.", "This API key can only upload runs and results.", "This API key can only close a run, not change it otherwise.", "This API key can only attach files to run results." or "This API key is limited to some projects and can't use this endpoint." (also a limited key cloning a project). Don't retry: use a key with the right access |
| 403 | `SESSION_REQUIRED` | Needs a signed-in browser (never on these endpoints) |
| 403 | `TOKEN_ROLE_CEILING` | A key can't create or grant Administrator or Super Admin (never on these endpoints) |
| 404 | `PROJECT_NOT_FOUND`, `RUN_NOT_FOUND`, `CASE_NOT_FOUND`, `MILESTONE_NOT_FOUND`, `PLAN_NOT_FOUND`, `JOB_NOT_FOUND` | Not there, or not in this project |
| 409 | `RUN_NOT_EXECUTABLE` | The run is closed or archived: results can't change |
| 409 | `RUN_BUILDING` | The run is still being built in the background |
| 409 | `RUN_IN_RECYCLE_BIN` | The run was deleted |
| 409 | `JOB_IN_PROGRESS` | A background job is already working on this run |
| 409 | `RUN_BUSY` | Another report is being written into the same run; try again |
| 413 | `PAYLOAD_TOO_LARGE` | The body is over 20 MB |
| 413 | `FILE_TOO_LARGE` | An attachment is over 100 MB |
| 429 | `RATE_LIMITED` | Too many calls (below) |
| 500 | `INTERNAL_ERROR` | Testlane failed; quote `requestId` (the same as `details.errorId`) |
| 503 | `TESTLANE_BUSY` | Testlane is overloaded for a moment; try again shortly |

Each endpoint lists the codes particular to it.

## Rate limits

| Limit | Calls a minute |
| --- | --- |
| Per key, all calls | 1,200 |
| Per key, writes (anything but `GET` and `HEAD`) | 600 |
| Per network address, all keys together | 3,000 |

Over a limit, Testlane answers 429 with a `Retry-After` header (whole seconds):

```
HTTP/1.1 429 Too Many Requests
Retry-After: 58
```

```json
{ "error": { "code": "RATE_LIMITED", "message": "Too many requests for this API key. Try again in 58 seconds." } }
```

The limits are approximate: Testlane counts them on each of its servers separately, in one-minute windows.

## Retrying

- 429: wait for `Retry-After`, then retry.
- 503 `TESTLANE_BUSY` and 409 `RUN_BUSY`: retry after a few seconds, backing off.
- 409 `JOB_IN_PROGRESS` and `RUN_BUILDING`: retry once the background job has ended (see **Poll a background job**).
- Any other 4xx: don't retry; fix the request.

# Page: Projects, folders, milestones and cases

## List projects

`GET /api/v1/projects`

The projects the key reaches. Access: any. Needs: nothing.

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `permission` | text | no | Only active projects where the key's user holds this permission, for example `testRuns.create` |
| `externalSource`, `externalId` | text | no | Both or neither: the project with that external id |

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/projects"
```

```json
{
  "data": {
    "projects": [
      {
        "id": "01J…",
        "slug": "api-demo",
        "name": "API Demo",
        "description": null,
        "status": "active",
        "settings": null,
        "externalSource": null,
        "externalId": null,
        "createdByImport": false
      }
    ]
  }
}
```

The project key shown in Testlane (`API-DEMO`) is the `slug` in capitals. Errors you may see: 400 `VALIDATION_ERROR` (an
unknown `permission`, or one external id field without the other).

## List folders

`GET /api/v1/projects/{projectId}/folders`

A project's folders, for creating a run from a folder. Access: any. Needs: View test cases.

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `externalSource`, `externalId` | text | no | Both or neither: the folder with that external id |

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/projects/01J…/folders"
```

```json
{
  "data": {
    "folders": [
      {
        "id": "01J…",
        "projectId": "01J…",
        "parentId": null,
        "name": "Checkout",
        "description": null,
        "position": 0,
        "externalSource": null,
        "externalId": null,
        "caseCount": 3
      }
    ],
    "unfiledCount": 0,
    "totalCount": 3
  }
}
```

Errors you may see: 404 `PROJECT_NOT_FOUND`, 403 `INSUFFICIENT_PERMISSIONS`.

## List milestones

`GET /api/v1/projects/{projectId}/milestones`

A project's milestones, for linking a run. Access: any. Needs: View test runs.

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/projects/01J…/milestones"
```

```json
{
  "data": {
    "milestones": [
      {
        "id": "01J…",
        "projectId": "01J…",
        "ref": "MS-14",
        "title": "Release 4.2",
        "description": null,
        "startAt": "2026-12-01T09:00:00.000Z",
        "dueAt": "2026-12-31T17:00:00.000Z",
        "dueDate": "2026-12-31",
        "status": "active",
        "closedAt": null,
        "closedBy": null,
        "closedByName": null,
        "createdBy": "01J…",
        "createdByName": "Service User",
        "createdAt": "2026-11-12T23:53:48.000Z",
        "updatedAt": "2026-11-12T23:53:48.000Z",
        "externalSource": null,
        "externalId": null,
        "runs": { "total": 3, "manual": 2, "automated": 1 },
        "runCount": 3
      }
    ],
    "counts": { "all": 1, "open": 1, "closed": 0 }
  }
}
```

Not paged. `dueDate` is the UTC date of `dueAt`; `runs` leaves recycled runs out; `counts` covers the whole project,
whatever the filters. Optional query: `status` (`open` or `closed`), `q` (part of the title or the ID, any case),
`sort` (`dueAt`, `startAt`, `title`, `ref`, `createdAt` or `status`) and `order` (`asc` or `desc`; empty values last
either way); with no `sort`, dated milestones come first by due date, then by title. It also takes `externalSource` and
`externalId` (both or neither). Errors you may see: 404 `PROJECT_NOT_FOUND`, 403
`INSUFFICIENT_PERMISSIONS`.

## Find cases

`GET /api/v1/projects/{projectId}/cases`

A project's test cases: by folder, keyword or external id. Paged. Access: any. Needs: View test cases.

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `folderId` | id, `__unfiled__` or `__archived__` | no | One folder's cases. `__unfiled__` is the cases in no folder, which the app calls **No folder** |
| `keyword` | text, up to 200 | no | Matches the title and text |
| `externalSource`, `externalId` | text | no | Both or neither: the case with that external id; other filters are ignored and the answer isn't paged |
| `statusChip` | `all`, `pass`, `fail`, `blocked`, `not_run`, `skip` | no | By last result |
| `includeArchived` | `true` or `false` | no | Archived cases too |
| `sortBy`, `sortDir` | `title`, `priority`, `updatedAt`; `asc`, `desc` | no | Order |
| `limit` | 1-500 | no | 100 when left out |
| `offset` | 0 or more | no | From `next.offset` |

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/projects/01J…/cases?folderId=01J…&limit=2"
```

```json
{
  "data": {
    "cases": [
      {
        "id": "01J…",
        "caseRef": "TC-1",
        "projectId": "01J…",
        "folderId": "01J…",
        "title": "Pay by card",
        "priority": "medium",
        "type": "functional",
        "lastResult": "not_run",
        "lastExecutedAt": null,
        "externalSource": null,
        "externalId": null,
        "automationStatus": "manual",
        "tags": []
      },
      { "id": "01J…", "caseRef": "TC-2", "title": "Pay by invoice" }
    ],
    "hasMore": true,
    "next": { "offset": 2 },
    "total": 3
  }
}
```

Each case has more fields than shown (steps, description, owner, dates). `caseRef` is the key people see in Testlane
(`TC-1`); the CI report endpoint finds cases by it. Errors you may see: 400 `VALIDATION_ERROR`, 404 `PROJECT_NOT_FOUND`.

# Page: Test runs and results

## Create a run

`POST /api/v1/runs`

A new run from case ids, a folder or a plan. Access: Full or Run results. Needs: Create test runs.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `projectId` | id | yes | |
| `caseIds` | ids | one of these three | The cases to run |
| `folderId` | id or `__unfiled__` | one of these three | Every case in that folder |
| `testPlanId` | id | one of these three | The plan's cases |
| `name` | text, 1-500 | no | The run's title |
| `environment` | text, 1-100 | no | |
| `description` | text | no | |
| `milestoneId` | id | no | Links the run to a milestone |
| `assigneeIds` | ids | no | |
| `externalSource`, `externalId` | text | no | Needs the import permission; a repeat returns the first run (200) |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"projectId":"01J…","name":"Nightly 2026-11-12","environment":"staging","caseIds":["01J…","01J…"],"milestoneId":"01J…"}' \
  "https://testlane.example.com/api/v1/runs"
```

```json
{
  "data": {
    "id": "01J…",
    "runRef": "RUN-0001",
    "title": "Nightly 2026-11-12",
    "status": "active",
    "caseCount": 2,
    "stepCount": 0,
    "environment": "staging",
    "createdAt": "2026-11-12T23:53:53.098Z",
    "testPlanId": null,
    "projectId": "01J…",
    "parentRunId": null,
    "externalSource": null,
    "externalId": null
  }
}
```

A new run answers 201. A run of 1,000 cases or more is built in the background: the answer is 202
`{ "jobId", "status", "caseCount" }`; poll the job (see **Poll a background job**). Errors you may see: 400 `PLAN_EMPTY`
(no cases, folder or plan), 400 `CASES_UNAVAILABLE`, 404 `MILESTONE_NOT_FOUND`, 404 `PLAN_NOT_FOUND`, 409
`MILESTONE_CLOSED` (the milestone is closed).

## Add cases to a run

`POST /api/v1/runs/{runId}/cases`

Adds cases to an active run. Access: Full or Run results. Needs: Create test runs.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `projectId` | id | yes | |
| `caseIds` | ids | one of these | The cases to add |
| `scope` | `"project"` or `{ "folderId": id }` | one of these | A whole project or folder |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"projectId":"01J…","caseIds":["01J…"]}' \
  "https://testlane.example.com/api/v1/runs/01J…/cases"
```

```json
{
  "data": {
    "addedCount": 1,
    "stepCount": 0,
    "alreadyPresentCount": 0,
    "skippedMissingRequired": { "count": 0, "refs": [] },
    "skippedUnavailable": 0
  }
}
```

Adding 1,000 cases or more answers 202 with a job. Errors you may see: 409 `RUN_NOT_EXECUTABLE` (the run is closed), 409
`RUN_BUILDING`, 409 `JOB_IN_PROGRESS`, 404 `RUN_NOT_FOUND`.

## List runs

`GET /api/v1/runs?projectId={projectId}`

A project's runs, newest first. Paged. Access: any. Needs: View test runs.

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `projectId` | id | yes | |
| `status` | `active`, `sealed` (closed), `archived` | no | |
| `title` | text, 1-500 | no | Only runs with exactly this title |
| `externalSource`, `externalId` | text | no | Both or neither: the run with that external id |
| `limit` | 1-100 | no | 20 when left out |
| `before`, `beforeId` | date, id | no | From `next` |

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/runs?projectId=01J…&title=Nightly%202026-11-12"
```

```json
{
  "data": {
    "runs": [
      {
        "id": "01J…",
        "runRef": "RUN-0001",
        "title": "Nightly 2026-11-12",
        "status": "active",
        "environment": "staging",
        "milestoneId": "01J…",
        "createdBy": "01J…",
        "createdByName": "Service User",
        "createdAt": "2026-11-12T23:53:53.000Z",
        "externalSource": null,
        "externalId": null,
        "isAutomated": false,
        "caseCounts": { "total": 3, "passed": 0, "failed": 0, "blocked": 0, "skipped": 0, "notRun": 3 }
      }
    ],
    "hasMore": false,
    "next": null
  }
}
```

Each run also carries its cases and recent events. Errors you may see: 403 `INSUFFICIENT_PERMISSIONS` (also for a project
the key can't reach), 400 `VALIDATION_ERROR`.

## Get one run

`GET /api/v1/runs/{runId}?projectId={projectId}`

One run with every case in it. Access: any. Needs: View test runs.

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/runs/01J…?projectId=01J…"
```

```json
{
  "data": {
    "id": "01J…",
    "runRef": "RUN-0001",
    "title": "Nightly 2026-11-12",
    "status": "active",
    "environment": "staging",
    "createdByName": "Service User",
    "milestoneId": "01J…",
    "projectId": "01J…",
    "isAutomated": false,
    "caseCounts": { "total": 3, "passed": 0, "failed": 0, "blocked": 0, "skipped": 0, "notRun": 3 },
    "testRunCases": [
      { "testRunCaseId": "01J…", "originalTestCaseId": "01J…", "caseRef": "TC-1" }
    ]
  }
}
```

For a large run, page through **List a run's cases** instead. Errors you may see: 404 `RUN_NOT_FOUND` (also when the run is
in another project).

## List a run's cases

`GET /api/v1/runs/{runId}/cases?projectId={projectId}`

The run's cases with each one's `testRunCaseId` (needed to record a result) and current result. Paged. Access: any. Needs:
View test runs.

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `projectId` | id | yes | |
| `result` | `not_run`, `pass`, `fail`, `blocked`, `skip`, or a comma-separated list | no | |
| `q` | text, up to 200 | no | Search titles |
| `limit` | 1-250 | no | 250 when left out |
| `offset` | 0 or more | no | From `next.offset` |

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/runs/01J…/cases?projectId=01J…&limit=2"
```

```json
{
  "data": {
    "memberships": [
      {
        "testRunCaseId": "01J…",
        "testCaseId": "01J…",
        "caseRef": "TC-1",
        "title": "Pay by card",
        "folderName": "Checkout",
        "status": "not_run",
        "comment": null,
        "executedBy": null,
        "executedAt": null,
        "durationMs": null,
        "defects": []
      },
      { "testRunCaseId": "01J…", "caseRef": "TC-2", "title": "Pay by invoice", "status": "not_run" }
    ],
    "total": 3,
    "hasMore": true,
    "next": { "offset": 2 },
    "folderCounts": { "01J…": 3 },
    "unfiledCount": 0
  }
}
```

Errors you may see: 404 `RUN_NOT_FOUND`.

## Record one result

`POST /api/v1/runs/{runId}/cases/{runCaseId}/result`

Records or clears one case's result. Access: Full or Run results. Needs: Execute test runs.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `status` | `pass`, `fail`, `blocked`, `skip`, `not_run` | yes, unless you send only `comment` | `not_run` clears the result |
| `comment` | text | no | Shown with the result (error text, for example); `null` clears it |

Send only `comment` (no `status`) to change the note alone: the result, who recorded it, when, and an automated result's
duration stay as they were.

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"status":"fail","comment":"Card declined: expected 200, got 502"}' \
  "https://testlane.example.com/api/v1/runs/01J…/cases/01J…/result"
```

```json
{
  "data": {
    "testRunCaseId": "01J…",
    "testRunId": "01J…",
    "projectId": "01J…",
    "status": "fail",
    "comment": "Card declined: expected 200, got 502",
    "executedBy": "01J…",
    "executedAt": "2026-11-12T23:53:53.191Z",
    "updatedAt": "2026-11-12T23:53:53.191Z"
  }
}
```

The result is recorded as the key's user, now (a comment-only call keeps the existing executor and time). Errors you may see: 409 `RUN_NOT_EXECUTABLE` (the run is closed), 404
`CASE_NOT_FOUND`, 403 `RESULT_EDIT_FORBIDDEN` (the project doesn't allow changing a recorded result).

```json
{ "error": { "code": "RUN_NOT_EXECUTABLE", "message": "Cannot update results on run with status 'sealed'. Only active runs accept result changes." } }
```

## Record many results

`POST /api/v1/runs/{runId}/import/results`

Records up to 500 results in one call, with who ran each and when. Access: Full or Run results. Needs: the import
permission (organisation administrators only) and Execute test runs. Without the import permission, post a test report
instead (see **CI test reports**): it records many results with Run results permissions.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `items` | list, 1-500 | yes | One per result |
| `items[].testRunCaseId` | id | yes | From **List a run's cases** |
| `items[].status` | `pass`, `fail`, `blocked`, `skip` | yes | |
| `items[].executedAt` | date | yes | |
| `items[].executedBy` | user id | yes | A user of the organisation |
| `items[].comment` | text | no | |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"items":[{"testRunCaseId":"01J…","status":"pass","executedAt":"2026-11-12T21:05:00Z","executedBy":"01J…","comment":"Recorded by the nightly job"}]}' \
  "https://testlane.example.com/api/v1/runs/01J…/import/results"
```

```json
{
  "data": {
    "total": 1,
    "created": 0,
    "updated": 1,
    "existing": 0,
    "errors": 0,
    "items": [{ "index": 0, "status": "updated", "id": "01J…" }]
  }
}
```

Without the import permission:

```json
{ "error": { "code": "INSUFFICIENT_PERMISSIONS", "message": "This needs the import permission (org admins only)." } }
```

Errors you may see: 409 `RUN_NOT_EXECUTABLE`, 404 `RUN_NOT_FOUND`, 413 `PAYLOAD_TOO_LARGE`. Per item: an item onto a
result already recorded (the run case or any of its steps not `not_run`) answers `RESULT_EDIT_FORBIDDEN` when the
project's **Allow editing test results** policy doesn't let you change it (under Never, anyone but a Super Admin); that
item writes nothing and the others go on (BUG-356).

## Read a result's comments

`GET /api/v1/runs/{runId}/cases/{runCaseId}/comments`

A result's comments, oldest first. Access: any. Needs: View test runs.

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/runs/01J…/cases/01J…/comments"
```

```json
{
  "data": {
    "comments": [
      {
        "id": "01J…",
        "testRunCaseId": "01J…",
        "authorId": "01J…",
        "authorName": "Service User",
        "authorIsActive": true,
        "content": "Gateway timed out after 30 s; see the attached video.",
        "createdAt": "2026-11-12T23:53:53.000Z",
        "updatedAt": "2026-11-12T23:53:53.000Z",
        "isDeleted": false,
        "externalSource": null,
        "externalId": null
      }
    ]
  }
}
```

Errors you may see: 404 `RUN_NOT_FOUND`, 404 `CASE_NOT_FOUND`.

## Read a result's attempts

`GET /api/v1/runs/{runId}/cases/{runCaseId}/attempts?projectId={projectId}`

Every try a CI post recorded for a result, newest first: a retried test's earlier tries, then each later post's.
The newest try sets the result when it is posted; a person can set the result afterwards, which adds no attempt.
At most 100 a page; pass `before={attemptNo}` from `next` for older ones. Access: any. Needs: View test runs.

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/runs/01J…/cases/01J…/attempts?projectId=01J…"
```

```json
{
  "data": {
    "attempts": [
      {
        "attemptNo": 2,
        "status": "pass",
        "durationMs": 1200,
        "comment": null,
        "steps": [],
        "executedAt": "2026-11-13T03:58:27.000Z",
        "executedBy": { "id": "01J…", "name": "CI Pipeline" },
        "postId": "01J…"
      },
      {
        "attemptNo": 1,
        "status": "fail",
        "durationMs": null,
        "comment": "boom",
        "steps": [
          { "title": "open", "status": "pass", "durationMs": null, "error": null },
          { "title": "click", "status": "fail", "durationMs": null, "error": null }
        ],
        "executedAt": "2026-11-13T03:58:27.000Z",
        "executedBy": { "id": "01J…", "name": "CI Pipeline" },
        "postId": "01J…"
      }
    ],
    "next": null
  }
}
```

`postId` is shared by the tries of one post. Errors you may see: 404 `RUN_NOT_FOUND`, 404 `MEMBERSHIP_NOT_FOUND`.

## Add a comment to a result

`POST /api/v1/runs/{runId}/cases/{runCaseId}/comments`

Adds a comment to a result, for example a stack trace. Access: Full or Run results. Needs: Execute test runs.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `content` | text, 1-65,535 | yes | |
| `externalSource`, `externalId` | text | no | Needs the import permission; a repeat returns the first comment (200) |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"content":"Gateway timed out after 30 s; see the attached video."}' \
  "https://testlane.example.com/api/v1/runs/01J…/cases/01J…/comments"
```

The answer is 201 with the comment, as in **Read a result's comments**. Errors you may see: 409 `RUN_NOT_EXECUTABLE`, 409
`RUN_BUILDING`, 404 `CASE_NOT_FOUND`.

## Link a Jira issue to a result

`POST /api/v1/runs/{runId}/cases/{runCaseId}/defects`

Links an issue (by its key, with an optional link) to a result. Access: Full or Run results. Needs: Edit defects.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `projectId` | id | yes | |
| `defectRef` | text, 1-100 | yes | The issue key, for example `PAY-311` |
| `defectUrl` | URL, up to 500 | no | |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"projectId":"01J…","defectRef":"PAY-311","defectUrl":"https://example.atlassian.net/browse/PAY-311"}' \
  "https://testlane.example.com/api/v1/runs/01J…/cases/01J…/defects"
```

```json
{
  "data": {
    "id": "01J…",
    "testRunCaseId": "01J…",
    "defectRef": "PAY-311",
    "defectId": null,
    "defectUrl": "https://example.atlassian.net/browse/PAY-311",
    "linkedBy": "01J…",
    "linkedAt": "2026-11-12T23:53:53.000Z",
    "unlinkedAt": null,
    "unlinkedBy": null
  }
}
```

Every call adds a link (201); sending it twice makes two. Errors you may see: 404 `RUN_NOT_FOUND`, 404 `CASE_NOT_FOUND`, 409
`RUN_BUILDING`.

## Attach a file: ask for an upload

`POST /api/v1/projects/{projectId}/attachments/uploads`

Step 1 of 3: Testlane answers with a link to upload the file to. Access: Full or Run results. Needs: Upload attachments.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `entityType` | `test_run_case` | yes | A result (`run_step_result` also works; `test_case` and `defect` with a Full key only) |
| `entityId` | id | yes | The `testRunCaseId` |
| `filename` | text, 1-500 | yes | |
| `contentType` | text | yes | For example `video/mp4` or `image/png` |
| `sizeBytes` | number | yes | Up to 100 MB |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"entityType":"test_run_case","entityId":"01J…","filename":"checkout.mp4","contentType":"video/mp4","sizeBytes":40}' \
  "https://testlane.example.com/api/v1/projects/01J…/attachments/uploads"
```

```json
{
  "data": {
    "uploadId": "01J…",
    "url": "https://…",
    "method": "PUT",
    "headers": { "Content-Type": "video/mp4" }
  }
}
```

**Step 2:** `PUT` the file's bytes to `url`, with exactly the `headers` given and no API key:

```bash
curl -sS -X PUT -H "Content-Type: video/mp4" --data-binary @checkout.mp4 "<url>"
```

The link works for a limited time (15 minutes by default), for that size and type only. Errors you may see: 413
`FILE_TOO_LARGE`, 409 `RUN_NOT_EXECUTABLE` (the run is closed).

**Files over 32 MB** get `multipart` instead of `url`: the size of each part, one link per part, and an `s3UploadId` to
send back in step 3. A 35 MB video:

```json
{
  "data": {
    "uploadId": "01J…",
    "multipart": {
      "s3UploadId": "ZmI0MWRk…",
      "partSize": 8388608,
      "parts": [
        { "partNumber": 1, "url": "https://…" },
        { "partNumber": 2, "url": "https://…" },
        { "partNumber": 3, "url": "https://…" },
        { "partNumber": 4, "url": "https://…" },
        { "partNumber": 5, "url": "https://…" }
      ]
    }
  }
}
```

`PUT` part 1 (the file's first `partSize` bytes) to its link, part 2 (the next `partSize` bytes) to the next, and so on;
the last part is the rest. Send no headers and no API key. Keep the `ETag` header of each part's answer:

```bash
split -b 8388608 long-run.mp4 part.     # part.aa, part.ab, … in order
curl -sS -X PUT --data-binary @part.aa -D - -o /dev/null "<parts[0].url>" | grep -i '^etag'
# ETag: "0060f6593824eacb6d4b9785b315167c"
```

## Attach a file: complete the upload

`POST /api/v1/projects/{projectId}/attachments`

Step 3 of 3: makes the uploaded file an attachment of the result. Access: Full or Run results. Needs: Upload attachments.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `entityType`, `entityId`, `filename`, `contentType` | as in step 1 | yes | |
| `upload.uploadId` | id | yes | From step 1 |
| `upload.s3UploadId` | text | multipart only | `multipart.s3UploadId` from step 1 |
| `upload.parts` | list of `{ partNumber, etag }` | multipart only | Every part, with the `ETag` its `PUT` answered |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"entityType":"test_run_case","entityId":"01J…","filename":"checkout.mp4","contentType":"video/mp4","upload":{"uploadId":"01J…"}}' \
  "https://testlane.example.com/api/v1/projects/01J…/attachments"
```

```json
{
  "data": {
    "id": "01J…",
    "projectId": "01J…",
    "entityType": "test_run_case",
    "entityId": "01J…",
    "filename": "checkout.mp4",
    "contentType": "video/mp4",
    "sizeBytes": 40,
    "uploadedBy": "01J…",
    "uploadedAt": "2026-11-12T23:53:53.000Z",
    "externalSource": null,
    "externalId": null
  }
}
```

For a multipart upload, send `s3UploadId` and every part:

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"entityType":"test_run_case","entityId":"01J…","filename":"long-run.mp4","contentType":"video/mp4","upload":{"uploadId":"01J…","s3UploadId":"ZmI0MWRk…","parts":[{"partNumber":1,"etag":"\"0060f659…\""},{"partNumber":2,"etag":"\"0060f659…\""},{"partNumber":3,"etag":"\"0060f659…\""},{"partNumber":4,"etag":"\"0060f659…\""},{"partNumber":5,"etag":"\"1dc97192…\""}]}}' \
  "https://testlane.example.com/api/v1/projects/01J…/attachments"
```

The answer is 201 with the attachment (`"sizeBytes": 36700160` here). Without `s3UploadId` the parts are never joined and
the answer is 409:

```json
{ "error": { "code": "UPLOAD_NOT_FOUND", "message": "No uploaded file was found for this upload id." } }
```

Completing the same upload again answers 200 with the same attachment. Errors you may see: 409 `UPLOAD_NOT_FOUND` (also
when a multipart upload is completed without `s3UploadId`), 413 `FILE_TOO_LARGE`.

## Close a run

`PATCH /api/v1/runs/{runId}`

Closes a run (`status: "sealed"`), renames it or links a milestone. Access: Full, or Run results to close only (`status: "sealed"` and nothing else, and not an archived run: on an archived run that is Unarchive). Needs: Edit test runs.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `projectId` | id | yes | |
| `status` | `active`, `sealed`, `archived` | no | `sealed` closes the run; results can't change after |
| `title` | text, 1-500 | no | |
| `description` | text | no | |
| `milestoneId` | id or `null` | no | |
| `dueDate` | date or `null` | no | |

```bash
curl -sS -X PATCH -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"projectId":"01J…","status":"sealed"}' \
  "https://testlane.example.com/api/v1/runs/01J…"
```

```json
{
  "data": {
    "id": "01J…",
    "runRef": "RUN-0001",
    "projectId": "01J…",
    "status": "sealed",
    "title": "Nightly 2026-11-12",
    "description": null,
    "dueDate": null,
    "sealedAt": "2026-11-12T23:53:53.306Z",
    "sealedBy": "01J…",
    "milestoneId": "01J…"
  }
}
```

Errors you may see: 409 `RUN_BUILDING`, 409 `RUN_IN_RECYCLE_BIN`, 403 `RUN_REOPEN_FORBIDDEN` (the project doesn't allow
reopening runs), 404 `MILESTONE_NOT_FOUND`, 409 `MILESTONE_CLOSED` (reopening a run whose milestone is closed, or moving a run
out of or into a closed milestone).

## Poll a background job

`GET /api/v1/bulk-jobs/{jobId}`

The state of a large run create or a large test report. Poll every few seconds until `status` is `succeeded` or
`failed`. Access: any. Needs: the key's user started the job.

```bash
curl -sS -H "Authorization: Bearer $TESTLANE_TOKEN" \
  "https://testlane.example.com/api/v1/bulk-jobs/01J…"
```

```json
{
  "data": {
    "id": "01J…",
    "jobType": "automation_ingest",
    "status": "succeeded",
    "ready": true,
    "resultEntityId": "01J…",
    "lastError": null,
    "progressPayload": {
      "phase": "done",
      "processed": 501,
      "total": 501,
      "run": { "id": "01J…", "title": "Big suite", "runRef": "RUN-0004", "created": true },
      "tests": { "total": 501, "unnamed": 0, "duplicates": 0 },
      "cases": { "created": 501, "existing": 0 },
      "results": { "fail": 0, "pass": 501, "skip": 0, "blocked": 0, "notRun": 0 }
    }
  }
}
```

`resultEntityId` is the run. Errors you may see: 404 `JOB_NOT_FOUND` (also for a job someone else started).

# Page: CI test reports

## Post a test report

`POST /api/v1/projects/{projectId}/automation/results`

One call per test run: Testlane makes (or reuses) a run, finds or creates a case for each test, and records every result.
Access: Full or Run results. Needs: Create test runs, Execute test runs and Create test cases.

By default each test becomes a case in the project's `Automated/<source>` folder, found again by its name on the next
report, so a test keeps one case and its history. To record into cases you already have, send `target: "cases"` with each
case's key.

Up to 500 tests answer 200 with the run and the counts. 501 to 10,000 answer 202 with a job to poll. More is refused:
split the report. The body can be up to 20 MB.

## JUnit XML

Send the XML report as the body; everything else goes in the query.

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `source` | 1-32 of `a-z`, `0-9`, `-`, `_` | yes | Names the pipeline and its folder |
| `run` | text, 1-500 | no | The run's title; a run with that title is reused |
| `field.<name>` | text, 1-255 | no | Up to 20 environment fields, for example `field.env_name=staging` |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/xml" \
  --data-binary @report.xml \
  "https://testlane.example.com/api/v1/projects/01J…/automation/results?source=checkout-ui&run=Nightly&field.env_name=staging"
```

```json
{
  "data": {
    "run": { "id": "01J…", "runRef": "RUN-0002", "title": "Nightly", "created": true },
    "source": "checkout-ui",
    "format": "junit",
    "tests": { "total": 2, "duplicates": 0, "unnamed": 0 },
    "cases": { "created": 2, "existing": 0 },
    "results": { "pass": 1, "fail": 1, "blocked": 0, "skip": 0, "notRun": 0 },
    "written": [
      { "index": 0, "testRunCaseId": "01J…", "caseRef": "TC-4" },
      { "index": 1, "testRunCaseId": "01J…", "caseRef": "TC-5" }
    ],
    "errors": []
  }
}
```

`written` gives each test's `testRunCaseId`, for comments and attachments. `results` counts the results written by
status, plus `notRun`: the Playwright tests that never started (**Playwright JSON**), which write nothing; it is in every
answer, `0` when none.

## JSON

With `?format=json` the query takes only `format`; everything goes in the body. The body is strict: an unknown field is a
400 naming it.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `source` | as above | yes | |
| `target` | `automated` or `cases` | no | `automated` when left out |
| `run.title` | text, 1-500 | no | The run to reuse by title, and a new run's title |
| `run.key` | 1-10 field names | no | The fields that identify the run, so a retry or a parallel shard lands in the same run |
| `run.id` | id | no | Write into this active run (not with `run.key`). In a run a person made, a recorded result follows the project's edit policy |
| `run.milestoneId` | id | no | A new run goes on this milestone; a closed milestone is left out (the run has none, `milestoneClosed: true`) |
| `run.complete` | `true` or `false` | no | `true` closes the run after this post (not with attachments) |
| `fields` | up to 20 `name: value` | no | Environment fields; `env_name` is also the run's environment |
| `results` | list, 1-10,000 | yes | One per test |
| `results[].title`, `results[].path` | text, list of text | `automated`: yes | The test's name and its suite path |
| `results[].key` | text | `cases`: yes | The case key, for example `TC-1` |
| `results[].status` | `passed`, `failed`, `blocked`, `skipped` (or `pass`, `fail`, `skip`) | yes | |
| `results[].duration` | seconds | no | |
| `results[].error` | text | no | Shown with the result |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"source":"checkout-ui","run":{"title":"Build 1234","key":["build"]},"fields":{"build":"1234","env_name":"staging"},"results":[{"title":"pays by card","path":["CheckoutSpec"],"status":"passed","duration":1.2},{"title":"applies a discount","path":["CheckoutSpec"],"status":"failed","error":"expected 10% off"}]}' \
  "https://testlane.example.com/api/v1/projects/01J…/automation/results?format=json"
```

```json
{
  "data": {
    "run": { "id": "01J…", "runRef": "RUN-0003", "title": "Build 1234", "created": true },
    "source": "checkout-ui",
    "format": "json",
    "tests": { "total": 2, "duplicates": 0, "unnamed": 0 },
    "cases": { "created": 0, "existing": 2 },
    "results": { "pass": 1, "fail": 1, "blocked": 0, "skip": 0, "notRun": 0 },
    "written": [
      { "index": 0, "testRunCaseId": "01J…", "caseRef": "TC-4" },
      { "index": 1, "testRunCaseId": "01J…", "caseRef": "TC-5" }
    ],
    "errors": []
  }
}
```

**Retries and steps.** The same test sent more than once in one post (a retry) is one result: the last occurrence sets it
and every occurrence is kept as an attempt (**Read a result's attempts**); `tests.duplicates` counts the earlier tries.
Each result may carry `steps`, `[{ "title", "status", "duration", "error" }]` (at most 200), kept with its attempt.

## Playwright JSON

With `?format=playwright` the body is the file Playwright's JSON reporter writes (`--reporter=json`), sent as it is, with
the JUnit query parameters (`source`, `run`, `field.<name>`). Each spec run in each project is one test, named by the
spec's title, its path the file and `describe` titles plus ` [<project>]`. Retries become attempts, the last try sets the
result, and each try keeps its duration, error and top-level steps. The report's attachments and config are not read.

A test marked `test.fail()` is read as Playwright counts it: a try that fails is a pass ("Failed as expected (marked
test.fail())."), and a try that passes, times out or is interrupted is a fail. A test that never started (the run stopped
first, for example at `maxFailures`) records no result and no attempt: its run case is kept, or added, as Not run, and a
result it already has is never overwritten. The answer counts it in `tests.total` and `results.notRun`, and lists it in
`notRun`, `[{ "index", "classname", "name", "testRunCaseId", "reason" }]`, only when there is at least one; a queued
post's job keeps the counts only.

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data-binary @results.json \
  "https://testlane.example.com/api/v1/projects/01J…/automation/results?source=pw-demo&format=playwright"
```

```json
{
  "data": {
    "run": { "id": "01J…", "runRef": "RUN-0005", "title": "pw-demo 2026-11-13 04:17 UTC", "created": true },
    "source": "pw-demo",
    "format": "playwright",
    "tests": { "total": 8, "duplicates": 4, "unnamed": 0 },
    "cases": { "created": 8, "existing": 0 },
    "results": { "pass": 4, "fail": 2, "blocked": 0, "skip": 2, "notRun": 0 },
    "written": [ { "index": 0, "testRunCaseId": "01J…", "caseRef": "TC-7" } ],
    "errors": []
  }
}
```

(`written` trimmed to one of eight.) A body that isn't a Playwright report is 400 `INVALID_REPORT`.

A run stopped at `maxFailures: 1`: a `test.fail()` test that failed (a pass), one that passed (a fail, which stopped the
run) and two tests never reached:

```json
{
  "data": {
    "run": { "id": "01J…", "runRef": "RUN-0115", "title": "pw-fail 2026-11-13 06:55 UTC", "created": true },
    "source": "pw-fail",
    "format": "playwright",
    "tests": { "total": 4, "duplicates": 0, "unnamed": 0 },
    "cases": { "created": 4, "existing": 0 },
    "results": { "pass": 1, "fail": 1, "blocked": 0, "skip": 0, "notRun": 2 },
    "written": [
      { "index": 0, "testRunCaseId": "01J…", "caseRef": "TC-522" },
      { "index": 1, "testRunCaseId": "01J…", "caseRef": "TC-523" }
    ],
    "notRun": [
      { "index": 2, "classname": "expected.spec.js › checkout", "name": "shows the order total", "testRunCaseId": "01J…", "reason": "The run stopped before this test." },
      { "index": 3, "classname": "expected.spec.js › checkout", "name": "sends the receipt email", "testRunCaseId": "01J…", "reason": "The run stopped before this test." }
    ],
    "errors": []
  }
}
```

## Results into existing cases

With `"target": "cases"`, each result names a case by its key and Testlane records into that case; no case is created.

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"source":"checkout-ui","target":"cases","run":{"title":"Manual cases, build 1234","key":["build"]},"fields":{"build":"1234"},"results":[{"key":"TC-1","status":"passed"},{"key":"TC-2","status":"failed","error":"declined"}]}' \
  "https://testlane.example.com/api/v1/projects/01J…/automation/results?format=json"
```

```json
{
  "data": {
    "run": { "id": "01J…", "runRef": "RUN-0003", "title": "Build 1234", "created": false },
    "cases": { "created": 0, "existing": 2 },
    "results": { "pass": 1, "fail": 1, "blocked": 0, "skip": 0, "notRun": 0 },
    "written": [
      { "index": 0, "testRunCaseId": "01J…", "caseRef": "TC-1" },
      { "index": 1, "testRunCaseId": "01J…", "caseRef": "TC-2" }
    ],
    "errors": []
  }
}
```

Here the run key `build: 1234` found the run made by the previous post, so both posts landed in one run.

## Large reports

501 to 10,000 tests answer 202 with a job; poll it (see **Poll a background job** on the previous page):

```json
{ "data": { "jobId": "01J…", "status": "queued", "tests": { "total": 501, "duplicates": 0, "unnamed": 0 } } }
```

Errors you may see on this endpoint: 400 `VALIDATION_ERROR`, 400 `INVALID_REPORT` (the report can't be read), 400
`EMPTY_REPORT`, 400 `REPORT_TOO_LARGE` (a JUnit report over 10,000 tests), 400 `VALIDATION_ERROR` (a JSON report over
10,000 results, among other things), 409 `RUN_BUSY`, 409 `FOLDER_RECYCLED` (an `automated` post while the pipeline's
folder, or for a new source **Automated**, is in the Recycle Bin: restore it in Test Cases, then post again), 413
`PAYLOAD_TOO_LARGE`.

## Close runs by key

`POST /api/v1/projects/{projectId}/automation/runs/complete`

Closes the runs a pipeline posted to, by their run key or by id, once the last shard is in. Access: Full or Run results.
Needs: the same as posting a report, plus Edit test runs.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `source` and `key` | text and `{ name: value }` | one of these | The runs posted with this source and run key |
| `runIds` | 1-100 ids | one of these | |

```bash
curl -sS -X POST -H "Authorization: Bearer $TESTLANE_TOKEN" -H "Content-Type: application/json" \
  --data '{"source":"checkout-ui","key":{"build":"1234"}}' \
  "https://testlane.example.com/api/v1/projects/01J…/automation/runs/complete"
```

```json
{
  "data": {
    "completed": [{ "id": "01J…", "runRef": "RUN-0003", "title": "Build 1234" }],
    "alreadyClosed": [],
    "notFound": [],
    "refused": []
  }
}
```

A run that can't be closed lands in `refused` with its code; the others still close. Errors you may see: 400
`VALIDATION_ERROR`, 413 `PAYLOAD_TOO_LARGE`.

# Page: Recipe: upload a run with its results

## What the recipe does

One script, in bash and in Node, that a CI pipeline can run after its tests:

1. Find the project by its slug.
2. Record the results into existing cases by their keys, in one call. The run is found or made by the build number, so a
   retry lands in the same run.
3. Attach a video to the failed result: a single upload, or the multipart steps for a file over 32 MB.
4. Close the run.

It needs one **Run results** key limited to the project (see **API keys and access**), in `TESTLANE_TOKEN`.

## The script in bash

Needs `curl` and `jq`.

```bash
#!/usr/bin/env bash
set -euo pipefail
API="${TESTLANE_URL:-https://testlane.example.com/api/v1}"
AUTH=(-H "Authorization: Bearer $TESTLANE_TOKEN")
PROJECT_SLUG="${PROJECT_SLUG:-api-demo}"; BUILD="${BUILD:-1235}"; VIDEO="${VIDEO:-checkout.mp4}"

# 1. Find the project by its slug.
PROJECT_ID=$(curl -sSf "${AUTH[@]}" "$API/projects" | jq -r --arg s "$PROJECT_SLUG" '.data.projects[] | select(.slug == $s) | .id')

# 2. Record results into existing cases by key. The run is found or made by the "build" field, so a retry is safe.
RESULT=$(curl -sSf -X POST "${AUTH[@]}" -H "Content-Type: application/json" "$API/projects/$PROJECT_ID/automation/results?format=json" \
  --data "{\"source\":\"nightly\",\"target\":\"cases\",\"run\":{\"title\":\"Build $BUILD\",\"key\":[\"build\"]},\"fields\":{\"build\":\"$BUILD\"},
           \"results\":[{\"key\":\"TC-1\",\"status\":\"passed\"},{\"key\":\"TC-2\",\"status\":\"failed\",\"error\":\"Card declined: expected 200, got 502\"}]}")
echo "$RESULT" | jq -c '{run: .data.run, results: .data.results}'
FAILED_ID=$(echo "$RESULT" | jq -r '.data.written[] | select(.caseRef == "TC-2") | .testRunCaseId')

# 3. Attach a video to the failed result: ask for an upload, PUT the bytes (in parts over 32 MB), then complete it.
SIZE=$(wc -c < "$VIDEO" | tr -d ' ')
TARGET="\"entityType\":\"test_run_case\",\"entityId\":\"$FAILED_ID\",\"filename\":\"$(basename "$VIDEO")\",\"contentType\":\"video/mp4\""
UPLOAD=$(curl -sSf -X POST "${AUTH[@]}" -H "Content-Type: application/json" "$API/projects/$PROJECT_ID/attachments/uploads" --data "{$TARGET,\"sizeBytes\":$SIZE}")
UPLOAD_ID=$(echo "$UPLOAD" | jq -r .data.uploadId)
if echo "$UPLOAD" | jq -e .data.multipart > /dev/null; then
  PARTS_DIR=$(mktemp -d); split -b "$(echo "$UPLOAD" | jq -r .data.multipart.partSize)" "$VIDEO" "$PARTS_DIR/part."
  PARTS="[]"; N=0
  for PART in "$PARTS_DIR"/part.*; do
    URL=$(echo "$UPLOAD" | jq -r ".data.multipart.parts[$N].url"); N=$((N + 1))
    ETAG=$(curl -sSf -X PUT --data-binary "@$PART" -D - -o /dev/null "$URL" | tr -d '\r' | awk -F': ' 'tolower($1) == "etag" {print $2}')
    PARTS=$(echo "$PARTS" | jq --argjson n "$N" --arg e "$ETAG" '. + [{partNumber: $n, etag: $e}]')
  done
  rm -r "$PARTS_DIR"
  UPLOAD_BODY=$(jq -cn --arg u "$UPLOAD_ID" --arg s "$(echo "$UPLOAD" | jq -r .data.multipart.s3UploadId)" --argjson p "$PARTS" '{uploadId: $u, s3UploadId: $s, parts: $p}')
else
  curl -sSf -X PUT -H "Content-Type: video/mp4" --data-binary "@$VIDEO" "$(echo "$UPLOAD" | jq -r .data.url)" > /dev/null
  UPLOAD_BODY="{\"uploadId\":\"$UPLOAD_ID\"}"
fi
curl -sSf -X POST "${AUTH[@]}" -H "Content-Type: application/json" "$API/projects/$PROJECT_ID/attachments" \
  --data "{$TARGET,\"upload\":$UPLOAD_BODY}" | jq -c '{attachment: .data.filename, size: .data.sizeBytes}'

# 4. Close the run.
curl -sSf -X POST "${AUTH[@]}" -H "Content-Type: application/json" "$API/projects/$PROJECT_ID/automation/runs/complete" \
  --data "{\"source\":\"nightly\",\"key\":{\"build\":\"$BUILD\"}}" | jq -c '.data'
```

## The script in Node

Node 18 or later, no packages.

```js
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

const API = process.env.TESTLANE_URL ?? 'https://testlane.example.com/api/v1'
const PROJECT_SLUG = process.env.PROJECT_SLUG ?? 'api-demo'
const BUILD = process.env.BUILD ?? '1236'
const VIDEO = process.env.VIDEO ?? 'checkout.mp4'

async function testlane(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.TESTLANE_TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json()
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${json.error.code} ${json.error.message}`)
  return json.data
}

// 1. Find the project by its slug.
const { projects } = await testlane('GET', '/projects')
const projectId = projects.find((p) => p.slug === PROJECT_SLUG).id

// 2. Record results into existing cases by key. The run is found or made by the "build" field, so a retry is safe.
const result = await testlane('POST', `/projects/${projectId}/automation/results?format=json`, {
  source: 'nightly',
  target: 'cases',
  run: { title: `Build ${BUILD}`, key: ['build'] },
  fields: { build: BUILD },
  results: [
    { key: 'TC-1', status: 'passed' },
    { key: 'TC-2', status: 'failed', error: 'Card declined: expected 200, got 502' },
  ],
})
console.log({ run: result.run, results: result.results })
const failedId = result.written.find((w) => w.caseRef === 'TC-2').testRunCaseId

// 3. Attach a video to the failed result: ask for an upload, PUT the bytes (in parts over 32 MB), then complete it.
const bytes = await readFile(VIDEO)
const target = { entityType: 'test_run_case', entityId: failedId, filename: basename(VIDEO), contentType: 'video/mp4' }
const upload = await testlane('POST', `/projects/${projectId}/attachments/uploads`, { ...target, sizeBytes: bytes.length })
let uploadBody = { uploadId: upload.uploadId }
if (upload.multipart) {
  const { s3UploadId, partSize, parts } = upload.multipart
  const done = []
  for (const { partNumber, url } of parts) {
    const res = await fetch(url, { method: 'PUT', body: bytes.subarray((partNumber - 1) * partSize, partNumber * partSize) })
    if (!res.ok) throw new Error(`upload part ${partNumber}: ${res.status}`)
    done.push({ partNumber, etag: res.headers.get('etag') })
  }
  uploadBody = { uploadId: upload.uploadId, s3UploadId, parts: done }
} else {
  const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: bytes })
  if (!put.ok) throw new Error(`upload PUT: ${put.status}`)
}
const attachment = await testlane('POST', `/projects/${projectId}/attachments`, { ...target, upload: uploadBody })
console.log({ attachment: attachment.filename, size: attachment.sizeBytes })

// 4. Close the run.
console.log(await testlane('POST', `/projects/${projectId}/automation/runs/complete`, { source: 'nightly', key: { build: BUILD } }))
```

## What the bash script printed

With a 2 KB video (one upload), then a 35 MB one (uploaded in five parts):

```
{"run":{"id":"01J…","runRef":"RUN-0008","title":"Build 1837","created":true},"results":{"pass":1,"fail":1,"blocked":0,"skip":0,"notRun":0}}
{"attachment":"checkout.mp4","size":2048}
{"completed":[{"id":"01J…","runRef":"RUN-0008","title":"Build 1837"}],"alreadyClosed":[],"notFound":[],"refused":[]}

{"run":{"id":"01J…","runRef":"RUN-0009","title":"Build 1622","created":true},"results":{"pass":1,"fail":1,"blocked":0,"skip":0,"notRun":0}}
{"attachment":"long-run.mp4","size":36700160}
{"completed":[{"id":"01J…","runRef":"RUN-0009","title":"Build 1622"}],"alreadyClosed":[],"notFound":[],"refused":[]}
```

The Node script prints the same three steps. Run either one again with the same `BUILD` and the results land in the same
run; with a new `BUILD`, a new run is made.
