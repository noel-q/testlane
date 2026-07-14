# Testlane — Frontend screen contracts

*Branch: `demo/contract-aware-prototype`. Companion: [`PROJECT_CONTEXT.md`](PROJECT_CONTEXT.md).*

This document defines what each visible screen shows, what data powers it today, and what future APIs are expected. **Do not treat mock screens as production-ready.**

---

## Dashboard

**Route:** `/:projectKey/dashboard` (legacy `/dashboard` → redirect)

**Current state:** Frontend prototype only.

**Real/API-backed, mock-backed, or placeholder:** Mock-backed (client-side aggregation from localStorage state).

**Data source:** `FreshProvider` — `activeRuns` (unsealed, unarchived), `activeCases`, `activeFolders`, `defectsById` via selectors in `DashboardScreen.tsx`.

**Data shown:** Five metric cards (Active Runs, Pass Rate, Open Failures, Blocked Cases, Run Coverage); expandable active-run cards (Overview/Assignees/Defects tabs); needs-attention list (unlinked failures); coverage-by-root-folder bars. **Zero test cases:** onboarding empty state. **No backend APIs wired.**

**User actions:** Expand/collapse run cards; switch card tabs; navigate to `/:projectKey/testruns` via New Run / attention links; export button (visual only).

**Future API contract:**
- `GET /api/dashboard/summary` — metric cards
- `GET /api/runs?status=active` — run cards
- `GET /api/attention-items` — needs-attention queue

**Known backend dependency:** Run list read API exists but is not wired to this screen.

**Out of scope:** Live metrics, real defect counts, authenticated user context.

**Notes for future backend implementation:** Keep dashboard read-only initially; aggregate from runs + defects services.

---

## Test Cases Library

**Route:** `/:projectKey/cases` (legacy `/cases`, `/test-cases` → redirect)

**Current state:** Frontend prototype only.

**Real/API-backed, mock-backed, or placeholder:** Mock-backed (`localStorage` for user-created cases).

**Data source:** `fresh/data/seed.ts` + `FreshProvider` + localStorage key `testlane-demo-v2`. Cases and folders are filtered to **active project** via `listActiveProjectTestCases()` / `listActiveProjectFolders()`.

**Data shown:** Suite/folder tree, case table (ref, title, priority, type, last result, owner, steps), detail panel (details/attachments/**requirements create+link**/**defects view-only**/runs/history/activity), bulk selection bar. Breadcrumb uses active project name.

**User actions:** Folder navigation; status filter chips; search (toolbar); quick create; new case modal; row select / bulk bar; import shows empty state only; **Requirements tab** — create local REQ-* requirement and link to case; **Defects tab** — view-only list from run execution links. **Project switcher** in top bar (shared `ProjectSwitcher` component).

**Future API contract:**
- `GET /api/test-cases`
- `POST /api/test-cases`
- `GET /api/test-cases/:caseId`
- `PATCH /api/test-cases/:caseId`

**Data needed:** case ref, title, priority, type, module/folder/suite, owner, status, last updated, steps, tags.

**Known backend dependency:** `test_cases`, `test_case_steps`, `folders` tables exist; no read API.

**Out of scope:** Step execution, full defects CRUD, external requirement sync, audit history write, bulk import, clone/export.

**Notes for future backend implementation:** Align folder tree with `folders` table; preserve case ref generation pattern from seed.

---

## Test Plans

**Route:** `/:projectKey/plans` · `/:projectKey/plans/tp/:planKey` (legacy `/plans`, `/test-plans` → redirect)

**Current state:** Frontend prototype — fully implemented with localStorage persistence.

**Real/API-backed, mock-backed, or placeholder:** Mock-backed (FreshProvider + localStorage).

**Data source:** `FreshProvider` — `plansById: Record<string, TestPlan>`, `nextPlanNumByProject: Record<string, number>`. Seeded with two demo plans (TP-00001 Smoketest, TP-00002 Full Regression) for `seedTemplate: 'demo'` projects.

**Data shown:**
- Left pane: filterable plan list — TP key, title, open run count, last run date; row ⋯ menu (Edit, Duplicate, Delete)
- Right pane: plan detail with two tabs:
  - *Overview* — three cards (details, open run, coverage %); run history table with result bars
  - *Test cases* — query group cards (condition/folder/static); live resolved-case preview panel

**User actions:** Create plan (modal); edit plan; duplicate plan; delete plan; add/edit/remove test query groups; spawn run from plan (modal pre-fills title + case count, creates run via `CREATE_RUN` with `planId`/`planName` stamped, navigates to `/testruns`).

**FreshProvider actions:** `ADD_PLAN`, `UPDATE_PLAN`, `DELETE_PLAN`, `DUPLICATE_PLAN`; `CREATE_RUN` extended with optional `planId`/`planName`.

**URL routing:** Plan key stripped to slug in URL (`TP-00001` → `/plans/tp/00001`). `planKeyToSlug`/`slugToPlanKey` in `demo-model.ts`. Project-switch guard (`projectMismatch`) on URL sync effects.

**Future API contract:**
- `GET /api/test-plans`
- `GET /api/test-plans/:planId`
- `POST /api/test-plans` (create)
- `PUT /api/test-plans/:planId` (update)
- `DELETE /api/test-plans/:planId`
- `POST /api/test-plans/:planId/spawn-run` (or reuse `POST /api/runs`)

**Known backend dependency:** `test_plans`, `test_plan_cases` tables exist; `createRun` service implements spawn.

**Out of scope:** Plan clone/export, version history, cross-plan coverage heatmap.

---

## Test Runs (demo execution UI)

**Route:** `/:projectKey/testruns` (no run selected) · `/:projectKey/testruns/tr/:runKey` (run selected, e.g. `/DP/testruns/tr/00001`)

Legacy `/runs` → redirect to `/:key/testruns` (no `/tr/…` segment).

**Current state:** Frontend prototype — **Riley's v1.2 FRESH execution workspace** (primary demo route).

**Real/API-backed, mock-backed, or placeholder:** Mock-backed (in-memory `FreshProvider` + localStorage).

**Implementation:** `apps/web/src/fresh/screens/RunsScreen.tsx`, `fresh/components/TestRunsTopbar.tsx`, `fresh/components/CreateRunModal.tsx`, `fresh/styles/prototype-runs.css`.

**Run selection:** URL is the source of truth when `/tr/:runKey` is present. Without a run key, the page shows a “select a test run” state (or empty state when the project has no runs). Invalid `runKey` redirects to `/:projectKey/testruns`.

**Run keys:** Project-scoped 5-digit keys (`00001` … `99999`), stored on `DemoRun.runKey`. Seeded demo runs R1–R6 map to `00001`–`00006`. Counter: `nextRunNumByProject`.

**Data shown:** Run picker (with run key), header donuts, case list with filters, step results, keyboard shortcuts, tabs (details/comments/**defects create+link (Failed/Blocked)**/**requirements view-only**/history). Runs and cases are **active-project scoped**. Archived runs (`archivedAt`) hidden from default picker.

**Defects tab:** Create local `DEF-*` defect or link existing — enabled only when execution status is Failed or Blocked and run is not sealed. Persisted via `defectsById` + `CaseExecution.defects[]`.

**Requirements tab:** Read-only list from `Case.requirementIds[]` → `requirementsById`. No create/link in runs.

**User actions:**
- **Create run** — modal (name required, description optional); assigns next `runKey`, snapshots active project case ids into `caseOrder`, navigates to `/tr/:runKey`.
- **Duplicate run** — copies `caseOrder` only; fresh `executions`; new `runKey`; navigates to new run.
- **Archive / delete run** — store actions; delete confirms via dialog; active run clears selection and navigates to `/testruns`.
- **Close / re-open test run** — topbar seal toggle (`sealRun` / `unsealRun`); sealed runs block mutations in UI and reducer.
- **More… menu** — Edit, Close/Re-open, Duplicate, Show history, Reset all results, Create report, Export CSV/Excel, Delete, Create new run… — mostly UI placeholders except seal toggle, duplicate, delete, and create run entry points.
- Full demo execution flow per `DEMO.md` — in-memory/localStorage.
- **Project switcher** in top bar (same `ProjectSwitcher` as `/cases`); switching projects strips run selection (per-project key namespace).

**Future API contract:** Same as `/runs/api` — wire this UI to existing HTTP routes without replacing the layout.

**Known backend dependency:** None for demo. Docker optional.

**Out of scope:** Persisting results to MySQL from this route (use `/runs/api` until wired).

**Notes:** **Do not swap this route back to the legacy three-pane UI.** Extend Riley's screen toward API integration.

---

## Test Runs (API workspace)

**Route:** `/runs/api`

**Current state:** **API-backed** — MySQL via existing HTTP routes.

**Real/API-backed, mock-backed, or placeholder:** API-backed.

**Data source:** `GET/POST /api/runs`, `GET /api/runs/:runId`, `POST /api/runs/:runId/cases/:runCaseId/result`.

**Implementation:** `apps/web/src/components/api-runs/ApiRunsWorkspace.tsx`.

**Data shown:** Run list with progress; case list with filters/search; case detail with result buttons and execution comment.

**User actions:** Create run; update case result; save comment (persisted).

**Known backend dependency:** Docker MySQL, migrations, seed. Auth via `NEXT_PUBLIC_RELAY_USER_ID`.

**Notes:** Preserved for `pnpm api:validate` and backend integration testing. Not the stakeholder demo surface.

---

## Login & Authentication (`mvp-backend` Phase 1)

**Route:** `/login` (top-level; `/:projectKey/login` redirects here).

**Current state:** **Real, API-backed.** NextAuth.js Credentials provider, JWT session strategy (no DB adapter tables — session state lives in an encrypted cookie, not `sessions`/`accounts`/`verification_tokens` tables).

**Auth gate:** `apps/web/src/middleware.ts` requires a valid session for every route except `/login`, `/api/auth/*`, `/api/runs/*` (still on the legacy header), `/api/health`, `/_next/*`, `/fonts/*`. Logged-out visits redirect to `/login?callbackUrl=<original path>`.

**Endpoints:**

| Method | Path | Body | Response | Notes |
|--------|------|------|----------|-------|
| GET/POST | `/api/auth/[...nextauth]` | NextAuth-managed | NextAuth-managed | Sign-in/sign-out/session/CSRF endpoints, standard NextAuth v4 surface |

**Client usage:** `signIn('credentials', { email, password, redirect: false })` / `signOut({ callbackUrl: '/login' })` from `next-auth/react`; `useSession()` for the top-bar `UserMenu`.

**Seed credentials:** all six seed users share one local-dev password, `testlane-demo-2026` (see `README.md` "Local dev login"). Hashed with `bcryptjs`, cost factor 12, stored in `users.password_hash`.

---

## User API (`mvp-backend` Phase 1)

**Real, API-backed.** Gated by `resolveSessionActor()` (real session) + an admin-or-above global-role check in `UserService.ts` — not `assertMinProjectRole()`, since there's no project scope for a user list.

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| GET | `/api/users` | — | `{ data: { users: UserSummary[] } }` | `INSUFFICIENT_PERMISSIONS` (403) |
| POST | `/api/users` | `{ orgId, email, name, globalRole, password }` | `{ data: UserSummary }` (201) | `INSUFFICIENT_PERMISSIONS` (403), `EMAIL_TAKEN` (409), `VALIDATION_ERROR` (400) |
| PATCH | `/api/users/:userId` | `{ name?, globalRole?, isActive? }` | `{ data: UserSummary }` | `INSUFFICIENT_PERMISSIONS` (403), `USER_NOT_FOUND` (404), `LAST_ADMIN` (409), `VALIDATION_ERROR` (400) |

`UserSummary`: `{ id, name, email, globalRole, isActive, lastLoginAt }`.

**Not yet wired to any fresh screen** — `/admin/users` still reads/writes the localStorage `AdminSettings` blob (unification is a later phase).

---

## Project API (`mvp-backend` Phase 1)

**Real, API-backed.** `listProjects`/`createProject` gated by a global admin-or-above check; `assignProjectRole` gated by `assertMinProjectRole(actorId, projectId, 'admin')` (reused from `packages/db/src/rbac/assert-min-role.ts`).

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| GET | `/api/projects` | — | `{ data: { projects: ProjectSummary[] } }` | `INSUFFICIENT_PERMISSIONS` (403) |
| POST | `/api/projects` | `{ orgId, slug, name, description? }` | `{ data: ProjectSummary }` (201) | `INSUFFICIENT_PERMISSIONS` (403), `DUPLICATE_SLUG` (409), `VALIDATION_ERROR` (400) |
| POST | `/api/projects/:projectId/roles` | `{ userId, role }` | `{ data: { ok: true } }` | `INSUFFICIENT_PERMISSIONS` (403), `PROJECT_NOT_FOUND` (404), `VALIDATION_ERROR` (400) |

`ProjectSummary`: `{ id, slug, name, description, status }`. `super_admin`/`admin` (global) see every active project in the org; `contributor`/`viewer` see only projects they hold a `project_roles` row for.

**Wired** — `FreshProvider` registers real projects on mount (`REGISTER_REAL_PROJECTS`); `ProjectSwitcher.tsx` shows them and offers "Create Demo Project" (`POST /api/projects/:id/clone`, any active user).

---

## Screen-wiring architecture + module APIs (`mvp-backend` Phases 2–7)

Screens don't fetch data themselves. `FreshProvider` syncs the active real project's data into reducer state and write actions call the API optimistically (local dispatch first, background call, temp-id → real-id reconcile). Clients + adapters live in `apps/web/src/lib/relay/{case,plan,run,audit,user}-client.ts` — each file's header documents its adapter decisions. Fields with no DB tables stay localStorage-only per case/plan/run (the "hybrid rule" — see `AS_BUILT_SNAPSHOT.md`).

**Cases + Folders** (session auth, nested routes):
- `GET/POST /api/projects/:projectId/cases` — list returns full `CaseDetail[]` (steps/tags/preconditions/description; also `comments` and `requirementIds`, Candidate 1 Phases C/D; unpaginated, archived excluded); create generates `TC-<n>` refs.
- `GET/PATCH/DELETE /api/projects/:projectId/cases/:caseId` — PATCH is whole-object-shaped (steps replaced wholesale); DELETE archives (`is_archived`), never hard-deletes.
- `POST /api/projects/:projectId/cases/:caseId/comments` — case comments (general + per-step); `POST /api/projects/:projectId/cases/:caseId/requirements` — link a requirement. See the new-endpoints section below.
- `GET/POST /api/projects/:projectId/folders`.
- Adapters: priority/type lowercase enums ↔ Capitalized UI strings; `assignee` display name ↔ `assignedTo` ULID via a static 8-seed-user map; server `caseRef` used directly as `caseKey`.

**Plans** (session auth, nested routes):
- `GET/POST /api/projects/:projectId/plans` — list excludes archived, includes ordered `caseIds`; refs `PLAN-<nnn>`.
- `GET/PATCH/DELETE …/plans/:planId`; `PUT …/plans/:planId/cases` (`setPlanCases`, wholesale replace).
- **GAP-01 RESOLVED** (Candidate 1, Phase F): the authored `queries` are now persisted server-side as `test_plans.query_definition` (json) and returned on list/detail — a fresh browser gets the real authored queries, not a synthesized static group. Resolution stays **client-side** (deliberate Option-a tradeoff): every queries change resolves locally (`resolvePlanCases`) and pushes the resolved case list via `setPlanCases`, so `TestRunService.createRun()`'s dependency on `test_plan_cases` (the run-spawn source of truth) is untouched. Residual: plans don't auto-re-resolve server-side when cases change — `test_plan_cases` refreshes when the plan is next edited (same freeze-on-edit behaviour as spawn). See the new-endpoints section below for the `queryDefinition` request/response shape.

**Runs** (session-first auth with `x-relay-user-id` fallback, flat routes):
- `GET /api/runs?projectId=` — includes `description`, per-case results (`testCaseId`, `testRunCaseId`, status, comment, executor, active `defectRefs`), a `steps: RunCaseStepItem[]` layer (per-step results, Candidate 1 Phase A), and `events: RunCaseEventItem[]` (per-case execution log, Phase B); refs `RUN-<nnnn>`.
- `POST /api/runs` — `testPlanId` is now **optional**: with it the run snapshots the plan; without it, `caseIds` is required and the run snapshots directly from those live case ids (real ad-hoc runs — `test_runs.test_plan_id` is nullable). Accepts an optional `description`.
- `PATCH /api/runs/:runId` — `{ projectId, status?: active|sealed|archived, title?, description?, dueDate? }`; frontend "delete" = archive.
- `POST /api/runs/:runId/cases/:runCaseId/result` — `runCaseId` is the `test_run_cases` id (FreshProvider bridges from live case ids).
- `POST /api/runs/:runId/cases/:runCaseId/steps/:stepSnapshotId/result` — per-step result (Phase A); `stepSnapshotId` is the `run_case_step_snapshots` id. See the new-endpoints section below.

**Dashboard:** computed client-side off synced state; `GET /api/projects/:projectId/dashboard` exists but is unused by the UI.

**Audit:** `GET /api/projects/:projectId/audit?limit=` — screen-level fetch in `AuditScreen` (deliberate exception: read-only feed). Every case/plan/run mutation writes `audit_log` rows.

**Users (Admin panel):** `GET/POST /api/users`, `PATCH /api/users/:userId` — synced into the Admin roster by name-match (global-admin sessions only; 403 falls back to local mock). Granular Admin roles compress onto `globalRole` (Owner→super_admin, Administrator→admin, Editor/Run Manager/Run Executor/Project Administrator→contributor, Viewer→viewer). Invites are created with the shared dev password. Role *definitions* + API keys now have real tables — see the section below.

---

## New backend endpoints (`mvp-backend` — data-layer hardening + Candidate 1)

Contracts for the endpoints added when the remaining local-only data areas got real DB tables (migrations `0002`–`0008`). All responses use the shared `{ data: … }` success envelope and the standard `{ error: { code, message } }` shape on failure (`VALIDATION_ERROR` 400 for a zod parse failure everywhere; `INSUFFICIENT_PERMISSIONS` 403 is thrown by the shared `assertMinProjectRole()` for the project-scoped services). All response `Date` fields serialize as ISO strings.

### Per-step results (Phase A)

Session-first auth with the `x-relay-user-id` dev-header fallback (same as the rest of `/api/runs/*`). `stepSnapshotId` is the `run_case_step_snapshots.id`.

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| POST | `/api/runs/:runId/cases/:runCaseId/steps/:stepSnapshotId/result` | `{ status, comment? }` | `{ data: StepResult }` | `RUN_NOT_FOUND` (404), `CASE_NOT_FOUND` (404), `STEP_NOT_FOUND` (404), `RUN_NOT_EXECUTABLE` (409), `INVALID_STATUS` (400), `INSUFFICIENT_PERMISSIONS` (403), `TRANSACTION_FAILED` (500), `VALIDATION_ERROR` (400) |

`status`: `not_run | pass | fail | blocked | skip | skipped` (same enum + `skipped` alias as the case-level result). `comment` optional string or `null` (omit to leave unchanged, `null` to clear). UPSERTs on the `(test_run_case_id, step_snapshot_id)` unique constraint; contributor+ RBAC. `StepResult`: `{ id, testRunCaseId, stepSnapshotId, status, comment, executedBy, executedAt, updatedAt }`.

### Case comments (Phase C)

Session auth (nested route). The author is the session actor, resolved server-side — never sent by the client.

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| POST | `/api/projects/:projectId/cases/:caseId/comments` | `{ stepId?, body }` | `{ data: CaseComment }` (201) | `PROJECT_NOT_FOUND` (404), `CASE_NOT_FOUND` (404), `STEP_NOT_FOUND` (404), `INSUFFICIENT_PERMISSIONS` (403), `TRANSACTION_FAILED` (500), `VALIDATION_ERROR` (400) |

`stepId` (ULID, nullable/optional): omitted/`null` → a general/case-level comment; a step id → a step comment. `body`: non-empty string. Contributor+ RBAC. `CaseComment`: `{ id, testCaseStepId, authorId, body, createdAt }`. `listCases`/`getCase` return the case's comments inline on `CaseDetail.comments` (same shape). Comments are on the test-case *definition* — distinct from run-scoped `run_execution_comments`.

### Requirements + case links (Phase D)

Session auth. Viewer to read, contributor to write. Status enum is lowercase in the API; `requirement-client.ts` maps it to/from the Capitalized frontend `RequirementStatus`.

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| GET | `/api/projects/:projectId/requirements` | — | `{ data: { requirements: Requirement[] } }` | `PROJECT_NOT_FOUND` (404), `INSUFFICIENT_PERMISSIONS` (403) |
| POST | `/api/projects/:projectId/requirements` | `{ title, description?, status? }` | `{ data: Requirement }` (201) | `PROJECT_NOT_FOUND` (404), `DUPLICATE_REQUIREMENT_REF` (409), `REF_COUNTER_TIMEOUT` (503), `TRANSACTION_FAILED` (500), `INSUFFICIENT_PERMISSIONS` (403), `VALIDATION_ERROR` (400) |
| POST | `/api/projects/:projectId/cases/:caseId/requirements` | `{ requirementId }` | `{ data: { testCaseId, requirementId, created } }` (201) | `PROJECT_NOT_FOUND` (404), `CASE_NOT_FOUND` (404), `REQUIREMENT_NOT_FOUND` (404), `INSUFFICIENT_PERMISSIONS` (403), `TRANSACTION_FAILED` (500), `VALIDATION_ERROR` (400) |

`status`: `draft | approved | implemented | obsolete` (default `draft`). `Requirement`: `{ id, requirementRef, projectId, title, description, status, createdBy, createdAt, updatedAt }`; `requirementRef` is `REQ-<n>` (unpadded, minted via `ref_counters`). The link POST is **idempotent** — re-linking an existing `(case, requirement)` pair returns `created: false` rather than erroring. There is **no unlink** endpoint (the UI has no unlink action). Linked ids also come back on `CaseDetail.requirementIds`.

### Defect entities + internal link (Phase E)

Defect entities use the nested `/api/projects/:projectId/defects` convention (session auth, viewer/contributor RBAC). The link route stays under `/api/runs/*` (dev-header fallback auth) and gains an additive internal `defectId`. Status enum is lowercase; `defect-client.ts` maps it to/from the Capitalized frontend `DefectStatus` (note `in_progress` ↔ `In progress`). **No severity field** — deliberately (the frontend `Defect` has status only).

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| GET | `/api/projects/:projectId/defects` | — | `{ data: { defects: Defect[] } }` | `PROJECT_NOT_FOUND` (404), `INSUFFICIENT_PERMISSIONS` (403) |
| POST | `/api/projects/:projectId/defects` | `{ title, description?, status? }` | `{ data: Defect }` (201) | `PROJECT_NOT_FOUND` (404), `DUPLICATE_DEFECT_REF` (409), `REF_COUNTER_TIMEOUT` (503), `TRANSACTION_FAILED` (500), `INSUFFICIENT_PERMISSIONS` (403), `VALIDATION_ERROR` (400) |
| POST | `/api/runs/:runId/cases/:runCaseId/defects` | `{ projectId, defectRef, defectUrl?, defectId? }` | `{ data: DefectLink }` (201) | `PROJECT_NOT_FOUND` (404), `RUN_NOT_FOUND` (404), `CASE_NOT_FOUND` (404), `DEFECT_NOT_FOUND` (404), `INSUFFICIENT_PERMISSIONS` (403), `VALIDATION_ERROR` (400) |

`status`: `open | in_progress | resolved | closed` (default `open`). `Defect`: `{ id, defectRef, projectId, title, description, status, createdBy, createdAt, updatedAt }`; `defectRef` is `DEF-<n>`. On the link route, the new **optional** `defectId` (ULID) is additive/backward-compatible: when present the link points at a real `defects` row (validated in-project) and `defectRef` should be that defect's `DEF-<n>` key; when absent, `defectRef` is a free-text external ref (unchanged path). `DefectLink`: `{ id, testRunCaseId, defectRef, defectId, defectUrl, linkedBy, linkedAt, unlinkedAt, unlinkedBy }` — `defectId` is `null` for external refs.

### Admin role definitions + API keys (Phase G)

Global/org-scoped (the Admin panel is not project-scoped). Session auth gated by a global-admin-or-above check (`super_admin`/`admin`); the actor's `orgId` is derived server-side (never taken from the body). Built-in roles (`isBuiltIn: true`) are guarded against update/delete.

| Method | Path | Body | Success | Error codes |
|--------|------|------|---------|-------------|
| GET | `/api/admin/roles` | — | `{ data: { roles: RoleDefinition[] } }` | `INSUFFICIENT_PERMISSIONS` (403) |
| POST | `/api/admin/roles` | `{ name, description?, isProjectLevel, permissions }` | `{ data: RoleDefinition }` (201) | `INSUFFICIENT_PERMISSIONS` (403), `DUPLICATE_ROLE_NAME` (409), `VALIDATION_ERROR` (400) |
| PATCH | `/api/admin/roles/:roleId` | partial `{ name?, description?, isProjectLevel?, permissions? }` | `{ data: RoleDefinition }` | `INSUFFICIENT_PERMISSIONS` (403), `ROLE_NOT_FOUND` (404), `DUPLICATE_ROLE_NAME` (409), `BUILT_IN_IMMUTABLE` (409), `VALIDATION_ERROR` (400) |
| DELETE | `/api/admin/roles/:roleId` | — | `{ data: { id } }` | `INSUFFICIENT_PERMISSIONS` (403), `ROLE_NOT_FOUND` (404), `BUILT_IN_IMMUTABLE` (409) |
| GET | `/api/admin/api-keys` | — | `{ data: { apiKeys: ApiKey[] } }` | `INSUFFICIENT_PERMISSIONS` (403) |
| POST | `/api/admin/api-keys` | `{ name, keyMasked, project, permissions, expiration, createdBy? }` | `{ data: ApiKey }` (201) | `INSUFFICIENT_PERMISSIONS` (403), `VALIDATION_ERROR` (400) |
| DELETE | `/api/admin/api-keys/:keyId` | — | `{ data: { id } }` | `INSUFFICIENT_PERMISSIONS` (403), `API_KEY_NOT_FOUND` (404) |

`RoleDefinition`: `{ id, name, description, isProjectLevel, isBuiltIn, permissions, createdAt, updatedAt }`; `permissions` is a boolean map (the frontend `RolePermissions` 16-key shape from `rbac.ts`, round-tripped verbatim) or `null`. `ApiKey`: `{ id, name, keyMasked, project, permissions, expiration, createdBy, createdAt }`. `keyMasked` is the **already-masked display value**, not a real secret — real API-key secret management (hashing / one-time reveal) is out of scope. `createdBy` is only persisted if it resolves to a real `users` row in the org, else stored as `null`.

---

## Audit History

**Route:** `/audit`

**Current state:** Frontend prototype only.

**Real/API-backed, mock-backed, or placeholder:** Mock-backed.

**Data source:** `fresh/data/seed.ts` (`AUDIT_EVENTS`).

**Data shown:** Audit timeline, event type icon, actor/action HTML, context line, timestamp. Filter chips (client-side).

**User actions:** Filter by event category; export button (visual only).

**Future API contract:**
- `GET /api/audit-events?module=&actor=&from=&to=`

**Known backend dependency:** `audit_log` table written on run create and case result update; **no read API**.

**Out of scope:** Real-time feed, pagination, export, write from UI.

---

## Defects

**Route:** `/defects`

**Current state:** Frontend prototype only.

**Real/API-backed, mock-backed, or placeholder:** Mock-backed.

**Data source:** `apps/web/src/lib/relay/mock-data.ts` (`MOCK_DEFECTS`) + `FreshProvider.defectsById` (local `DEF-*` from executions).

**Data shown:** Defect table (ID, title, severity, status, module, owner); detail panel. Local demo defects appear alongside static TI-* rows.

**User actions:** Search; filter by status/severity; select row for detail; new defect button disabled — create from Test Runs instead.

**Notes:** This section describes the pre-`mvp-backend` prototype behaviour. **Current (`mvp-backend`, Candidate 1):** internal defects are now first-class DB entities (`defects` table, `DEF-<n>`), with a nullable `defect_id` FK on `run_defect_links`; the seed creates none yet, so real projects still fall back to `MOCK_DEFECTS` until defects are created. See "New backend endpoints → Defect entities" above for the contract. No Jira sync.

---

## Settings

**Route:** `/settings`

**Current state:** Frontend prototype only.

**Real/API-backed, mock-backed, or placeholder:** Mock-backed.

**Data source:** `apps/web/src/lib/relay/mock-data.ts` (workspace modules, users preview).

**Data shown:** Workspace fields (read-only), module list, users/roles table, local demo status notes.

**User actions:** View only — inputs are read-only.

**Future API contract:**
- `GET /api/workspace`
- `GET /api/users`
- `PATCH /api/workspace/settings`

**Known backend dependency:** Seed users/projects exist; no settings API yet. Real login/session now exists (`/login`, NextAuth) but this screen is not yet wired to the real `/api/users`/`/api/projects` routes.

**Out of scope:** SSO configuration, API keys, billing.

---

## Reports

**Route:** `/reports`

**Current state:** Placeholder screen.

**Real/API-backed, mock-backed, or placeholder:** Placeholder.

**Data shown:** Planned-module message and future API list.

**User actions:** Navigate back to dashboard.

**Future API contract:** `GET /api/reports`, `GET /api/reports/execution-summary`

**Out of scope:** All report generation until backend contract exists.

---

## Integrations

**Route:** `/integrations`

**Current state:** Placeholder screen.

**Real/API-backed, mock-backed, or placeholder:** Placeholder.

**Data shown:** Planned-module message.

**Future API contract:** `GET /api/integrations`, `POST /api/integrations/:provider/connect`

**Out of scope:** OAuth flows, webhooks, third-party SDKs.

---

## Shared: URL routing (project key prefix)

**Pattern:** `/:projectKey/:moduleSlug`

| Module slug | Screen | Legacy redirect |
|-------------|--------|-----------------|
| `dashboard` | Dashboard | `/dashboard` |
| `cases` | Test Cases | `/cases`, `/test-cases` |
| `testruns` | Test Runs (demo execution) | `/runs` |
| `plans` | Test Plans | `/plans`, `/test-plans` |
| `audit` | Audit History | `/audit` |
| `defects` | Defects | `/defects` |
| `settings` | Settings | `/settings` |
| `reports` | Reports (placeholder) | `/reports` |
| `integrations` | Integrations (placeholder) | `/integrations` |

**Sync:** `ProjectRouteSync` (in app layout) parses URL key → `setActiveProject`. Unknown key → redirect to `/${activeProjectKey}/${module}` or `/DP/dashboard`.

**Helpers:** `apps/web/src/fresh/lib/project-routes.ts`, `useProjectHref()` hook.

**Exceptions:** `/runs/api` and `/api/*` are **not** project-prefixed. Root `/` redirects to `/DP/dashboard`.

---

## Shared: Project switcher (top bar)

**Component:** `apps/web/src/fresh/components/ProjectSwitcher.tsx`, `CreateProjectModal.tsx`

**Used on:** `/:projectKey/cases` (via `FreshTopbar`), `/:projectKey/testruns` (inline in `RunsScreen` top bar)

**Current state:** Frontend prototype — **fully functional** multi-project workspace with URL sync.

**Data source:** `FreshProvider` (`projectsById`, `activeProjectId`, project-scoped entities).

**Behavior:**
- Button always shows **active project name** (from store, synced with URL).
- Dropdown lists all projects; click selects, sets `activeProjectId`, and navigates to same module under new key.
- **Create project…** — opens modal (`CreateProjectModal`) with Name, Key (auto-uppercase, `[A-Z0-9_-]`, unique), Description (optional). On submit: create project, activate, navigate to `/:key/dashboard`. New projects have **no** `seedTemplate` (blank dashboard placeholder).
- **Add demo project** — clones the immutable demo template (`demo-template.ts`); assigns next available key `DP1`, `DP2`, …; name `Demo Project N`; sets `seedTemplate: 'demo'`; activates project; navigates to `/:key/dashboard`. Always uses pristine template, ignoring edits to existing demo projects in session.
- **Project settings** — menu item present, **disabled** (coming soon).
- **Rename** — pencil icon per row; inline save (name only).
- **Delete** — trash icon; `window.confirm`; **cascade delete**. Deleting active project activates another or creates Demo Project / `DP`.

**Selectors exposed on `useFresh()`:** `getActiveProject`, `getProjectByKey`, `isProjectKeyUnique`, `listProjects`, `listActiveProjectFolders`, `listActiveProjectTestCases`, `listActiveProjectRuns`, `addDemoProject`.

**Future API contract:**
- `GET /api/projects`
- `POST /api/projects`
- `PATCH /api/projects/:projectId`
- `DELETE /api/projects/:projectId`

---

## Shared mock data locations

| File | Purpose |
|------|---------|
| `apps/web/src/lib/relay/mock-data.ts` | Central mock exports + defects/settings data |
| `apps/web/src/lib/relay/prototype-contracts.ts` | Route metadata for agents |
| `apps/web/src/fresh/data/seed.ts` | Legacy dashboard seed arrays (unused by `DashboardScreen`; retained for reference) |
| `apps/web/src/fresh/data/demo-template.ts` | Immutable demo template + clone helpers |
| `apps/web/src/fresh/data/demo-project-utils.ts` | Demo project clone helpers |
| `apps/web/src/fresh/data/FreshProvider.tsx` | In-memory state (`testlane-demo-v2`, schema v4) |
| `apps/web/src/fresh/data/run-utils.ts` | Run key helpers, v4 migration |
| `apps/web/src/fresh/components/TestRunsTopbar.tsx` | Seal, edit, report, More… menu |
| `apps/web/src/fresh/components/CreateRunModal.tsx` | Create run form |
| `apps/web/src/fresh/data/project-selectors.ts` | Active-project list helpers |
| `apps/web/src/fresh/lib/project-routes.ts` | Key-prefixed path helpers |
| `apps/web/src/fresh/components/ProjectSwitcher.tsx` | Top-bar project CRUD + switch |
| `apps/web/src/fresh/components/CreateProjectModal.tsx` | Create project form + validation |

---

## UI labelling convention

The per-screen source banner (`PrototypeBanner`) was **removed** on `mvp-backend` — screens are backend-wired now, so the "frontend prototype" labelling no longer applied. Remaining visual-shell modules (Reports, My Work, Milestones, AI Studio, Integrations) are identifiable by their static content only.
