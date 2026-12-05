# Fake Testiny server (WI-141)

`scripts/qa/fake-testiny-server.mjs` stands in for a Testiny instance when testing Testlane's Testiny import: the
Import dialog's **Testiny API** source and the import job behind it. Node only, no dependency. It serves generated
data in the shapes of Testiny's REST API (`packages/db/src/testiny/__fixtures__`), the same every run for the same
flags. **Never point Testlane's Testiny import at a real Testiny instance for testing**; this server is the only
target, and its data holds no customer content.

## Start it

Testlane's production build (`pnpm start:standalone`, what a test environment serves) accepts only `https` on port 443. So the
server defaults to port 443 with a self-signed certificate for `localhost`:

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout key.pem -out cert.pem
node scripts/qa/fake-testiny-server.mjs --key tny_FAKE_any_value --tls-cert cert.pem --tls-key key.pem
```

Keep `cert.pem` and `key.pem` outside the repo (keep them in your QA folder). Then start Testlane with that
certificate trusted and the host allowed, and use the address `https://localhost` with the same key:

```bash
NODE_EXTRA_CA_CERTS=/path/to/cert.pem pnpm start:standalone   # .env: TESTINY_ALLOWED_HOSTS=localhost
```

It binds every interface (macOS refuses port 443 on `localhost` alone) and answers loopback callers only; anything
else gets 403. Only one process at a time can hold port 443, so only one environment at a time can run it. `--http` serves
plain http instead (default port 4789), for a `pnpm dev` server with `TESTINY_ALLOW_HTTP_LOCALHOST=true`.

## Flags

| Flag | Default | What it does |
| --- | --- | --- |
| `--key <key>` | required | The API key it accepts (`X-Api-Key`); any other key gets 401, as Testiny answers |
| `--tls-cert`, `--tls-key` | required unless `--http` | Certificate and key files for https |
| `--port` | 443 (4789 with `--http`) | Port |
| `--cases` | 20000 | Test cases in project 501 ("Generated Project") |
| `--folders` | 400 | Folders in project 501, about one in 25 at the top level |
| `--depth` | 5 | Deepest folder level |
| `--text-share` | 0.07 | Share of cases with the Text template (a typical instance has about 7%) |
| `--projects` | 1 | Projects listed; the ones after 501 are small (5 to 64 cases), for the dialog's project list and its filter box |
| `--seed` | 1 | Changes the generated data |
| `--rate-limit-every <n>` | 0 (off) | Every nth request gets 429 with `retry-after: 2` |
| `--rate-limit-burst <n>` | 0 (off) | The next n requests get 429 with `retry-after: 2` (a long run of rate limiting, BUG-364); counts down as served |
| `--fail-from <n> --fail-count <m>` | off | Requests n to n+m-1 get 503 |
| `--delay-ms` | 0 | Delay before each answer |
| `--history <n>` | 4 | Saved states per case in `history/entity/testcase` (the creation plus n-1 edits); every ninth case has one (WI-174) |
| `--attachments-per-case <r>` | 0 (off) | Files on project 501's cases (WI-185); a fraction spreads them (0.8: 4,000 files on 5,000 cases) |
| `--attachment-bytes <n>` | 200000 | A file's typical size; each is 25% to 250% of it |
| `--large-attachments <n>` | 0 | n files of 20 to 40 MB |
| `--oversize-attachments <n>` | 0 | n files listed at 110 MB, over Testlane's default limit (never served whole) |
| `--missing-attachments <n>` | 0 | n files that answer 404 on download |
| `--inline-image-every <n>` | 50 | Every nth case has an inline image in its first step |
| `--bad-blob-every <n>` | 0 (off) | Every nth file download (attachment or inline image) gets 400 with a JSON `ApiError`, a file Testiny won't serve; Testlane leaves it out with one warning row (N-BUG-46) |
| `--bad-case-page <n>` | 0 (off) | The nth case-page read (`testcase/find` without `map`, not `idOnly`) and every later one get 400 with a JSON `ApiError`; the import fails with the route, page and phase in its error (N-BUG-46) |

## What the data looks like

Folder titles are `<area> <n>` at the top level and `<aspect> <n>` below, with a `sort_index` that is sometimes far
outside an int, as real ones are. About 4% of cases are unfiled. A Steps case has 1 to 8 steps as Testiny's two-column
table, with bold, italic, underlined and list text; every 50th case has an image in its first step; case 777 has 130
steps (more than Testlane's 127). Owners are three users at `example.com`, and case 1,235 names a user Testiny doesn't
list. Custom fields: Summary (rich text), Component (a dropdown), Is Automated (yes/no), and for N-BUG-47 and N-BUG-52
Approver (a dropdown whose values are ids 228 to 230 labelled Jane Doe, Raj Patel and Mei Chen by `displayValue`),
Regions (a `list` of ids 1 to 3 labelled EMEA, APAC and Americas), QA Reviewer (type `user`, a Testiny user id; every
fifth case names a user Testiny doesn't list) and a second field displayed as "Status" (name `webstatus`: Approved,
Pending or Retired), which clashes with the built-in Status. The `user` type string is assumed, not seen on a real instance. Every third case
has a description with a line typed as `- ` and one as `1. ` (plain paragraphs, not a list) and an empty paragraph
between two others (N-BUG-49, N-BUG-50). Case IDs in project 501 run
from 1,000,001 and folder IDs from 100,001.

Requirement and defect links (WI-186): `integration/all` lists a Jira Cloud site (`https://example.atlassian.net`) and a
Jira Server one (`https://jira.example.com`); each project has 30 requirements (`GP1-1` to `GP1-30`, Cloud) and 10
defects (`BUG-11` to `BUG-110`, Server) as `workitem` rows. Every 7th case links a requirement and every 11th a defect,
read through `workitem/find` with `map.ids` of the cases (`wi_tc_values`), or by `filter.id` `in`. The shapes follow
Testiny's CLI names, not a sample of a self-hosted Testiny. Case comments (WI-186): every 13th case has one by Tester One, every
26th a second by "Former Tester", a user Testiny doesn't list, read through `comment/find` with `map.ids` of the cases.
Each case has a built-in Status (Draft, Ready, In review or Deprecated, listed by `custom-field/all`), two in three an
Estimate in minutes, and a `sort_index` that shuffles its folder's order (every 97th far outside an int).

Test plans (WI-187): `testplan/find` lists four plans per project: "Release regression" (every third case, shuffled),
"Smoke" (the first 12 cases, reversed), "Sign-in deep dive" (the Sign-in cases, by a user Testiny doesn't list), and
"High priority (query)", defined by a query, which lists no cases. A plan's cases come through `testcase/find` with
`map.ids` `[{ testplan_id }]` (rows carry `testcase_testplan_values` with a `sort_index`). `milestone/find` lists two
milestones per project: "Release 11.0" (start and due date, status OPEN) and "Release 11.1". Shapes from Testiny's CLI names.

Edit history (WI-174): `POST /api/v1/history/entity/testcase` with `{ id, filter: { project_id }, maxSteps }` answers
as Testiny Server v1.31 does (a recorded sample (not published)): full snapshots of the case, newest first, with
`valid_from`/`valid_to`, `modified_at`, `modified_by` and `_etag`. The newest is the case as `testcase/find` returns
it; each older one undoes one edit, in turn the title, the priority and the last step (a Text case's steps text). The
last edit is the case's `modified_by`, earlier ones rotate through the three users, and case 1,235's second state
was saved by a user Testiny doesn't list. `--port 0` takes a free port and prints it.

Attachments (WI-185), in the shape of Riley's sample from a self-hosted Testiny v1.31: each file is a comment of type
`ATTACHMENT` with empty text and an `attachment` list of `{ id, blobId, title, filename, mimeType, size }`, mapped to its
case like any comment and read through `comment/find`. Uploaders rotate through the three users and the unlisted one.
`GET /api/v1/blob/raw/<id>/<blobId>/<file name>` serves the bytes (made from the id on request, never kept); an inline
image is an `img` node in a step with `fileName`, `mimeType`, `ar`, `width` and `blobId`, served at
`blob/raw/<blobId>/0/<file name>`.

## Watch it, steer it

`GET https://localhost/__control` returns the requests served (all, by route, and how many got 429, 503 or 401), and
the files downloaded (`downloads`, `downloadBytes`, and `repeatDownloads`: files served whole more than once), and the
400s served (`served400`, from `--bad-blob-every` and `--bad-case-page`).
Add `?reset=1` to zero the counters, and `failFrom`, `failCount`, `rateLimitEvery`, `rateLimitBurst`, `delayMs`,
`badBlobEvery` or `badCasePage` to change those
settings while it runs. The 429 and 503 counts start from the last reset. It prints a line every 1,000 requests and
its counters on Ctrl-C.
