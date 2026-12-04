# Testlane — Feature Flow Map

*Living document · Updated by each merge; last full check 2026-10-02 at `mvp-main` 4a1b7fd; organisations (WI-109) added 2026-10-16 on `multi-tenancy`*

Product and implementation flow map for the team. Complements authoritative contracts in `docs/_authoritative/**` with journey-oriented status and test checklists.

**For developers and agents:** Update this file whenever routes, module status, persistence, or user journeys change. Pair with [`user-guide.md`](user-guide.md).

---

## Modules and routes

**Canonical pattern:** `/:projectKey/:moduleSlug` — project key is uppercase in URLs (e.g. `DP`, `Web App`).

| Module | Slug | Screen component | Route(s) | Data state |
|--------|------|------------------|----------|------------|
| Dashboard | `dashboard` | `DashboardScreen` | `/:key/dashboard` | KPI / assignee / coverage / open-run / attention rows from `GET /api/projects/:id/dashboard`; trends + milestones still client-derived |
| My Work | `mywork` | `MyWorkScreen` | `/:key/mywork` | Real — `GET /api/projects/:id/my-work` (run summaries) + `GET …/my-work/runs/:runId/cases` (paged cases), Table + Card, `myWork.view` / `myWork.viewOthers` (NEW-08) |
| Test cases | `testcases` | `CasesScreen` | `/:key/testcases`, `/:key/testcases/tc/:caseKey` | **API / MySQL** — comments, requirement links, typed custom-field values **and activation**; folder delete recycles the subtree and asks whether its cases go to the Recycle Bin too (WI-163); list pages 10/25/50/100 from the server |
| Test plans | `plans` | `PlansScreen` | `/:key/plans` | **API / MySQL** — incl. query definitions (`test_plans.query_definition`) + resolved case lists; list pages 10/25/50/100 from the server |
| Test runs | `testruns` | `RunsScreenV2` | `/:key/testruns`, `/:key/testruns/tr/:runKey`, `/:key/testruns/tr/:runKey/tc/:caseKey` | **API / MySQL** — slim summaries, globally filtered 50/100/250 membership pages, active-case-only step detail and existing execution writes |
| Milestones | `milestones` | `MilestonesScreen` | `/:key/milestones` → dashboard | **Hidden (code retained)** — VF-32 / SN-20; route redirects to `/:key/dashboard`; screen kept for later restore |
| Requirements | `requirements` | `RequirementsScreen` | `/:key/requirements` | **API / MySQL**; Jira-only create/link in a centred modal; multi-select Jira link; hideable/resizable detail (480px default, min 360); read-only Jira description; unlink cases; list pages 10/25/50/100 from the server |
| Defects | `defects` | `DefectsScreen` | `/:key/defects` | **API / MySQL**; sibling of Requirements; Jira-only create/link in a centred modal; multi-select Jira link; hideable/resizable detail (480px default, min 360); read-only Jira description; list pages 10/25/50/100 from the server |
| Reports | `reports` | `ReportsScreen` | `/:key/reports` (+ public `/share/reports/[token]`) | On-screen metrics from the server (`GET …/reports/summary`, paged `…/reports/drill-down`; WI-133); saved views on the server (`saved_reports`, private or shared with the project); export history in localStorage; **Share** stores a server-computed snapshot; file generation for run/dashboard/reports is server-side |
| Help | `help` | `HelpScreen` | `/:key/help` (`/:key/aistudio` redirects) | N-WI-12: the guide, step-by-steps, videos and shortcuts from Testlane's copy of the BookStack Testlane book (`/api/help/*`); `?from=<module>` opens that screen's guide |
| Settings | `settings` | `ProjectSettingsScreen` → `AdminProjectPanel` (`variant="page"`) | `/:key/settings` | BUG-233: the active project's settings for anyone with `projects.edit` on it, from the project menu's Project settings; tabs Details, Settings, Custom fields, Members (WI-126: `GET /api/projects/:id/members` and `…/members/candidates`, writes through `…/roles`) (+ Integrations for org level ≤ 1); others see a no-access line. Admin → Projects keeps the side panel (CONSOL-01) |
| Integrations | `integrations` | `PlaceholderScreen` | `/:key/integrations` | Placeholder |
| Audit | `audit` | `AuditScreen` | `/:key/audit` | **API / MySQL** (screen-level fetch through `useAuditTrail`): Audit Trail entity table, server-side area / actor / date filters, URL-synced; a row opens the entity's trail with old → new in a right-hand panel; Export (CSV or PDF, WI-219) of the filter is server-side (NEW-12); local projects show an empty state |
| Login | — | `LoginScreen` | `/login` (top-level; `/:key/login` redirects here); CAS callback `/auth/cas/callback` | **Real auth gate** — NextAuth Credentials + optional dark-by-default CAS/SSO |
| Product walkthrough | — | `DemoPage` | **`/demo` (public / unauthenticated)** — assets under `/demo/*` | Fixed navy single-page walkthrough (no theme toggle); video + chapter grid + features; no session/DB (NEW-18 redesign) |
| Account | — | `AccountShell` + `ProfilePageContent` / `AccountPageContent` | `/account` → `/account/profile` (My Profile), `/account/settings` (My Account); every signed-in, active user; My Account's **Change email address** (WI-139) sends a confirm link to the new address, which opens the public `/confirm-email` page; reached from the profile menu; `/admin/profile` and `/admin/account` redirect here (`next.config.ts`); My Account's **API keys** section (WI-110) shows for roles with Create own API keys and for anyone a key acts as |
| Admin | — | `AdminShell` + page content | `/admin` (→ `/admin/organization`), `/admin/organization` … `/admin/audit-trail` (old `/admin/audit-log` redirects), `/admin/import-history`, `/admin/background-jobs`, `/admin/mail`, `/admin/automation` (WI-158b), `/admin/about` (build version, WI-27) | Users, role definitions, API keys, SMTP settings, custom-field catalog/assignments, the org-wide audit log, and import history: **API / MySQL** (global-admin sessions), for the organisation the admin is working in (WI-109); `/admin/organization` is the real Organisation page; Admin › Automation (sources, fields, retention) is **API / MySQL** (`/api/admin/automation`) and Super Admin only (WI-113, WI-158b B1) |
| API runs | — | `ApiRunsWorkspace` | `/runs/api` | **API / MySQL** |
| Support desk | — | `SupportShell` + `SupportTicketList` / `SupportTicketPage` | `/support` (→ `/support/tickets?queue=new`), `/support/tickets?queue=<queue>&q=<text>`, `/support/tickets/SUP-<n>` | N-WI-22: support staff (server gate in `app/support/layout.tsx`, `getSupportActor`): users with the support flag, and active Super Admins always. Six fixed queues (New, Mine, My tier, Waiting, Breaching soon, Resolved (awaiting confirmation)) with counts; list of ref, summary, org, reporter, priority, state, tier, assignee, who spoke last and the SLA chip. Every org's tickets (support is cross-org by design). Talks to `/api/support/**` through `lib/testlane/support-client.ts` (re-exported by `fresh/components/support/desk-api.ts`) |

**Legacy unprefixed redirects** (`LegacyRouteRedirect`): `/dashboard`, `/cases`, `/runs`, `/plans`, etc. → `/:activeProjectKey/<module>`.

**Auth gate:** `apps/web/src/middleware.ts` requires a valid NextAuth session for every page route except `/login`, `/forgot-password`, `/reset-password`, `/confirm-email` (WI-139), `/auth/cas/callback`, `/demo`, `/demo/*`, `/share/*`, `/_next/*`, `/fonts/*`. All of `/api/**` is exempt from this page-redirect gate — each API route handler does its own session check and returns a JSON 401 (BUG-48, 2026-09-05: previously only `/api/runs`, `/api/mail`, and a few others were exempt, so unauthenticated calls to the rest of `/api/**` got an HTML 307 to `/login` instead of a JSON 401). Logged-out page visits redirect to `/login?callbackUrl=<original path>`.

**Organisations (WI-109):** every user except Super Admins belongs to one organisation; a Super Admin works in one at a time, their **effective org** (`users.active_org_id`, NULL = their home org; browser sessions only, an API token always acts in the home org, BUG-271), switched with `PUT /api/me/org` (`{ orgId }`; Super Admin only, browser session only: an API token gets 403 `SESSION_REQUIRED`) from the org pill before the project switcher, the profile menu's **Organisation** row or the Admin top bar. `GET /api/me` returns `orgId` and `org` (the effective org), `homeOrgId` and `isSuperAdmin`. A switch clears the browser's server-state cache (`testlane-demo-v2`, `testlane-open-folder`, every `testlane.runFilters:*` entry) and stops FreshProvider persisting for the rest of that page, then reloads the same Admin page or the new org's first project.

**Org links (WI-109):** a Super Admin's project addresses carry `?org=<org slug>` (added by `ProjectRouteSync` when missing; a run case's Copy link includes it). Opening a link for another active org asks a Super Admin "Switch organisation?" (WI-194): Switch moves them there and reloads the same address; Stay (or Escape) keeps them in their org on the active project (never the same key in their org) with "Stayed in <org>."; an unknown or inactive slug toasts "Organisation … wasn't found" and stays. Nobody else's address ever changes; for them a link naming another org is "Project … wasn't found" (never their own project with the same key). A notification or Background Jobs item from another org opens through the same `?org=` link (BUG-255). Sign-in keeps the query.

**Root:** `/` → last-active project's dashboard when `testlane-demo-v2` has one; otherwise `/DP/dashboard` (the richly-seeded Demo Project, slug `dp`, remains the default landing project).

**Exceptions:** `/runs/api`, `/api/*` — not project-prefixed.

**Route helpers:** `apps/web/src/fresh/lib/project-routes.ts`  
**Machine-readable metadata:** `apps/web/src/lib/testlane/prototype-contracts.ts`

**Known route gap:** `/:key/cases` → **404** (slug renamed to `testcases`; unprefixed `/cases` still redirects).

---

## Main user journeys

### 1. First-time demo (no Docker)

```
/ → /DP/dashboard → browse testcases → open testruns/tr/00001 → execute case → seal run
```

### 1b. Public walkthrough from login (NEW-18)

```
/login → Watch the product walkthrough → /demo → Return to Testlane → / (→ /login if logged out)
```

### 1c. Work a support ticket (N-WI-22)

```
sidebar Tickets → /support/tickets?queue=new → open SUP-<n> → Pick up (New → Open) → triage (impact, priority, tier, tags, links)
  → internal note (default) / Reply to reporter (first response met) → Wait… with a reason (SLA paused or running) → Resolve
  → reporter confirms (Closed) or reopens; an RCA draft waits for a lead's Approve and send
```

### 2. Create and execute a new run

```
/:key/testcases (optional: select cases)
  → Create test run OR /:key/testruns → Create run modal
  → /:key/testruns/tr/:runKey
  → + Add cases: picker over the whole project (folders, search, Select all N results) → Add N cases
    (1,000 or more: background job, progress under the bell)
  → select case → mark step/case results
  → Close test run (seal)
```

### 2b. Re-run a run

```
/:key/testruns/tr/:runKey → More… → Create re-run
  → option (Failed only / Failed + Blocked / Everything except Passed / Custom), counts from the server
  → Keep original assignees or Reassign all to … → Create re-run (N cases)
  → /:key/testruns/tr/:newRunKey (the server built it from the source run's available cases)
```

### 3. Manage test library

```
/:key/testcases
  → folder navigation → quick create / new case modal
  → row ⋯ menu (duplicate, edit, delete)
  → detail panel edit → persists to MySQL via API
  → pick rows or Select all → Edit fields → field + value → server count ("N of M will change") → PATCH …/cases/bulk set_fields → inline, or a bulk_cases job from 1,000 cases (WI-136)
```

### 3b. Copy or move test cases to another project (SN-17)

```
/:key/testcases → pick rows, Select all in a folder, or a folder's Move/Copy control
  → Move or copy dialog: Move | Copy, Project picker (projects you can create cases in), destination folder
  → server count and what comes along (archived cases a folder move leaves behind)
  → PATCH …/cases/bulk with targetProjectId (withFolders for a folder) → inline, or a bulk_cases job from 1,000 cases
  → notice with the server's counts; Background Jobs shows the job, and when it completes an
    Open folder action (bell row, notification, Admin › Background Jobs) that opens the target
    project's Test Cases with the result folder selected (BUG-280: also in another org, for a Super Admin,
    the folder travelling in the link as `openFolder=`; a switch cancelled at its prompt leaves nothing to open later)
  → a folder move (job): the folder stays in the source until the last chunk, which takes the folder
    across; a move that stops for good leaves it in the source and its moved cases in No folder in the target
  → while the job runs, its folders (and an import's) refuse rename, move, delete, purge and
    bulk actions: 409 JOB_IN_PROGRESS, "A background job is still working on this…"
```

### 4. Multi-project workflow

```
ProjectSwitcher → select / create / add demo project
  → new blank project grants its creator project-level admin membership
  → URL rewrites (/:oldKey/module → /:newKey/module)
  → scoped folders, cases, runs per project
```

### 5. Admin configuration

```
/admin/custom-fields → define field types/options and persist concrete project assignments (MySQL)
/admin/projects → select project → activate assigned custom fields (server, `POST …/custom-fields/active`)
/admin/projects → side panel with unsaved Details, Settings or Custom fields edits → another row, the same row, ×, the name link, the Archived toggle, Archive of that project, or the panel's Go to User management / Go to Integrations links → the unsaved-changes prompt first; Keep editing keeps the panel and the edits (BUG-219, WI-145)
/admin/projects → row ⋯ → Archive → confirm → the project leaves the switcher, every list and deep links for everyone; Archived toggle → the archived list (archived on, by whom) → row ⋯ → Restore → back unchanged (WI-102; org admins only)
/admin/projects → Archived → row ⋯ → Delete (Delete projects on the org role: Super Admin and Administrator, WI-140; only with `ALLOW_PROJECT_DELETE=true`) → type the key → Delete project → the row leaves the list, the project is hidden everywhere at once, the bell's Background Jobs shows "Delete project" with its progress, then "Project <name> deleted" (no link); a failure brings it back to Archived with a failure notification (WI-102)
/admin/users, /admin/projects → the shared ListPager (Rows per page 10/25/50/100, default 25; "1–25 of N"; previous and next), paged in the browser; a filter or search goes back to page 1 (WI-122)
/admin/users → invite user (MySQL, global-admin sessions; role dropdown waits for `GET /api/admin/roles` so `roleDefinitionId` is a real ULID); opens with no role and no projects (N-WI-7)
  → the user joins the org the inviter is working in; POST /api/users takes the org from the session, and an `orgId` other than it is 403 (WI-52, WI-109)
  → Administrators invite into their own org only, with the searchable project picker (WI-112)
  → a Super Admin also picks the Organisation (default: the one they're working in); another org allows only that org's built-in Administrator role and no project access (any other role, or a role from another org, is 403), and the invite email and audit row are that org's
/admin/users → Invite from CSV (WI-111; CSV only, up to 500 rows a file) → POST /api/users/bulk validateOnly (every row checked with createUser's rules, nothing written) → preview with each row's status
  → Invite: the ready rows in chunks of 25, one request after another → createUser per row (audit `bulkInvite: true`) → project_roles granted on the server (assignProjectRole per key) → results, Download failed rows / Download results
  → a new org's first Administrator has no projects: they reach /admin/* and are pointed to Admin › Projects
/admin/organization → General information (name, slug, created) of the org you're working in; an Administrator renames it (PATCH /api/admin/organisations/:orgId `{ name }`)
  → Super Admins: Organisations table (users, projects, status) with + Create organisation (POST, the org and its seven built-in roles), Rename, Deactivate / Reactivate; a Super Admin's home org can't be deactivated; PATCH with name and isActive checks both before writing either; POST and PATCH need a browser session (403 SESSION_REQUIRED for an API token)
/admin/users → row click or row menu Edit → user panel on the right (/admin/users?user=<id>; WI-121) → Save → PATCH /api/users/:id with only the changed fields (email included, WI-120), then POST /api/projects/:id/roles for each newly ticked project (org role) and DELETE for each unticked one; project access comes from GET /api/users `projectRoles` (BUG-202)
/admin/roles → permission editor: pick a role on the left, change its permissions with switches, save (MySQL, global-admin sessions; `?role=<id>` selects a role, `&tab=members` opens its Members tab, `&perm=<key>` filters the list to roles with that permission)
/admin/roles → "…" → Duplicate → "<name> (copy)" opens as a new custom role; Delete on a role someone still has → 409 ROLE_IN_USE with the holders' counts (BUG-223)
/admin/roles → Members tab or a role's "N users" → /admin/users?role=<role name> (Role filter preset); a member's Manage → /admin/users?q=<email> (read only on the role page; roles change in User Management)
/admin/mail → save encrypted SMTP overrides → verify / send test email (MySQL; save and send test: Super Admin browser session only, BUG-286; read and verify: global-admin sessions)
Changes append to /admin/audit-trail (the org Audit Trail; /admin/audit-log redirects: NEW-12's table, chips incl. Organisation, Project / Actor / Date filters, trail panel, server export; WI-26)
/admin/import-history → list completed CSV imports and download stored error reports; ListPager over server pages (keyset, total from page 1 with includeTotal=1; WI-122)
/admin/background-jobs → every background job in the organisation, filterable by project, state and type (F12); ListPager over server pages, a filter goes back to page 1, the 5 s refresh reloads the current page in place (WI-122)
```

### 5b. Actor attribution and user lifecycle (audit-attribution)

```
Session (NextAuth JWT)
  → API route resolveSessionActor → service actorId on write
  → read-time LEFT JOIN users.name (+ isActive for strikethrough)
  → UI via user-directory.ts (roster cache; includeInactive for display)

/:key/testruns → More… → Show history → run created-by/at + execution events
/:key/audit + /admin/audit-trail → formatAuditTimestamp (UTC)

/admin/users → Disable | Remove (both → is_active=0; audit user.disabled | user.removed)
              → Reassign… → POST /api/users/:id/reassign → bulkUpdateCases + bulkAssignRunCases + setRunAssignees
```

New test cases (the create popup and Quick create) default Owner to the signed-in user when they are an active member of the project, matched by user ID in the project member list; otherwise to **Unassigned**. The Owner drop-down always offers **Unassigned** first, in the popup and in the case editor.

### 6. API validation path (backend slice)

```
pnpm docker:up && pnpm db:migrate && pnpm db:seed
→ /runs/api → create run → update case result
→ pnpm api:validate
```

`/DP/testruns` and `/runs/api` both run against the real backend. `/api/runs/*` is session-only; `pnpm api:validate` signs in and sends the session cookie.

---

## Data persistence model

| Layer | Mechanism | Scope |
|-------|-----------|-------|
| Source of truth | **MySQL via the real API** (`/api/projects/*`, `/api/runs/*`, `/api/users/*`, `/api/admin/*`) | Projects, folders, cases (+ comments + requirement links), plans (+ query definitions + case lists), runs (+ case/step results + descriptions + execution events), requirements, defects, audit log, users, role definitions, API keys |
| UI state | `FreshProvider` + `useReducer`, **synced from the API** for real projects (`SYNC_REAL_PROJECT_DATA` on project activation; **wait-for-server** write-through on mutations, except optimistic P/F/B/S result recording with rollback) | In-memory React state |
| Browser persistence | `localStorage` key **`testlane-demo-v2`** | Cache of navigational + remaining **local-only fields** (the "Testlane Admin" actor + mock admin roster fallback, export history, **folders**). Saved report views of real projects are a cache of server rows (`saved_reports`, N-WI-9), refetched with the Reports screen; only the browser-only demo project's stay local. The schema step that moved them dropped browser-saved views of real projects (not imported). **Cases, runs, plans, requirements, and defects are not persisted** (PERF-3a) — page 1 re-fetches on load. Custom-field catalog, assignment, per-project activation, and case values are MySQL. |
| DB seed | `packages/db/src/seed/` (`pnpm db:seed`) — 6 projects incl. the richly-seeded **Demo Project**; DP/Admin Portal/Payments API/Billing share the full 9-person roster while Web App is 3-person and Mobile App keeps its 1-person roster | Real rows; environment-opted global-admin reset supports one-project content, all-project test data with identity/config preservation, or full baseline restore |
| Static mock | `mock-data.ts`, seed arrays | Defects DEF-* rows, static shells (Milestones) |

**Active project sync:** `ProjectRouteSync` reads URL project key → `setActiveProject` (held until real projects register, avoiding redirect flicker). Unknown/stale keys still fall back to the active project (or `DP`) but now show a dismissible toast. Switcher writes URL + state together. A refused request (403) re-reads the project list (at most every 15 s), so a project archived or taken away in another session is left with the same notice (BUG-322).

**BootGate (no projects in client state):** `FreshProvider` renders `BootGate` instead of the app shell when `projectsById` is empty or the project fetch failed/deactivated/session-expired. Resolved states (2026-09-09, `boot-gate-no-project-access`; session-expired 2026-09-22, BUG-82):

| State | Trigger | UI |
|-------|---------|-----|
| Connecting | First fetch in flight | Spinner + optional Retry/Reload after 10s |
| No projects yet | Fetch OK, `[]`, user has no `projectRoles`; also after your last project is archived, deleted or your access is removed, without a reload (BUG-315) | Light-on-navy copy, minimal bar with `UserMenu` (sign-out), Retry |
| Session expired | Fetch returned `UNAUTHORIZED` (401) — stale JWT / `passwordEpoch` mismatch | Clear "session has expired" copy, **Sign in again** → `signOut` + `/login` |
| Can't load projects | Fetch threw for another reason (network/DB; a network failure on first load is retried once, 1 s later) | Dev/ops copy (`pnpm db:seed`), Retry + Reload page |
| Account deactivated | Fetch returned `INSUFFICIENT_PERMISSIONS` (`actor.isActive === false`) | Admin-contact copy, same minimal bar + Retry |

A successful empty fetch clears the cached real projects in `testlane-demo-v2` (`REGISTER_REAL_PROJECTS` with `[]` removes them, BUG-315), so BootGate shows **No projects yet**. A failed fetch leaves the cache as it was. A failed first load or Retry still shows the matching error state above, cached projects or not; a failed 403 re-check (BUG-322) shows only Session expired or Account deactivated, and otherwise just logs a warning.

---

## localStorage schema notes

| Field | Value |
|-------|-------|
| Key | `testlane-demo-v2` |
| Current version | `DEMO_SCHEMA_VERSION` in `demo-model.ts` (read it there; never trust a number in a doc) |
| Migration file | `migrate-demo-state.ts` |
| On failure | Reset to seed (`buildInitialDemoState()`) |

### Version history

Each step is commented in `migrate-demo-state.ts` (`// vN → vN+1: …`): read it there, not in a doc.

**Rule:** bump `DEMO_SCHEMA_VERSION` and add a migration step for every shape change.

**Key state fields:** `projectsById`, `activeProjectId`, `folders`, `cases`, `runs`, `currentRunIdByProject`, `nextRunNumByProject`, `nextCaseNumByProject`, `adminSettings`, `currentActorUserId`, `plansById`, `nextPlanNumByProject`, `requirementsById`, `defectsById`, `nextRequirementNumByProject`, `nextDefectNumByProject`, `savedReportsById`, `exportsById`.

Detail: [`docs/_authoritative/DOMAIN_MODEL.md`](../_authoritative/DOMAIN_MODEL.md).

---

## Role / RBAC behaviour

### Today (enforced)

| Role | Capability (summary) |
|------|------------------------|
| Super Admin / Administrator (`level` 0–1) | Org admin via `assertGlobalAdmin` (`level <= 1`); project writes via `assertPermission`; auto-granted every active project |
| Editor and other contributor-tier built-ins (`level` 2–5) | Permission map on the attached `role_definitions` row; explicit `project_roles` row required to see a project |
| Viewer (`level` 6) | Read-only permission map; explicit `project_roles` row required |

Effective access is the **permission map** on the attached `role_definitions` row. Hierarchy checks use `role_definitions.level` (lowest number wins). Migration `0050` dropped `users.global_role` and `project_roles.role`. **Role-level ceiling (BUG-161):** an actor may grant a role only when `role.level >= actor.level`, and may manage a user only when `target.currentLevel >= actor.level`. Equal level is allowed, except that only a strictly higher role changes the email, password or role of a user at Administrator level or above, or makes an API token acting as them (BUG-270, `assertOutranksAdminTarget`): a Super Admin for an Administrator, nobody for a Super Admin but themselves (password, role; nobody changes their own email); a more powerful subject is refused with `ROLE_ABOVE_ACTOR` (403). Project role assign/unassign uses the actor's effective level in that project and requires the role to belong to the project's org.

Source: `packages/db/src/rbac/permissions.ts` + `assertPermission`. Historical four-level table: [`ARCHITECTURE_BASELINE.md`](../_authoritative/ARCHITECTURE_BASELINE.md) § RBAC.

### Enforcement surfaces

| Area | Behaviour |
|------|-----------|
| All `/api/projects/*`, `/api/users/*` routes | **Real session auth** (`resolveSessionActor`) + real RBAC (`assertPermission()` / global-admin checks) enforced server-side on every read and write |
| `/api/runs/*` | **Session-only** (`resolveSessionActor`); `pnpm api:validate` signs in. Service-layer RBAC on mutations |
| Admin users UI | Wired to `/api/users/*` for global-admin sessions (list/invite/role/disable/password); non-admin sessions get a 403 with no local mock roster. Invite/edit persist `roleDefinitionId` and `projectAccess` as `project_roles` rows (`POST`/`DELETE /api/projects/:id/roles`); partial grant failures are toasted with the failing project keys. The account menu shows `role_definitions.name` from the session JWT (`roleName`). With `CAS_ENABLED` off, invite queues an invite email (sent straight away) unless **Silent invite** (`silentInvite: true`) is set, and returns a one-time password only when no email was queued (silent invite, suppressed address, failed enqueue; N-BUG-1). With `CAS_ENABLED` on, SSO-domain invites create an active account with **no** temp password (user signs in via SSO; SSO welcome mail is also skipped when silent); non-SSO-domain invites are refused. Password changes bump `password_epoch` (JWT invalidation within ~5s TTL). **Invite from CSV** (WI-111, `BulkInviteUsersModal`): upload, a server-checked preview (`POST /api/users/bulk` `validateOnly`), then the ready rows invited in chunks of 25 with project access granted on the server; failed rows and silent-invite passwords as downloads |
| Screens (UI layer) | Most writes rely on server-side RBAC and surface 403 failures; the destructive reset menu is hidden unless the session's global role is `admin`/`super_admin` **and** `GET /api/admin/reset` reports the environment flag on (VF-28; default hidden). Writes wait for the server and surface failures as dismissible error toasts (P/F/B/S is the one optimistic path, with rollback) |
| Seal / reopen run | UI toggle; Edit test runs, and re-open follows the project's run policy (WI-134: 403 `RUN_REOPEN_FORBIDDEN`) |

---

## Feature status table

| Module / feature | Status | Persistence | Notes |
|------------------|--------|-------------|-------|
| Login / session gate | **Implemented** | MySQL (`users.password_hash`, `password_epoch`, `password_changed_at`) + JWT cookie | NextAuth Credentials + dark-by-default CAS/SSO; `/api/auth/login-probe` for expiry / SSO_ENFORCED; `/auth/cas/callback`; forgot/reset pages; middleware gates pages |
| User + Project API (`/api/users/*`, `/api/projects/*`) | **Implemented** | MySQL | `UserService`/`ProjectService`; real RBAC; project creation atomically grants the creator project-level admin membership; called by the project picker + Admin users |
| Shell & navigation | **Implemented** | Client | Sidebar (Testing/Traceability groups), global top bar (New test case/run, Notifications bell (F8: server-kept, two tabs — **Notifications** with Unread/Read pills, Mark all as read and one action per item, and **Background Jobs** with your own jobs and live progress; 60-second unread-count poll; cross-project actions go through the project switcher's guards), Help), Cmd+K; screen-specific top-bar actions render before shared create controls so the global icon cluster and compact account avatar remain right-aligned; the avatar opens a Web App-style profile card (F7: initials, name, build version, email, role, Sign out; Escape and outside click close it); shared create/edit/Admin/shortcuts dialogs have a11y plus desktop header-drag, maximize, and invisible corner resize, wider centred defaults, reset-on-close, and stable focus while typing; Cmd+K remains fixed. The profile card (NEW-19, moved there by F7) shows `v0.1.0-beta+<short-sha>` from `NEXT_PUBLIC_APP_BUILD_VERSION`, or **dev build** when unset; the sidebar has no user card. The admin top bar is a separate shell and does not show the string. |
| Project switcher | **Implemented** | MySQL | Real DB projects, exactly as `GET /api/projects` returns them: a cached project the server no longer lists is pruned on the next load, with its cached rows (BUG-159; an empty response still changes nothing); F10: a **Search projects** field (focused on open, reset each time) filters by name or key, the header shows "Switch project (n of m)" while filtering, rows show the key, Arrow Up/Down move a highlight, Enter switches, Escape clears then closes, "No projects match this search." when nothing matches; the project list inside the dropdown scrolls (`max-height: min(60vh, 420px)`) so Create project… and the footer stay reachable; "Create Demo Project" deep-clones the seeded Demo Project via API (excluding the source project's dashboard customisation — the clone starts on the default layout; BUG-274: a source of 1,000 cases or more is cloned by a `project_clone` background job instead: the switcher shows "Creating the demo project copy in the background. It opens from the bell when it's ready.", the new project stays hidden until the job finishes, the bell's notification opens its Test Cases, and a failed clone leaves nothing); rename/delete hidden for real projects; global admins get environment-gated per-project, test-data-only, and full reset levels with distinct confirmation copy (all three now also clear dashboard customisation, GAP-08, and the reset projects' milestone reports with their files, N-BUG-80). VF-28: the Reset data section is absent from the DOM unless `ALLOW_WORKSPACE_RESET=true` (same signal the POST gate reads) |
| Dashboard | **Implemented** | MySQL (`GET /api/projects/:id/dashboard` SQL-counts KPI / assignee / coverage / open-run / attention rows; per-user/project `dashboard_layouts` + project-wide `dashboard_layout_presets`; trends still from synced state) | Canonical fixed default composition outside customisation; editable snap-grid with one full-width, equal-split KPI strip plus panels (Milestones card **hidden**, code retained — VF-32); grid container width is measured live (`ResizeObserver`) rather than assumed, so full-width cards genuinely span the container at any viewport; strip-level remove/add/drag/resize, KPI strip resizable down to 2 grid rows (was un-shrinkable at 4), guaranteed 12-column row fill even when members' minimum widths would otherwise exceed 12, overlap normalization, sequenced personal saves, and named shared presets; Skipped KPI; four-status trends/assignee bars; shared five-status run bars with hover breakdowns; scrollable growing panels, server-backed summary states, keyboard-readable donut incl. zero state, needs attention |
| Test cases — tree & table & CRUD | **Implemented** | MySQL (incl. activation) | Case CRUD/order/archive; All test cases view of the whole project, server-paged (WI-173); No folder row hidden when empty (WI-164); folder delete asks whether its cases go to the Recycle Bin too, and a folder restore brings them back (WI-163); Delete recycles (VF-18 Recycle Bin, no expiry, distinct from bulk Archive); Recycle Bin ⋯ menu + controlled select-all + Restore/Purge bulk bar; bulk Edit fields (priority, type, tags, one custom field; only changed cases get a version and a `case.updated` row, plus one `case.bulk_edit` summary; WI-136); creation actions hidden on Archive/Recycle Bin; Purge (Super Admin only) ends a case’s restore offer or permanently deletes a recycled folder subtree; folder delete recycles the subtree (Folder Recycle Bin restore; cases stay in No folder); cross-project case move, and bulk copy or move of picked rows, Select all scopes and folder trees to any project you can create cases in (SN-17, server-side, background job from 1,000 cases); real Runs-tab history; custom-field definitions/assignments/values/**activation** are real; list pages 10/25/50/100; filters (`conditions` / keyword / status chip) and column sort (`sortBy`/`sortDir`) run server-side via `packages/db/src/predicates/` against maintained `last_result`; Archived view uses the same paged API (`folderId=__archived__`) and omits Recycle Bin rows |
| Last-result reconciler | **Implemented** | MySQL | `pnpm db:reconcile-last-result` reports `last_result` drift (exit non-zero); `--repair` rewrites through `LastResultService`; optional `--project` |
| Test cases — comments (general + per-step) | **Implemented** | MySQL (`case_comments`) | Write-through on add; author = session actor |
| Test cases — URL sync | **Implemented** | — | `/testcases/tc/:caseKey` |
| Test plans — list & detail & CRUD | **Implemented** | MySQL | `PLAN-<nnn>` refs; Archive (`POST …/plans/:id/archive`) is permanent (`status='archived'`, no countdown) with an Archived list view and Unarchive; delete recycles (VF-18 Recycle Bin, no expiry); Recycle Bin ⋯ menu + controlled select-all + Restore/Purge bulk bar; New plan hidden on Recycle Bin; restore returns prior status (draft, active, or archived); archived plans cannot spawn runs; Purge (Super Admin only) is a real row delete |
| Test plans — query groups | **Implemented** | MySQL | Select cases and folders… tree (shared `CasePicker`, plan mode) writes ticked folders to Folder queries and ticked cases to Static queries (N-WI-8); Static cards, pills and the preview read the server's ids and rows by id, never loaded cases (N-BUG-25). Definitions persist to `query_definition`; server evaluates via `packages/db/src/predicates/` (plan-parity) and rewrites `test_plan_cases`; preview at `POST …/plans/resolve` |
| Test plans — spawn run | **Implemented** | MySQL | Waits for edits, persist-resolves on the server (`POST …/plans/:id/resolve`), then creates the real snapshot via `POST /api/runs` |
| Test runs — list & picker | **Implemented** | MySQL | `RUN-<nnnn>` refs; archived hidden |
| Test runs — execution UX | **Implemented** | MySQL (case **and** per-step results) | P/F/B/S + notes persist via the result endpoint; per-step results via `run_step_results`; results append `run_case_events`; result/step/case-row controls are real buttons with `aria-pressed`; active-case navigation keeps the case row visible (table `scrollIntoView({ block: 'nearest' })`); genuinely empty assignees display as Unassigned. Case auto-advance / ↑↓ follow on-screen folder order and expand collapsed folders (do not skip). Step auto-advance (default on) collapses the just-resulted step and opens the next unresolved one (forward-only). Auto-pass case (default off) sets overall Passed when every step is Passed and reuses the overall-result path. Multi-select: P/F/B/S ignored while >1 case selected; selection persists across filters and clears on run change; export `selectedCaseIds` follows the selection |
| Test runs — per-case assign | **Implemented** | MySQL (`test_run_cases.assigned_to`) | Single + bulk via `PATCH /api/runs/:runId/cases/bulk` (1–1000 ids, `assignedTo` nullable); distinct from run-level `POST …/assignees` |
| Test runs — descriptions | **Implemented** | MySQL (`test_runs.description`) | Editable via the run edit flow |
| Test runs — list chrome | **Implemented** | — | No page H1; empty project omits Close/Edit/trash/More (Create on empty card only) |
| Test runs — seal / reopen / archive / delete | **Implemented** | MySQL | `PATCH /api/runs/:runId` `status:'archived'` is a Closed-only permanent archive (`recycledAt` NULL, `RUN_NOT_CLOSED` 409 otherwise); Delete is `POST /api/runs/:runId/recycle` from any status (Recycle Bin, no expiry); More… **Unarchive test run** restores a permanently archived run to Closed; header Recycle Bin lists recycled runs with row ⋯ / bulk Restore and Purge (Super Admin only; ends the restore offer, row stays archived); Create new run is hidden on Recycle Bin |
| Test runs — create (ad-hoc) / duplicate | **Implemented** | MySQL | `createRun` takes an optional `testPlanId`; ad-hoc runs snapshot from supplied live case ids; automated runs via the API: `POST /api/projects/{projectId}/automation/results` (VF-40) makes or reuses an automated run from a CI pipeline's JUnit report or JSON body (WI-158a), shown with an Automated pill and its fields on the Details tab, and, while a job still fills it, a notice and a Receiving results pill (Results incomplete if the job failed); results can also be posted into existing cases and runs via the API (`target: "cases"`, WI-158a: cases by key, the run by id or title, executed by the API key's user) (CI guide: `automation-results-api.md`) |
| Test runs — add cases to run | **Implemented** | MySQL | `POST /api/runs/:runId/cases` (`TestRunService.addCasesToRun`) — RUNS-14 |
| Test runs — URL sync | **Implemented** | — | `/tr/:runKey`, `/tc/:caseKey` |
| Requirements create/link + traceability | **Implemented** | MySQL (`requirements` + `case_requirements`) | `REQ-*` refs; run-aware coverage shared across screens; detail lists linked cases/runs; link is idempotent and multi-select from Jira search; case↔requirement unlink exists; create opens a centred modal |
| Defects module screen | **Implemented** | MySQL (`defects` + `run_defect_links` + `case_defects`) | **+ New defect** is Jira-only (VF-33g) in a centred modal; type/status/priority/assignee/description are Jira read-only; design-time **Linked test cases** (NEW-17) plus execution links; execution-tab unlink soft-stamps `unlinkedAt` |
| Defects in-run create/link | **Implemented** | MySQL (`defects` + `run_defect_links.defect_id`) | Failed/Blocked, in runs that aren't closed, only |
| Reports | **Implemented (computed + share + email)** | Server summary and drill-down reads + localStorage + `report_shares` + outbox | Real Reports module: scope/range/compare, KPIs, trends, drill-down (200 rows a page, Load more), top failing, coverage, effectiveness, all counted on the server over every run in scope (WI-133); saved views on the server (private, or shared with the project; creator or admin edits) + export history local; Share stores a **server-computed** frozen snapshot, lists active links, and can revoke them; **Email share link** queues `report.share` via the outbox |
| Attachments | **Implemented** | S3 (MinIO locally) + MySQL `attachments_metadata` rows (legacy base64 rows still read) | Case-detail Attachments tab + defect detail Attachments + step evidence + the result's Attachments row in the execution panel (WI-96); upload (pre-signed to S3)/list/preview/delete; limit from the server, 100 MB by default; downloads via `GET /api/attachments/:id/content` (Task 12, CASE-12; WI-92) |
| Export (dashboard / audit / run / reports) | **Implemented (server generate + client download)** | Server artifact + localStorage history | Shared `ExportDrawer` (close-out Area B): run/dashboard/reports generate via `POST/GET /api/projects/:id/exports` (CSV / print-HTML); the Audit Trail exports the current filter from `GET /api/projects/:id/audit/export` (or `/api/me/audit/export`; the admin org Audit Trail downloads `GET /api/admin/audit/export` directly, outside the drawer), CSV only, capped at 10,000 rows, falling back to the loaded rows if that call fails. The drawer's format choices are CSV and "PDF report" (WI-160: a print document in Testiny's layout, opened in the browser's print dialog to save as PDF; a run's Create report opens the **Create test run report** dialog instead of the drawer, and the PDF has no browser fallback); Excel is no longer offered (history saved as Excel still regenerates as CSV); download blobs are session URLs with a regeneration spec. List PDFs (WI-219: Audit Trail, Admin › Users) are print HTML built on the server by the shared `renderTablePrint` (landscape, header only) and printed by the browser, capped at the organisation's PDF export row limit (default 2,000). The print iframe is sandboxed (`allow-same-origin allow-modals`, BUG-502) |
| My Work | **Working** | MySQL (`test_run_cases.assigned_to`) | Server-filtered run summaries + per-run paged cases, Table + Card views, permission-gated person picker, case-id link into RunsScreenV2 |
| Integrations / Milestones | **Partial** | MySQL (`jira_integrations`, `jira_integration_project_scopes`) + mock/real Jira adapter | `/admin/integrations`: real Jira Cloud config (VF-33d), signing in with an API token or OAuth 2.0 (service account) (WI-75); Requirements/Defects link-create UI when scoped (VF-33e/f). `/:key/integrations` project route remains placeholder. **Milestones is hidden (code retained)** — VF-32 / SN-20; `/milestones` redirects to dashboard. (AI Studio was replaced by Help, N-WI-12.) |
| Settings (project) | **Working** | Server (`GET/PATCH /api/projects/:id/settings`) | `/:key/settings` page for `projects.edit` holders (BUG-233) and Admin → Projects → Settings tab; shows defect intake address (Phase 4c) |
| Audit (project) | **Implemented** | MySQL | Live `audit_log` (screen-level fetch): table, server-side filters, entity trail panel with old → new; every case/plan/run mutation audited, and `*.updated` rows record `oldValue` (NEW-12) |
| Audit (admin, org-wide) | **Implemented** | MySQL | `/admin/audit-trail` (old `/admin/audit-log` redirects, 307) on the same components through `useOrgAuditTrail`: Project column and filter, Organisation chip, org rows open their full trail from `GET /api/admin/audit`, direct server export `audit-trail-org-<date>.csv` (WI-26) and Export PDF (WI-219, print HTML, Project column, capped at the org's PDF export row limit) |
| Admin — user management | **Implemented** | MySQL (global-admin sessions) | List/invite/role/disable/password wired; status/role filters + filter-honouring CSV export (UTF-8 BOM) and Export PDF (WI-219: the page posts its filtered rows to `POST /api/admin/users/print`, which renders the print HTML capped at the org's PDF export row limit); row actions via kebab menu; one-time password reveal on the password invite path only when no invite email went out; with SSO on, SSO-domain invites skip the temp password and non-SSO-domain invites are refused; break-glass Testlane Admin protected; role compression; viewer sessions fall back to mock |
| Admin — role definitions | **Implemented** | MySQL (`role_definitions`, enforced via `assertPermission`) | Permission editor page (WI-25): roles beside their 47 enforced permissions as switches in five groups (Project includes Delete projects, WI-140; Execution includes Delete test runs, BUG-240; Personal includes Create own API keys, WI-110); the 20 unenforced keys are hidden and kept on save (WI-38). Create (a draft in the list), edit and delete persist; built-ins change permissions only, by a Super Admin only (WI-88); nobody turns off a permission on a role that decides their access; `role_definition_id` attaches a role to a user; Users/Roles pages fetch `/api/users` and `/api/admin/roles` directly |
| Admin — API keys | **Implemented** | MySQL (`api_keys`, `api_key_projects`, org-admin browser sessions) | Real API tokens (WI-98): create acting as a user, reveal once, revoke; `Authorization: Bearer tl_…` authenticates any route; only the hash is stored. WI-188: each key has an Access level (Full, Read only, Run results) and optionally a project list chosen from what the Acts as user reaches; an Access column in the list |
| Account — own API keys | **Implemented** | MySQL (`api_keys`, browser sessions) | WI-110: My Account › API keys (`/api/me/api-keys`): create a key acting as you (reveal once) with an Access level and optionally a list of your projects (WI-188), list every key acting as you with its access, revoke; creating needs Create own API keys (`apiKeys.create`) on the org role (Super Admin, Administrator, Project Administrator by default); at most 10 active keys per user |
| Admin — Email | **Implemented** | MySQL (`mail_settings`, global-admin sessions) | DB → env SMTP fallback; AES-256-GCM write-only password; verify and test-send controls |
| Admin — custom fields | **Implemented** | MySQL (`custom_field_definitions`, assignments, typed case values) | Catalog CRUD, full type rendering, required-on-write safeguard (enabled+assigned+active only), option lists, searchable project-assignment picker (VF-12), future-project assignment, clone coverage, cascade deletion, and counted impact previews before delete / type change / option narrowing / required-on |
| Admin — organisations | **Implemented** | MySQL (`organisations`, `users.active_org_id`) | WI-109: `/admin/organization` shows the effective org (name, slug, created; an Administrator renames their own); Super Admins get the Organisations table with create, rename, deactivate and reactivate, the org switcher and `?org=` links; every list, guard and write uses the effective org; mail goes out per org (an org's settings on another host don't inherit the env SMTP credentials) |
| Admin — automation: sources, fields, retention | **Implemented** | MySQL | WI-158b: `GET /api/admin/automation` lists the org's automation sources (per project, from its automated runs) and fields, merged with `automation_sources` / `automation_fields` (display names, retention overrides); the org retention period is `organisations.settings.automationRetentionDays` (Off by default). Display names label the run's Details tab. Super Admins only (WI-113, B1: the sidebar item and `/admin/automation` → `/admin-forbidden` for anyone else; the API answers 403) |
| Support tickets (N-WI-22) | **Implemented** | MySQL (`support_*` tables) | Model, API, SLA clock, emails and auto-close (`SupportTicketService`, `/api/support/**`), with the screens: **Report an issue** (Help's header, the user menu, and an error toast's **Report this**, on every screen: project pages, /admin, /account and /support), **Help › My tickets** (`/:key/help?tab=tickets`) and the support desk at `/support` (the Tickets area; see the Support desk route row). Lifecycle: New → Open → Waiting (reporter, internal, Jira, release, RCA/CAPA) → Resolved → Closed (the reporter confirms, or 7 calendar days pass), or Cancelled; a resolved ticket can be reopened. Emails: the reporter on receipt, a public staff reply, an approved RCA, waiting on them, resolved and auto-closed; support on a new ticket and on the reporter's reply, reopen, confirm or cancel (the assignee, else everyone with the support flag; every active Super Admin counts) |
| Unsaved-changes guard | **Implemented** | — | App-wide draft-vs-original guard; execution screen excluded |
| RBAC enforcement | **Implemented (server-side)** | — | 403s on unauthorized writes; destructive reset controls are also hidden client-side for non-admin sessions and all reset services require `ALLOW_WORKSPACE_RESET=true`. Writes wait for the server and surface failures as dismissible error toasts (P/F/B/S is the one optimistic path, with rollback) |
| Global search (OpenSearch) | **Missing** | — | Cmd+K searches loaded lists in memory, plus cases on the server by key or title through the cases list `keyword` filter (WI-54); results deep-link to the case, run or plan |
| Export PDF/CSV (server-side) | **Partial (SRV-02)** | In-memory artifact Map | CSV and print-HTML generate on the server (generate-then-fetch-by-id). Real binary PDF/XLSX is not pursued (list PDFs, WI-219, are server print HTML the browser prints). The Audit Trail export is server-side CSV of the filter, capped at 10,000 rows (NEW-12). Report content/formats still un-agreed (SN-18(b)) |

---

## Dependencies between modules

```mermaid
flowchart LR
  Admin[Admin panel] --> CF[Custom fields]
  CF --> TC[Test cases]
  TC --> TR[Test runs]
  TP[Test plans] -->|spawn run stamps planId| TR
  TR --> Dash[Dashboard metrics]
  TR --> Audit[Audit mock]
  TR -.->|in-run only| Def[Defects]
  API["/runs/api"] -.->|parallel path| TR
```

| Dependency | Detail |
|------------|--------|
| Admin → Test cases | `AdminCustomField.projectIds` controls project availability; `custom_field_project_assignments.active` (cached as `activeCustomFieldIds`) controls which assigned fields render |
| Test cases → Test runs | Cases referenced in `run.caseOrder`; create-run from cases toolbar |
| Test plans → Test runs | Spawn run creates a run with `planId`/`planName` stamped; plan's query groups resolve case list for scope display |
| Test runs → Dashboard | Run cards, metrics, attention, and coverage derive from active run/case state |
| Project scope | All case/run/folder selectors filter by `activeProjectId` |
| Schema migrations | Any model change affects all modules using `FreshProvider` |

---

## Known limitations

- Every fresh screen is now wired to the real API
- `/DP/cases` 404; use `/DP/testcases`
- Run spawn does not snapshot case steps immutably (edits affect same case objects)
- `/:key/integrations` placeholder not in sidebar
- CasesScreen project-switch flicker (BUG-02) — deferred
- CSV case import is create-only; it maps built-ins, assigned custom fields, and staged new custom fields. Large files use `…/import/session` + `…/import/job` + sequential `…/chunks` (200 rows or 512 KB) + `…/ready`; drain runs `importCases` and reports progress on `bulk_jobs`; the job writes its folders and cases hidden and shows them all when it completes, and a job that fails for good keeps nothing (its cases, folders and created custom fields are removed; the dialog shows "Import failed. Nothing was imported." with its row errors and Export errors, no Finish choices; Import history lists it failed with 0 created) (WI-116). Rollback is a `import_rollback` job. The session still freezes the resolved custom-field assignment snapshot. Folder paths split on ` > ` into nested folders regardless of the root segment name; Testiny's `parent_folder_name` auto-maps to Folder. Description and Tags (`;`) columns import (WI-146); columns named after a project or org field map to it by name (`…/import/field-matches` with `headers` gives every importer the org fields); in migration mode owners preselect by email; a Testlane export's `'` formula guard is removed and `\[N]` / `\>` are literal. Everyday options can split `[N]` steps; a mapped **Template** column (`Steps` / `Text`) sets each case's template, and without one a CSV imports as before (Steps cases), except Testiny's export layout (`testcase_id`, `steps`, `expected_results`), where a row is a Steps case only with Split on and `[N]` markers, else a Text case holding its cells whole (WI-135); admin-only **Preserve test case IDs** still requires an empty project and an ID on every row. Priority/Type values outside Testlane's fixed lists pause for a translate-or-custom-field review. Needs-attention counts distinct rows and pages the failure list (100/page); **Export errors** covers every failed row up to the first 1,000 errors (a queued import keeps only those), and above that the completion screen says so and points to the full list in Admin → Import history. Every completed import writes a durable report (`import_reports`, 14-day / 256 MiB hybrid retention) listed at `/admin/import-history`. Map/Confirm use a paginated, vertically resizable preview. Multi-Select values use `;`; update-matching remains outstanding. Minimized imports show under the bell's Background Jobs tab and reopen from its **Open import** or the **Import** button (`GET /api/bulk-jobs/active?jobType=import`). The notifications panel is right-aligned under the bell, fully inside the window, and its list scrolls internally while tabs and pills stay put. Switching projects mid-import prompts; the job continues on the server.
- Testiny import (WI-141): with `TESTINY_ALLOWED_HOSTS` set, an org admin's Import dialog offers **CSV file** or **Testiny API**. Testiny: Connect (address + API key → `POST …/import/testiny/connect`: the key's user, organisation and projects with case counts) → Choose project (**Next**) → Choose cases (WI-175, WI-176: **Whole project**, **Choose folders** from a checkbox tree read by `POST …/import/testiny/folders`, a ticked folder locking its subfolders, or **Case IDs** typed as numbers or `TC-<n>`; then **Put the folders in** the project root or one of its folders, and **Inside a new folder named "<Testiny project> (Testiny)"**, ticked by default when Connect's `target.hasOtherCases` says the project holds cases an earlier Testiny import didn't make) → Fields (WI-177: `POST …/import/testiny/fields` reads the plan once per Testiny project; per Testiny field **Create "<name>"** with an editable name, **Use existing: <field>** listing only fields that can hold the values and that no other row uses, or **Skip**, defaulting to the plan's choice; **Create fields Testlane doesn't have** greys the Create rows) → Import (a summary of cases, folders and fields created, mapped and skipped and the parts included, **Keep Testiny's IDs as test case keys (TC-<id>)**, and **What to bring over**: Comments, Requirement and defect links, Test plans, Milestones, Attachments and inline images, Edit history, all ticked, sent as `options.include` once any differs, and counted by the unsaved-changes guard; `POST …/import/testiny/start` with `selection`, `targetFolderId`, `wrapInFolder` and `options` holding only what differs from the defaults → an `import_run` job with `source: 'testiny'`, whose last phase, unless `include.history` is false, writes each created case's Testiny edits as case versions with their editor and date, WI-174); the dialog then follows the job like a resumed CSV import (`ImportProgressView` with the job's phase message, minimise, result, Finish choices). The key lives only in the dialog's state and the Connect, folders, fields and Start request bodies; only the address is remembered in `localStorage`, per user.
- Testiny API migration (Tom's tool, not a screen): Testiny defects and requirements, with their case and result links, import through `docs/product/testiny-import-api.md` §5.16-§5.18 (WI-151); they show on Defects, Requirements, the case's tabs and the run view without a Jira connection, and refresh from Jira when the project's Defects or Requirements page is opened once Jira is connected.
- SN-08 landed: while case create/edit is open, Testlane polls `GET /api/projects/:id/custom-fields` and compares `assignmentSetVersion`; if assignments changed, save is blocked until **Refresh fields**.
- Folder tree counts and Create-test-run "All project cases" / "current folder" counts are server-authoritative (`GET …/folders` `{ folders, unfiledCount, totalCount }`, scoped to the open project). Ad-hoc run create omits the paged case cache so the server resolves the full project or folder subtree.
- On a project with more than 500 folders, the folder tree's roots start collapsed.
- Quick create / New case insert the new row into the current folder page immediately (server paging no longer hides it until refresh).
- Test Runs case list uses run snapshots. Opening a 5k-case run no longer fires one `GET /cases/:id` per member; leaving the page cancels any in-flight single-case load. `ensureCasesLoaded` refuses batches larger than 25.
- Authoritative docs may lag code ([`AS_BUILT_SNAPSHOT.md`](../_authoritative/AS_BUILT_SNAPSHOT.md) still references `/cases` slug in places)

---

## Future backend / API requirements

| Module | Expected APIs (minimum) |
|--------|-------------------------|
| Auth | ~~Session, user context~~ — **done** (`/api/auth/[...nextauth]`, NextAuth JWT); SSO built dark-by-default (`CAS_ENABLED`) — prod go-live still gated |
| Projects | ~~CRUD, membership, role assignment~~ — **done** (`/api/projects/*`, `/api/projects/:id/roles`, `/api/projects/:id/clone`); wired to the project picker + Admin |
| Test cases | ~~CRUD, folders, steps, create-only CSV import including custom-field targets~~ — **done** (`/api/projects/:id/cases/*`, `/api/projects/:id/cases/import` plus `/session` `/batch` `/finalise`, `/api/projects/:id/custom-fields`, `/api/projects/:id/folders/*`, `.../cases/:caseId/comments`); update-matching remains outstanding |
| Test plans | ~~CRUD, query definitions, spawn run~~ — **done** (`/api/projects/:id/plans/*`, `.../plans/:planId/cases`; spawn via `/api/runs`) |
| Test runs | ~~CRUD, seal, snapshot cases, case/step results~~ — **done** (`/api/runs/*`, `.../cases/:runCaseId/result`, `.../cases/:runCaseId/steps/:stepSnapshotId/result`) |
| Requirements | ~~CRUD, case linking~~ — **done** (`/api/projects/:id/requirements`, `.../cases/:caseId/requirements`); external refs outstanding |
| Defects | ~~CRUD, case/run linking, external refs~~ — **done** (`/api/projects/:id/defects`, `/api/runs/:runId/cases/:runCaseId/defects`); external tracker sync outstanding |
| Audit | ~~Read paginated log; write path~~ — **done** (`/api/projects/:id/audit`; every case/plan/run mutation audited) |
| Dashboard | ~~Aggregates from runs + defects and shared layouts~~ — **done** (`/api/projects/:id/dashboard`; trends off `run_case_events`; named project-wide layouts via `/api/projects/:id/dashboard-layout-presets`) |
| Admin roles / API keys | ~~Role definitions, API-key registry~~ — **done** (`/api/admin/roles[/:id]`, `/api/admin/api-keys`, `/api/admin/api-keys/:id/revoke`, global-admin) |
| Reports | ~~Screen + export~~ — **done** (on-screen numbers, file generation and share snapshots server-side, WI-133). Real binary PDF/XLSX and SN-18(b) content agreement remain outstanding |
| Search | OpenSearch fan-out (cases, runs, plans) — **outstanding** |
| Custom fields | ~~Definitions, assignments, typed values, CSV-import creation, and per-project activation~~ — **done** in MySQL/API (`custom_field_project_assignments.active`, GAP-06) |

Per-screen detail: [`FRONTEND_CONTRACTS.md`](../_authoritative/FRONTEND_CONTRACTS.md).

---

## Manual test checklist per module

**Layout baseline:** repeat key checks at **1280×720** (minimum supported laptop viewport) and **1440×900** — top bar must not overflow horizontally; admin sidebar metrics must match the main sidebar.

### Dashboard — `/:key/dashboard`

- [ ] The single full-width KPI strip shows equal-width Executed %, Passed, Failed, Blocked, Skipped, Active runs, and pass-trend components from live data
- [ ] Default view uses the fixed KPI strip, three-column chart row, and three-column list row in canonical order
- [ ] Customise can remove/add, drag, and resize the KPI strip as one element and every other panel; each visible row fills exactly 12 columns (including a row whose members' combined minimums exceed 12), minimum sizes hold except where a row must shrink a member below its own minimum to stay filled, no cards overlap after rapid gestures, and layout persists across reload/project switch
- [ ] A full-width card genuinely spans the container at a wide (≥1600px) viewport and reflows live when the browser window is resized, both in customise mode and in the default (non-customising) view
- [ ] The KPI strip can be dragged shorter than its old default and snaps to the same minimum height that Reset to default produces
- [ ] Save a named preset, reset, and apply it to restore the exact arrangement; a different project member sees the same preset; rename/delete work
- [ ] Hide every widget, confirm the dashboard body empties and Add widget lists all seven elements (including one KPI strip entry), then restore them one at a time without overlap
- [ ] Reset to default restores all seven elements and returns to the canonical fixed composition
- [ ] Completion donut + legend; lowest-coverage-by-folder rows when applicable
- [ ] No-result donut renders an explicit zero state; each non-zero segment is keyboard-focusable
- [ ] Results-over-time renders cumulative Passed / Failed / Blocked / Skipped lines; 7d / 30d / 90d chips switch window
- [ ] Results-by-assignee bars include Passed / Failed / Blocked / Skipped and hover breakdowns omit Not run
- [ ] Long assignee/open-run/milestone/attention panels scroll internally
- [ ] Active test runs list links through to `/testruns/tr/:runKey`; each five-status bar shows a stable hover breakdown
- [ ] Milestones card is **hidden (code retained)** — not in the fixed layout, Customise picker, or hidden-widget re-add list; older layouts that contain `'milestones'` still parse (VF-32)
- [ ] Needs attention lists unlinked failures, including a failure whose defect was linked and then unlinked (after an unlink); rows open the failed case in its run; the header link opens Test Runs
- [ ] Export button opens the export drawer; CSV downloads, PDF report opens the browser's print dialog (WI-160); both appear in Reports → Exports history
- [ ] New blank project (zero cases) shows “Add your first test cases” empty state
- [ ] Trend/delta panels show flat “as of today” / snapshot note when seed has no dated `executionLog`
- [ ] Summary loading shows skeletons; API failure labels the displayed values as a local estimate
- [ ] Customise / Export sit before the shared create controls; the right-edge icon/avatar cluster stays aligned and only the shared New test run action opens run creation
- [ ] No console errors on load

### Test cases — `/:key/testcases`

- [ ] Folder expand/collapse and folder search; collapsing a folder also collapses descendant expand state
- [ ] Editing or reordering steps keeps step comments on their steps
- [ ] Template (WI-135): Edit case on a Steps case with three steps, Template → Text asks first and shows one Steps block (`1.`–`3.`) and one Expected result block; Save shows the two blocks side by side under Steps (no step numbers, handle or Add Step). Template → Steps asks and gives one step. Cancel after a switch restores the old template with no request. Duplicate of a Text case is a Text case; Quick create makes a Steps case; History lists `template`, `steps text`, `expected result text` and Restore brings the steps back
- [ ] Step reorder in the create popup and in the case detail's Edit mode (the Steps table's # column, WI-143): drag the ⋮⋮ handle (drop before or after a row) or Alt+↑ / Alt+↓ on a focused handle; focus stays on the moved step and a live region announces the new position; no handle with one step or outside Edit mode; after Save the step IDs are unchanged and old runs keep their order. Edit case is dimmed for viewers; closing the panel with unsaved edits prompts
- [ ] Create popup: Owner shows you (a project member) and Unassigned for an admin with no project role; choosing Unassigned sticks until the popup closes; an untouched popup closes without an Unsaved changes prompt; Quick create gives the case to you. The empty-folder Create test case and Quick create buttons are dimmed and inert for viewers
- [ ] Case-list pane toolbar shows Create test run, Import, Export, Quick create, New case (not in global top bar); Import, Quick create, and New case are available to contributors+ and blocked for viewers (same disabled treatment). Those creation actions are hidden — not disabled — on the Archived and Recycle Bin views
- [ ] CSV import: drag/drop or choose a 5–10 row file; built-in header suggestions can be overridden/skipped; assigned custom fields and “Create new custom field…” appear; mapped preview appears before confirmation
- [ ] CSV import mapping: a new-field name that matches an assigned field of a different type shows the conflict on that row and blocks Next; **Create custom fields for all unmapped columns** sets every skipped column to a new Text field, still editable, and those fields still hit the type-collision and dropdown-option checks
- [ ] CSV import with a large file (hundreds of rows, several mapped custom fields): the mapped-preview and confirm tables show every mapped column (not just Title/Folder/Priority/Type) and every previewed row is reachable by pagination, without hanging the browser; the preview pane is vertically resizable
- [ ] CSV import creates each missing folder once, refreshes cases without a page reload, and reports an empty-title row without failing valid rows
- [ ] CSV import builds hidden (WI-116): while it runs, the progress says "New cases and folders appear when the import completes." and Test Cases, folder counts and the Dashboard don't move; on success every new case and folder appears at once; an import that fails for good leaves no case, folder or new custom field, shows "Import failed. Nothing was imported." with its row errors, Export errors and only Done, and Admin → Import history lists it failed with 0 created; reopening it from the bell shows the same
- [ ] CSV import is create-only: an everyday duplicate Folder + Title is a row error; Preserve test case IDs (migration) imports repeated titles, keeps source IDs unique, and blocks if any row is missing an ID; staged fields are created only on final Import; invalid Boolean/number values are row errors; Priority/Type values outside Testlane's lists pause for translate-or-custom-field; Multi-Select cells split on `;`; a missing required custom field does not fail the row, and that case still cannot be added to a run until the field is filled; needs-attention counts distinct rows; the failure list pages 100 at a time; Export errors covers every failed row up to the first 1,000 errors; above 1,000 errors the completion screen says it shows the first 1,000 and points to Admin → Import history, which downloads them all
- [ ] CSV import pauses before the session starts when a dropdown Text or Multi-Select column has values missing from that field's options, lists exactly those values, and either adds them on **Create these options and continue** or returns to mapping on **Change mapping** without creating a session
- [ ] Export the current folder or all cases as a CSV that re-imports (WI-146): **Export** ▾ beside Import (hidden in Archived and Recycle Bin) offers *Cases in current folder (N)* (a folder or No folder) and *All project cases (N)*, an item with 0 greyed; picking one downloads `<slug>-test-cases-<date>.csv` and the page stays; importing it into an empty project with Preserve test case IDs gives the same cases and keys
- [ ] CSV import (WI-146): `Description` and `Tags` columns fill the description and the `;`-separated tags (a 101-character tag is a row error naming it); a column named after a project field maps to it, one named after an org field on another project starts on Create new custom field with that field's type (for a Contributor too) and the import reuses that field; a built-in header (`Severity`) still goes to its built-in while free; in migration mode an Owner given as a member's email or exact name starts selected; `'- a` imports as `- a` and `'plain` as `'plain`; with Split on, `\[2]` imports as the text `[2]`; a Folder `Area \> One > Sub` makes Sub inside `Area > One`
- [ ] CSV import splits `" > "`-delimited folder paths into nested folders regardless of the root name (including paths whose joined length exceeds 255 characters when each segment is at most 255); Testiny's `parent_folder_name` auto-maps to Folder; the Import Master folder tree checkbox is gone
- [ ] CSV import: step-1 Next stays disabled until a valid CSV is attached; the drop zone shows the file name once parsed; the dialog opens maximized
- [ ] CSV import progress: import bar fills left-to-right with Step 1 of 2 / Step 2 of 2 labels; rollback starts full and drains; spinner stays clockwise (import) / anticlockwise (rollback)
- [ ] CSV import minimize: Background Jobs **Open import** or Import again reopens the same in-progress job; a failed import's notification and Background Jobs row offer **Open import** too (current project only), which opens its failed result screen (BUG-549), while Import starts a new one; switching projects mid-import prompts Switch anyway / Stay here; no prompt when no import is running
- [ ] Notifications panel opens under the bell fully inside the window; its list scrolls internally past ~8 items while tabs and pills stay put; notifications and read state survive a reload and match a second browser signed in as the same user
- [ ] CSV import needs-attention list fills remaining dialog space (Folders created is capped at ~140px with internal scroll; the completion step scrolls as a whole if both still overflow) and **Export errors** downloads a CSV headed `Row,Title,Folder,External ID,Message` (N-BUG-55; Testiny imports' reports too) from the completion screen and from the import's notification or Background Jobs row
- [ ] Partial CSV import offers **Finish and remove new cases and folders** / **Finish and remove new cases** / **Finish** (keep); removals are recycle-bin soft deletes; pre-existing folders survive every choice; custom fields are not removed; closing before a Finish choice prompts **Keep reviewing** / **Close anyway**; a fully successful import still closes immediately
- [ ] Testiny import (org admin, `TESTINY_ALLOWED_HOSTS` set): step 1 shows **CSV file** / **Testiny API**; a Contributor, or any user with the variable unset, sees the CSV drop zone only
- [ ] Testiny Connect shows "Connected as <email> (<organisation>)" and the projects sorted by name with case counts; a filter box above 20 projects; the list scrolls inside the dialog; **Next** stays disabled until a project is chosen; the step bar reads Connect · Choose project · Choose cases · Import
- [ ] Testiny Choose cases: **Whole project** shows the case count and imports everything; **Choose folders** lists the Testiny tree (a filter box above 50 folders), ticking a folder ticks and locks its subfolders, and the button reads **Import from <n> folders**; **Case IDs** accepts `12, TC-13` and new lines, lists `abc` in red and keeps **Import** disabled until every token is valid; **Inside a new folder…** is ticked in a project holding other cases and unticked in an empty one; **Next** goes to Fields
- [ ] Testiny Fields (WI-177): the step bar reads **Connect · Choose project · Choose cases · Fields · Import**; each Testiny field's row starts at the plan's choice; **Use existing** lists only fields that can hold the values and no other row uses; choosing **Use existing** for one field and **Skip** for another imports as chosen (the case panel shows the value in the existing field; no field is made for either); unticking **Create fields Testlane doesn't have** greys the Create rows, imports no new field, and the result lists each field left out
- [ ] Testiny Import step (WI-177): **What to bring over** shows six checkboxes, all ticked; changing any choice after Connect (cases, folders, Fields rows, the two options, these boxes) makes closing the dialog ask first (BUG-452); with Keep IDs and Create fields off and no Testiny ID field, the summary warns that Testiny IDs won't be kept; unticking all imports cases and fields only; the summary names the cases, where the folders go, the fields created, mapped and skipped, and what else is included; unticking **Keep Testiny's IDs as test case keys** gives the cases this project's next keys (TC-1, TC-2…) with the Testiny ID in **Testiny ID**
- [ ] Testiny errors stay under the form: a wrong key shows "Testiny didn't accept this API key." and clears the key; a disallowed host names the host; a project holding an import from another Testiny shows "This project holds a Testiny import from <host>. …" on Choose cases, with **Back**; a second import into the project is refused
- [ ] Testiny import runs to the result screen with phase messages, minimises to Background Jobs and reopens from **Import**; afterwards no `localStorage` or `sessionStorage` value holds the key, and DevTools Network shows it only in the Connect and Start bodies
- [ ] Testiny import with **Edit history** ticked under **What to bring over** (the default): an edited case's History tab lists one version per Testiny edit with its editor (or no name) and date, a version restores, the result screen counts **Earlier versions**; with it off, no version is written
- [ ] Testiny import with **Test plans** and **Milestones** ticked: the result screen counts **Test plans** and **Milestones** when it brought any (BUG-566); a CSV import's result screen shows neither
- [ ] Initial server sync shows a loading skeleton, never a false empty-folder state
- [ ] Dashboard / Plans / Runs / Requirements / Defects / Reports / My Work show the same `ScreenLoading` skeleton (not an empty state) while `activeProjectDataLoading` is true; a genuinely empty project still shows its empty state after sync
- [ ] Breadcrumbs: every crumb except the last is a `projectPath` link (Dashboard and project name → dashboard; module → that module); last crumb is plain text; Admin “Back to Testlane” returns to the active project, not a hardcoded DP; bare `/` and login-with-no-callbackUrl also honour the last-active project
- [ ] All test cases (WI-173) is the tree's first row (count = the project's live total, the same as Create test run's "All project cases"); it lists cases from every folder and No folder, server-paged with no `folderId` (`__all_cases__` never reaches the API), filters/search/sort/paging work across folders, Select all offers the project, Quick create lands in No folder, Create test run offers only "All project cases"; a project with no folders opens on it and deleting the open folder lands on it
- [ ] Folder hover actions rename inline, move/copy through the destination dialog, and delete a folder (subtree moves to Folder Recycle Bin after a confirmation with the server's counts from `…/recycle-preview`, WI-163: "Keep the test cases" moves every case in the subtree — archived included — to No folder; "Delete the test cases too" sends them to the case Recycle Bin with the folder, and cases with run results, which the dialog counts, move to No folder; 1,000+ runs as a job and the folder refuses changes (409) until it ends)
- [ ] Folder Recycle Bin lists one row per recycled subtree with no countdown; the row ⋯ menu restores that folder, and a controlled select-all plus Restore / Purge bulk bar covers several at once. Each row lists its subfolders, "N test cases deleted with it" and "K moved to No folder". Restore brings the folders back and, WI-163, the cases deleted with them, into their folders (archived ones to Archived; toast "Restored folder and N test cases."; 1,000+ through a `restore_folder` job); cases the delete moved to No folder stay there; a single case restored while its folder is binned comes back to No folder and stays there. Purge (Super Admin only) permanently deletes the folder and its subfolders; bulk Purge asks “Permanently delete N items? This cannot be undone.”
- [ ] Quick create and New case modal persist after refresh
- [ ] Rapid quick-create (20+ Enter presses) queues titles and creates them one at a time; a pending “Creating N…” count counts down; a failed create stops the queue, toasts once, and shows remaining titles; the app never hangs and Reload/Retry remain available
- [ ] Row ⋯ menu: duplicate, edit, delete
- [ ] Detail panel ← → navigation and URL `/tc/:caseKey`; arriving on that URL from Test Runs (list ID or execution header) opens the case, not an empty list
- [ ] Filter panel and keyword search are applied server-side with the status chips; the pager total is the matched count
- [ ] Last-result filter uses the maintained `last_result` column (latest real result across all runs; cleared results skipped)
- [ ] After a suspected drift, `pnpm db:reconcile-last-result` reports mismatches (exit non-zero) and `--repair` rewrites only those rows
- [ ] Status chips include Skipped and match the Last result condition list (Pass / Fail / Blocked / Not run / Skipped); the Status dropdown shows friendly labels, not raw `not_run` tokens
- [ ] **Missing required fields** chip lists cases that lack an assigned+enabled+active required custom field; Admin → Custom fields shows the same missing count per definition
- [ ] Edit case and the Create test case popup show every empty required custom field's label and border in red as soon as they open (WI-172), for every field type; filling it clears the red at once, spaces only count as empty, and Save still refuses with "This field is required." under the field
- [ ] Filter field list is Title, Case key, Priority, Type, Assignee, Tags, Last result plus active custom fields (one flat list)
- [ ] Per-type operators: text offers contains family; multiEnum (Tags / multi-select custom fields) offers has any / has none, never equals
- [ ] Rows are individually editable; OR of AND-groups with a visible OR joiner; deleting the last group leaves an unfiltered list
- [ ] `?filter=` URL round-trips the group set; unknown field ids drop the condition and show a notice
- [ ] Type filter is a dropdown of the distinct Type values on this project's cases (empty project: Select… only; Add stays disabled)
- [ ] Row ⋯ Copy to… / Move to… open the destination dialog; same-project changes persist; cross-project move assigns a destination ref and removes source plan/requirement links
- [ ] Move or copy dialog (SN-17): the Project picker shows in Move and Copy for rows, Select all scopes and folders, lists only projects where you can create cases (this one first) and filters as you type; another project shows the carry-over note; scopes and folders show the server count before confirming
- [ ] Copy 3 cases to another project: notice counts field values not copied and assignees cleared; the source is unchanged; Select all over 1,000 → Move → another project runs a background job and the cases leave this project
- [ ] WI-116: a Clone or Copy of more than 1,000 cases (Select all in a folder → Clone; a folder Copy to another project) runs in the background and appears when it completes: while it runs, the Background Jobs row reads "Copying test cases… They appear when the copy completes." and no copied folder or case shows in the tree, the list, the Dashboard counts or the Add Cases picker; then all of it appears at once. A copy that fails for good leaves nothing (no case, folder or attachment file) and its row says "Copy failed; nothing was copied." (Clone: "Clone failed; nothing was cloned."); a copy under 1,000 is still made at once
- [ ] Folder Copy to another project's root copies the whole subtree; a same-project folder copy is named “<name> (copy)” and copies every case even when the folder isn't fully loaded; a folder Move to another project names the archived cases that stay behind
- [ ] Rich text: edit summary/preconditions/step fields with markdown → renders formatted in read view, survives reload; WI-137: a pipe table (with and without a header row), `#` headings, a ``` code block, a nested list, `<u>underline</u>` and `**<u>combined</u>**` marks render in the case panel, Preview and the run's step cards; the Underline, Heading and Table buttons insert them
- [ ] Step editor (create modal and case detail, WI-143) is one Steps table: #, Action, Expected result, one line a cell until its text needs more; one toolbar above it acts on the last focused cell and its Preview renders every cell; Alt+Enter in a cell adds a step below with the cursor in its Action; the trash button removes a step (none with one step); five one-line steps fit in about 160 px; the case detail's read view is the same table without toolbar, handles or remove buttons
- [ ] Saved filters: save the current filter → applies after reload; rename + delete work
- [ ] Requirements tab shows a coverage badge per linked requirement
- [ ] Bulk bar: Add to run (open-run picker, including real server-persisted runs), Clone (real duplicates), Move (dialog), Assign (team picker), Archive (confirm) all work on a multi-selection
- [ ] Order toggle: Manual ⇅ (persists across reload, same browser) vs By column sort (Title/Priority/Updated header sorting — global across the filtered set, not per-page)
- [ ] Manual mode: ⋮⋮ drag handle reorders rows (insertion line); dragging rows onto a folder (or No folder, which shows while you drag even when it holds no cases) moves them (real folder PATCH, survives reload)
- [ ] Archive: row ⋯ Archive / bulk Archive hide cases; Archived pseudo-view lists them (Recycle Bin rows omitted); Unarchive restores; archived state survives reload (server `is_archived`). Does **not** enter the Recycle Bin.
- [ ] Deleted cases appear in Recycle Bin only, with no countdown (VF-18) — not in Archive. Restore is never refused for expiry. The row ⋯ menu restores that case (Purge is Super Admin only); a controlled select-all plus Restore / Purge bulk bar covers several at once With permanent delete on (`ALLOW_TRUE_PURGE`, G7), Purge confirms “Permanently delete test case” (“Delete permanently”, danger), bulk Purge “Permanently delete N items? This cannot be undone.”, and the case leaves the Recycle Bin, the Archive view and the case list at once, without a reload; a case with results, or in a Closed or Archived run, is refused with the server's message. With it off, bulk Purge confirms “End the restore offer for N items? They stay archived.” and the purged case returns to the Archive view. A case with recorded results in any run: Delete is disabled (tooltip names the run) and `DELETE /api/projects/:id/cases/:caseId` returns 409 (VF-19). Archive and Move stay available. A Cleared result still protects the case.
- [ ] Bulk Delete (picked rows, a folder with subfolders, No folder, the whole project) is one request: the confirmation shows the server's count and names cases with run results (kept); 1,000+ cases run as a job with progress; the result says how many moved and how many were kept (BUG-166)
- [ ] History tab: real edit log (who/when/what changed with old → new); versions load on demand for that case only (not on list visit); Restore reverts content fields and pushes to the server; the restore itself is recorded
- [ ] Activity tab: same log as a lighter feed + "Case created by <Name>" entry (no mock rows; WI-94): author from the case read's `createdByName` (deactivated: struck through, "(deactivated)" tooltip); absolute date (`12 Mar 2021`) when older than 30 days, else relative; "Case created" when `createdBy` is null; edit rows keep relative times
- [ ] Runs tab lists only the selected case's real executions and links to that exact case inside the selected run
- [ ] Sparkline "Go to execution" opens the clicked case, not the run's default case
- [ ] Detail Add to run is functional when an appendable run exists and absent otherwise
- [ ] Cmd+K: `TC-<n>`, `tc-<n>` and `<n>` list that case with its key (also when it isn't on the loaded page); Enter or click opens `/:project/testcases/tc/<n>` with the panel open (WI-54)
- [ ] Create test run from case-list toolbar: *Cases in current folder* and *All project cases* open the shared Create test run modal (WI-47) with the source line ("N cases from "<folder>"" / "N cases (all project cases)"), no Start empty and no plan picker; Escape, focus trap and the unsaved-changes prompt work as on Test Runs; the run opens after Create
- [ ] Add a general and a per-step comment → survive reload (in `case_comments`)
- [ ] Create + link a requirement (Requirements tab) → survives reload (in `requirements`/`case_requirements`)
- [ ] Requirements/Defects tabs: Jira key opens the ticket; hover **…** for View/Unlink; header gear toggles columns; Type is a Jira-style icon
- [ ] Project switch → cases scoped to new project
- [ ] Legacy `/cases` redirects to `/:key/testcases`
- [ ] Viewer (BUG-268): Add folder, Create test run and the top bar's New test run are dimmed and inert; no folder hover icons, drag handles, bulk-bar actions, Restore in either bin, case-panel Add to run or Restore this version; the row ⋯ menu shows Open folder only and no path opens a case in Edit mode. Run Executor and Editor keep every case and folder action but not Create test run or Add to run
- [ ] Viewer (BUG-316): case panel Attachments lists and opens files with no Add or Remove (drop uploads nothing); Defects tab has no defect picker and no Unlink in the row ⋯ menu; Requirements tab has no Link/Create Jira issue panel and no Unlink

### Test plans — `/:key/plans`

- [ ] Plan list renders; row select navigates to `/plans/tp/:planKey`
- [ ] Plan header and Test plan details "Created by" name the creator from the plan read, also when they aren't a project member; a deactivated creator is struck through with "Name (deactivated)" (WI-106)
- [ ] Plan list pages 10/25/50/100 from the server (not a client slice of a fully loaded list)
- [ ] Create plan modal — saves and selects new plan
- [ ] Edit plan modal — updates title/description
- [ ] Duplicate plan — copies with incremented key
- [ ] Archive plan (row ⋯ or More…) hides it forever in the Archived view (no countdown); Unarchive returns it as active. Archived plans cannot spawn a run. Delete plan — moves to Recycle Bin, where it can be restored (confirm copy says so); Restore (row ⋯ or bulk) returns it to whatever status it had before recycle (draft, active, or archived). Purge (row ⋯ or bulk, Super Admin only) permanently deletes the plan and spawned runs keep their results with `testPlanId` cleared. New plan is hidden while Recycle Bin is open
- [ ] Overview tab — real creator, coverage, fixed-height scrollable open-runs/history panels, canonical `RUN-<nnnn>` refs. Case count, coverage, the Test cases tab badge, and the create-run confirmation match the server-resolved list (archived cases excluded) after a condition edit, including after reload
- [ ] Test cases tab — add condition/folder/static groups; condition groups use the shared ConditionBuilder in single-group mode (no OR affordances); priority/type/assignee controls use real options; live preview updates; `query_definition` round-trips unchanged
- [ ] Query edit immediately updates `query_definition` and exact `test_plan_cases` membership
- [ ] On a 50,000-case project, Select cases and folders… finds a never-loaded case by search, Apply puts it in a Static selection; its card lists it, its pill and the preview header count it; a ticked folder locks what's inside it (N-WI-8, N-BUG-25)
- [ ] Spawn run waits for pending edits, re-resolves current cases/folders, refreshes server membership, then snapshots exactly that set
- [ ] Schedule this plan… (More… menu) creates a schedule; panel lists it with pause/edit/delete. Users without `testRuns.create` (e.g. Contributors) see neither the menu item nor pause/edit
- [ ] Due schedule fires on the server: the scheduler tick, Plans load or "Check for due runs" (line reads "Creating N runs; they appear in Test Runs shortly") → exactly one run per due time, named `<schedule> — <YYYY-MM-DD>`, with the default assignee; viewers skip the automatic on-load check (no permission-denied toast)
- [ ] Two browsers on Plans with one due schedule → one run, one `schedule.fired` audit row; a schedule that can't fire (plan deleted, creator without access) writes `schedule.fire_failed` and creates no run
- [ ] Project switch clears plan selection; URL updates correctly
- [ ] In a project over 200 cases, a plan's tab badge, Case count, "N of M test cases in this project" and the Create run dialog count the plan's whole resolved list (not the loaded page); M leaves out archived and recycled cases (BUG-117)
- [ ] Viewer (BUG-268): New plan, the panel's Edit and Create test run, the Overview's Create test run and Check for due runs are dimmed and inert; no row ⋯ button, no More…, no Restore in the Recycle Bin; every query control and Add query group is disabled. Run Executor and Editor keep every plan action, but a plan's Create test run is dimmed (it needs Create test runs and Edit test plans)
- [ ] Overview: the Summary row folds the three cards away (chevron, keyboard, `aria-expanded`); Run history moves up; the choice holds across plans, projects and reloads for that user (VF-26)
- [ ] Create report (icon between Edit and More…, WI-160) opens **Create test plan report**; disabled with "This plan has no test runs yet" when the plan has no Active or Closed run
- [ ] Filter tab: the results filter, and the plan's runs (no archived ones), all ticked, searchable; Create report is disabled with none ticked. Content tab: Test plan description on, Additional description off, then the run report's options at their defaults
- [ ] Create report with two of three runs prints the plan cover, "Test runs in this test plan (2)" (ID, Title, Result count, Results bar, Created at, Closed at), then the two runs, oldest first, each on a new page; a results filter applies inside every run
- [ ] Reports › Exports lists the plan report with Print; after a reload Re-generate rebuilds the same runs and options; a user without `reports.view` sees "You don't have permission to export reports in this project." in the dialog

### Test runs — `/:key/testruns`

- [ ] Text case in a run (WI-135): opening it shows Preconditions, then Steps with the Steps block left and the Expected result block right, no step cards; P/F/B/S, Overall Result and the inline result record one result; a Steps case beside it still shows its step cards, step results and step auto-advance
- [ ] A run's export lists the run's own steps and results, even after the case is edited
- [ ] Title arrow sits to the left of the run name and opens a ~320px dropdown from the click, not a full-page overlay; closing restores focus. Switcher group headers and per-run pills use Active / Closed / Archived (sealed displays as Closed)
- [ ] Create test run modal can start empty, pick a plan, or snapshot all project cases
- [ ] Bare route selects remembered/first run; run and case deep links resolve beyond the first page
- [ ] Shared `FreshTopbar` (project switcher, breadcrumbs, search, global actions, user menu) is present
- [ ] SUMMARY defaults expanded; coloured donut hover + `icon count name` status rows filter page 1 without mutating aggregates; 150px donut is centered on the 210px Team/Defects/Details card and shows `N of M test cases done`; Team footer shows `1 user` / `N users`
- [ ] Add cases, result tabs, compact keyword search and Filter share one row; Result/Assigned To/Priority/Type apply globally
- [ ] Add cases with some selected cases missing a required custom field (BUG-423): a yellow warning "n cases can't be added: a required field is empty. Add skips them." appears as the selection changes; Show cases lists ref, title and the empty fields (50, then "and N more"); Deselect them unticks them and Add's count stays the same; only blocked cases selected: "None of the n selected cases can be added…", Add disabled with a tooltip; on an automated run no warning and Add takes them all (BUG-483)
- [ ] Viewer (BUG-265): the result bar, step results, Result and Assigned To cells and bulk Assigned To are disabled and P/F/B/S record nothing; no Add cases, More… › Create new run…, switcher Create run or empty-state Create test run; New test run is dimmed. Run Executor and Editor execute as before but have no Add cases or create-run entry points; no Restore in the Recycle Bin (Run Executor and Editor neither)
- [ ] Close and Re-open on a slow network: the pill never flips back; result buttons enable only once Re-open has saved; a failed change rolls back with a toast (BUG-275, BUG-276)
- [ ] Nested folder/No folder rows group in Test Cases tree order (No folder first, then alphabetical by name per level) while preserving membership `position,id` inside each folder; No folder collapses like a real folder; filtered counts remain global; SQL paging is unchanged
- [ ] Membership pager offers exactly 50/100/250 and defaults to 250
- [ ] Selecting one row loads one membership detail; no other membership's steps are fetched
- [ ] Right execution panel is resizable and maximizable like Test Cases; Escape closes run browser before execution
- [ ] Comments tab Step N labels jump to that step on Details (expand + scroll)
- [ ] Comments tab shows "Result comments" (this run case's list, oldest first, author + `12 Oct 2026, 09:41`, Delete on your own or on any with `testRuns.edit`, "Add a comment on this result…") above "Test case comments" (unchanged); the badge counts both; read-only when the run isn't executable; deactivated authors struck through (WI-97)
- [ ] Case-list ID column uses the same hover card (Go to test case / Created / Last modified from the case record, not the membership timestamp); a plain click on the ID or the card's Go to test case link opens the test case, and Ctrl/Cmd-click or the context menu opens it in a new tab. The rest of the row still selects the execution. Unsaved execution changes prompt before that navigation.
- [ ] Header Recycle Bin lists recycled runs (not permanently archived ones); the row ⋯ menu restores that run (Purge is Super Admin only), and a controlled select-all plus Restore / Purge bulk bar covers several at once. Restore returns a run to Closed. With permanent delete on (G7), Purge confirms “Permanently delete test run” and the run leaves the Recycle Bin and every Test Runs list and picker at once, and the Test Cases Last result column refreshes; off, Purge ends the restore offer and leaves the run archived. Bulk purge sends at most 100 ids per request. While an Add cases job is queued or running on a run, Delete and Purge answer 409 `JOB_IN_PROGRESS` ("Cases are still being added to this run. Try again when that job finishes.", BUG-365). A run of 1,000 or more cases is purged by a background job: it leaves the bin at once, the bell shows "Purge test run" with its progress, restore and a second purge answer 409 `RUN_PURGING` while it runs, and a job that fails for good puts the run back in the bin with what is left. Create new run is hidden while Recycle Bin is open
- [ ] Header is `TC-id` (hover: Go to test case / Created / Last modified) + title on one line; copy-link is an icon
- [ ] Execution Custom Fields starts collapsed
- [ ] Step cards stay compact until clicked; collapsed row shows number, action, expected, result pill at the bottom, and comment/attachment icons; only one step is expanded at a time; Step auto-advance (default on) and Auto-pass case (default off) sit next to Case auto-advance
- [ ] Recorded step results colour the outline and step number and show glyph + status at the bottom of the step; expanded controls collapse to Clear once a result is saved
- [ ] Readable in every dark theme (WI-123): step numbers, pressed result buttons and badges use dark text on their status fill, the column tooltip inverts; in High contrast dark the open row, checked rows and pressed results show a 1 px ring. Light looks exactly as before
- [ ] Overall result, step result, table result and donut list share the same status marks; Skipped is a compact arrow-and-bar sized with ✓ ✗ ⊘ ○
- [ ] Run Panel footer label reads Overall Result (SN-03); its button group's accessible name is Overall Result
- [ ] A link to a run case (Dashboard, pasted URL) that this tab's stored filters hide clears them and opens the case; a case inside them keeps them (BUG-277)
- [ ] Leaving a case with unsaved result notes uses the shared Unsaved changes prompt; a note typed before setting a result (buttons, Clear, P/F/B/S/0, the table, Auto-pass) goes in the same write, so auto-advance doesn't prompt (BUG-350)
- [ ] An unsent step comment survives its popover closing (dot on the comment icon) and leaving the case asks first; Cancel in the popover discards it (WI-70)
- [ ] Execution History tab names each actor with the inactive style for a deactivated user (WI-107); active actors look as before
- [ ] Run policies (WI-134): under Never (or Admins only below Project Administrator) Re-open test run and its More… entry are disabled with the policy's reason, and a recorded result's table select, panel buttons, Clear, notes and step buttons are disabled with the reason; a Not run case keeps its controls; a Super Admin keeps everything; with Unlimited nothing changes; P/F/B/S/0 and Auto-pass skip a locked result (no request, no rollback toast), and a typed note that can no longer be saved stops counting as unsaved (BUG-350)
- [ ] Add Result Information has an Attachments row between Save notes and Linked defects (WI-96): paperclip, paste and drag-and-drop add files owned by the run case (`test_run_case`), 28 px thumbnails open the preview, the paperclip carries the count; read-only (no paperclip, no remove badges) when the run isn't executable; the next case never shows the previous case's files
- [ ] Inline Assigned To / Result are unboxed native selects; table search sits next to Filter; the header gear toggles project custom-field columns
- [ ] Execution Defects/Requirements reuse `LinkedJiraIssuesTable` (defects writable, requirements read-only); Jira keys not DEF-n; Summary Defects adds Linked to
- [ ] Inline/panel result and assignment controls use existing writes; closed, viewer and recycled runs are read-only
- [ ] More… Archive is enabled only on closed (not archived) runs — it hides the run forever under Archived with no countdown; Delete moves any run to Recycle Bin, where it can be restored. On an archived run More… reads **Unarchive test run** and restores the run to Closed without a page reload. The server refuses archive of an open run with `RUN_NOT_CLOSED` 409
- [ ] Assignment options are real project members and submit user IDs; bulk assignment is page-bounded
- [ ] More… Create report (and the report icon) opens **Create test run report** (WI-160): Filter (All / Filter test results), Content, Shown tables, Options and Scope, every tick at Testiny's default; Export test run as CSV opens the export drawer on CSV and Raw results (CSV)
- [ ] A filter row without a value disables Create report with "Valid input is required"; + adds rows up to 10, the bin removes one; the field list has the project's single-value custom fields, no Multi-Select
- [ ] Unticking Test case details greys its options; Create report opens the browser's print dialog on the report (cover first) and Save as PDF writes the file; the toast offers Print again and Open exports
- [ ] A report over 5,000 case details shows the server's message in the dialog, which stays open; nothing is recorded
- [ ] Reports › Exports lists it as "PDF report (print to save as PDF)" with Print; after a reload, Re-generate rebuilds it with the same options and prints
- [ ] Milestone report (PRJA-4345, API): `POST /api/projects/:id/milestone-reports/preview` for a milestone's runs returns its summary with completion rate, the runs with counts, totals, sections and 10 sample results; a filter changes the totals; Editors get 403
- [ ] Milestone report: `POST …/milestone-reports` with format CSV answers 202; `GET …/:reportId` shows `processed` rising to `total`, then `succeeded`; the bell shows "Milestone report ready"; `GET …/download` is a 302 and the CSV opens in Excel with accents intact, one row per result
- [ ] Milestone report: Stop (`POST …/cancel`) ends a running report `cancelled` within seconds with no file left; a 4th report while 3 generate is 409
- [ ] Milestone report: PDF, DOCX, XLSX and HTML generate and open in Preview, Word or Pages, Excel or Numbers, and a browser; `Café ✓` prints in the PDF; without test case details each format is a summary
- [ ] Milestone report: after 7 days (or the cleanup run by hand with `expires_at` in the past) the report reads expired and its download is 410; the Audit Trail shows started, succeeded, downloaded and cancelled
- [ ] Previous/next and shortcuts (Arrow Up/Down, not J/K) cross page edges under identical filters and expand target ancestors
- [ ] No V2 run-level assignment or Reset all; `run_assignees` remains retained but unreferenced
- [ ] `projectMismatch` and request generations prevent old-project reads/writes from taking effect
- [ ] Rollback: restore `RunsScreen` + `prototype-runs.css` imports in the three Test Runs route files
- [ ] Runtime Test Runs and core-route checks were not run on this branch — explicitly waived by Riley on 2026-09-18
- [ ] Legacy `/runs` redirects
- [ ] An automated run (posted to `POST /api/projects/{projectId}/automation/results`, VF-40) shows the **Automated** pill in the run browser (with its source after the case count) and the header, and Source plus one row per field after Environment on its Details tab; a manual run shows none of it
- [ ] A run an `automation_ingest` job is still filling shows the notice at the top of its Summary and a **Receiving results** pill (row and header), which go when the job ends; a failed job's run shows the failure notice and **Results incomplete**

### Defects — `/:key/defects`

- [ ] + New defect sits before the shared create controls; the global icon/avatar cluster remains at the right edge
- [ ] Viewer (BUG-316): + New defect is dimmed, inert and says "Your role can't create defects." on hover; the detail has no Link execution row, no Unlink, no test-case picker and no attachment Add or Remove; linked executions, cases and files still show. The Reports drill-down's Link defect is disabled with "Your role can't create or link defects."
- [ ] Toolbar: All defects, shown count, search, Jira priority filter, Jira status chips (no Details button: BUG-236)
- [ ] Defect list pages 10/25/50/100 from the server (not a client slice of a fully loaded list)
- [ ] Status chips are keyboard-focusable buttons
- [ ] Opens on the list alone; the detail panel opens on row click or `?id=`, and closing it clears the selection and `?id=` (BUG-236)
- [ ] Create via + New defect opens a centred Jira Link/Create modal (no local title/severity form); search can multi-select; list IDs are Jira keys; type/status/priority come from Jira and are not editable; reload shows the same Jira values
- [ ] With Jira Defects disabled: + New defect shows blocked state (Admin → Integrations), Create/Link disabled, no local defect created
- [ ] Detail panel shows existing external key/URL; no Create Jira ticket button
- [ ] Standalone defect detail can link a Failed/Blocked execution in a run that isn't closed and deep-link back to that exact run-case
- [ ] BUG-302: after a reload, without opening any run, Link execution lists the Failed/Blocked executions of every Active run (newest 50, a hint and a search for the rest); linking one shows under Linked executions at once and drops it from the list
- [ ] Defect detail **Linked test cases** can search and link a case beyond the loaded page; Unlink removes the `case_defects` row from both sides
- [ ] Case Defects tab merges design-time (**Linked**) and execution (**From RUN-…**) rows; Unlink only on design-time links
- [ ] BUG-370: on a project with more than 200 requirements and 80 defects, a case linked past the 200th key lists every linked requirement and defect by key (a key-less one by `REQ-<n>`), loaded in one `?ids=` request per 100; Link defects finds a defect past the 80th by key; with the `?ids=` request blocked the tab says "Couldn't load N linked requirements." and Retry loads them; BUG-376: a case whose every linked requirement is absent (none comes back) shows "No requirements linked yet. Link or create one from Jira."; BUG-377: Link defects drops "Couldn't search defects." once a later search answers (a "Failed to link: …" stays); BUG-383: a lookup whose answer arrives after a project switch is asked for again on the way back, so the case lists those rows when reopened in its project (no "Couldn't load" line)
- [ ] A defect created from a Failed/Blocked run-case execution appears here and survives reload (in `defects` + `run_defect_links.defect_id`)
- [ ] External free-text (Jira-style) ref linking still works without creating an internal defect
- [ ] Jira link/create on the Defects tab of a run that isn't closed when Admin scope enables Defects (`TESTLANE_JIRA_USE_MOCK=1` for local smoke)
- [ ] Jira-linked defect shows cached key/summary/status chip with Refresh; list ID and chip open the Jira browse URL
- [ ] Link/Create card: JiraCloud badge, Select fields (labels + due date), Browse in Jira, Cancel

### Settings — `/:key/settings`

- [ ] As a Project Administrator: project menu → Project settings opens `/:key/settings` with Details, Settings, Custom fields and Members (no Users, no Integrations); each tab saves and survives a reload; the defect intake email loads
- [ ] Members (WI-126): Add member finds an org user by part of their email (never an Administrator or another org's user), adds them as Viewer; the role drop-down changes them to Editor at once ("Saved", survives a reload); Remove asks first; the project's audit log shows the three rows with you as the actor
- [ ] Members: an Administrator member's role shows as text with no Remove; Administrator and Super Admin are in no drop-down; as the only non-admin manager your own Remove is disabled with its reason
- [ ] As an Administrator: `/:key/settings` shows Members (with the User Management line) and Integrations; Admin › Projects › Users still links to User Management
- [ ] Changing the key lands on `/<new key>/settings` with no "wasn't found" notice
- [ ] Editor or Viewer (or a Project Administrator on another project): the menu item is disabled with its title; `/:key/settings` shows the no-access line and a Dashboard link
- [ ] Administrator: all five tabs; Admin → Projects → select project still opens the side panel (maximize, close, all tabs)
- [ ] Unsaved edits on the page ask before leaving (sidebar link, project switch)
- [ ] Report logo inherit/override still available on the Settings tab

### Reports / Integrations — `/:key/reports`, `/:key/integrations`

- [ ] Reports screen actions sit before the shared create controls; the global icon/avatar cluster remains at the right edge
- [ ] Reports: run-summaries Status column (and CSV Status) reads Active / Closed / Archived — not Open/Sealed
- [ ] Reports on a project with more than 25 runs and runs over 5,000 cases (WI-133): All runs lists every run with its real counts; Run Coverage reads "N of M cases" with M the project's live cases; the drill-down's count is the server's total and Load more adds 200 at a time; with the summary request blocked, "Couldn't load this report from the server." and Retry, no numbers
- [ ] Reports: a saved report whose run was purged says "This report's run no longer exists." with Open the overview
- [ ] Reports: save a named view → persists across reload and in another browser; Export opens the drawer and produces a CSV / print-HTML artifact
- [ ] Reports (WI-212): Save as report with a description → the open report shows its name and description above the controls; **Edit report** (creator, or Project Administrator and above; hidden for others and for a Viewer) changes name, description, scope, range, Compare and sharing in one dialog, and the open report shows the new configuration at once; an admin who unticks Share with project on someone else's report loses it from the rail at once; a report whose run was archived shows "(no longer available)" in the dialog and keeps that scope when only the name changes
- [ ] Reports (WI-213): **Create similar** on an open saved report (own or shared) opens the dialog prefilled with "<name> (copy)", the description, scope, range and Compare, Share with project unticked; Save as new report creates a private report of the user's and opens it; the original is unchanged; Cancel creates nothing; a Viewer sees Create similar and Save as report dimmed with "Your role can't save reports."; a deleted source run shows the server's error in the dialog
- [ ] Reports: a saved view is private until **Share with project**; a teammate then sees it ("by <name>", Shared marker) and can open it but has no rename, share or delete; a Project Administrator or Administrator can rename, unshare and delete it; a Viewer's Save shows the server's 403
- [ ] Reports: Exports rail (`?view=exports`) lists history; regenerate works; expired artifacts labelled
- [ ] Reports: **Milestone report…** (PRJA-4345) shows for an Administrator or Project Administrator on a real project, never for an Editor or on the Demo Project; the dialog lists the project's milestones (open first, no-run ones disabled), the chosen milestone's runs all ticked, Include All results / Only results matching a filter, WI-160's content options and PDF | DOCX | XLSX | CSV | HTML; the preview shows the header, completion rate, runs before and after the filter, totals, sections with columns and 10 sample rows in a sandboxed frame; a filter such as Result is not Passed updates it within about a second; over a format's cap the warning shows and Generate is off; `/<KEY>/reports?milestoneReport=<id>` opens it on that milestone and closing removes the parameter
- [ ] Reports: Milestone report Generate switches the dialog to progress (N of M results, status, elapsed); Stop asks once and ends as Stopped; Close keeps it running; Ready offers Download (a navigation to Testlane's download route); the bell shows "Milestone report ready: …" with Download; Reports › Generated lists every report with progress, Stop and Download, Expired after 7 days with no Download; an Editor sees neither the button nor Generated; a WI-160 export notification still downloads as before
- [ ] Reports: Share creates a link; the panel lists active links with Copy/Revoke; opening `/share/reports/[token]` (incognito / logged-out) shows the frozen snapshot without the app shell
- [ ] Reports: Email share link queues mail (Mailpit) whose link opens the same public share page
- [ ] Reports drill-down Link defect opens Jira Link/Create (same panel as run Defects tab); closed runs stay disabled; no Jira Defects scope shows the blocked Admin → Integrations state; no local-only defect is created
- [ ] Cases: Attachments tab upload → reload persists; a file over the shown limit (100 MB by default) shows a clear error; image preview works; a PDF downloads with its name
- [ ] Defects: detail Attachments section upload/list/remove works
- [ ] Integrations: placeholder banner and message (`/:key/integrations`)
- [ ] Admin → Integrations: Jira connection form, test connection, project scope grid; no API token in GET responses
- [ ] Cases Requirements tab: Link/Create Jira issue when Requirements scope enabled; Create offers **Add test steps to description** (unticked) when the case has steps
- [ ] Runs Failed/Blocked Defects tab: Link/Create Jira issue when Defects scope enabled; Create offers **Add test steps to description** (unticked, the run's copy of the steps) when the run case has steps

### My Work — `/:key/mywork`

- [ ] Queue lists the session user's assigned run-case executions, grouped by run, with per-run server counts (bar in Table, donut in Card)
- [ ] Direct navigation renders the complete `.mw-*` layout without visiting Reports first
- [ ] Table is the default view (runs expanded, collapsible); Card is a 2-column collapsed grid with expand-in-place rows; switcher choice persists
- [ ] My assignments is run-level open work; Completed is only runs where every assigned case is pass/skip
- [ ] Each expanded run pages its cases (10/25/50/100) from `GET …/my-work/runs/:runId/cases`; Case/Title/Status headers sort that page server-side
- [ ] Person picker appears only with `myWork.viewOthers`; without it the queue is the caller's only
- [ ] Case key deep-links into RunsScreenV2 at that run+case

### Milestones — `/:key/milestones` — **hidden (code retained)** (VF-32 / SN-20)

- [ ] No Milestones item under Testing in the sidebar
- [ ] `/DP/milestones` redirects to `/DP/dashboard` with no loading-skeleton flash
- [ ] Dashboard has no Milestones card in the fixed layout, Customise picker, or hidden-widget re-add list
- [ ] A saved layout that still contains `'milestones'` renders without error, minus that card
- [ ] Screen file `MilestonesScreen.tsx` is retained for later restore

### Requirements (list view) — `/:key/requirements`

- [ ] + New requirement opens a centred Jira Link/Create modal (no local title form); disabled for viewers like Test Cases Import; search can multi-select; list IDs are clickable Jira keys; Type uses a Jira-style icon; detail panel matches Defects; Refresh; blocked state when Requirements integration is off
- [ ] Requirements Link/Create card matches Defects: JiraCloud badge, Select fields, Browse in Jira
- [ ] Table lists live requirements and uses the same run-aware coverage as case detail/Reports
- [ ] Requirement list pages 10/25/50/100 from the server (not a client slice of a fully loaded list)
- [ ] Description is read-only Jira text; Link test cases multi-select adds idempotent case links; Unlink removes them; on a real project its search finds any case in the project (not only loaded ones), leaves out linked ones, and the card's buttons are in view when it opens (N-BUG-18)
- [ ] Traceability lists linked cases (from the server on a real project, 50 per page, `Showing N of M` and Show more) and every loaded containing run with exact-case deep links/status; the panel's coverage counts every linked case and updates after Link or Unlink without a reload (N-BUG-18)
- [ ] Opens on the list alone; the detail panel opens on row click or `?id=`, and closing it clears the selection and `?id=` (BUG-236)
- [ ] Viewer (BUG-316): the detail's Traceability has no test-case picker and no Unlink; the coverage list and its run links still show

### Help — `/:key/help` (N-WI-12)

- [ ] Sidebar shows **Help** (question-mark icon) where AI Studio was; the top bar has no sparkles link; `/DP/aistudio` redirects to `/DP/help`
- [ ] `?` on Test Runs opens the page tagged `testlane-screen: testruns`, on Test Cases the one tagged `cases`; with no tagged page, Help home; typing `?` in a field does nothing
- [ ] Guide, Step-by-step, Videos and Shortcuts tabs; pages grouped by chapter; search shows title and snippet
- [ ] Images load through `/api/help/assets/…` (302 to S3); a video plays with captions; no request goes to the BookStack host
- [ ] With nothing synced: "Help is being written" and a working Shortcuts tab
- [ ] Super Admin sees "Last synced … · Sync now" and it works; an org Administrator doesn't see it

### Support desk — `/support` (N-WI-22)

- [ ] The project sidebar shows **Tickets** (lifebuoy icon) above Admin, with the New queue's count, to support-flag users and Super Admins; anyone else opening `/support` lands on `/admin-forbidden`
- [ ] `/support` opens the New queue; each of the six queues lists its tickets and its count matches the left-hand list; `?queue=` survives a reload
- [ ] Search by summary text or a ref (`SUP-3`) filters the queue
- [ ] The SLA chip shows the first-response clock until it is met, then resolution: "P2 · due in 3d 4h", "P2 · 2h overdue", "P3 · paused", "P1 · met", "P5 · no target"; neutral below 75%, amber at 75% or more, red when breached, readable in light and dark
- [ ] A ticket page shows notes (yellow, lock, "Internal note · only support sees this") apart from replies ("Reply to reporter"); the composer is Internal note on opening and after each send
- [ ] Pick up assigns it to you (New → Open); Impact "The whole org" on a "Blocks my work" ticket gives P1; choosing a priority shows "overridden"; From urgency × impact clears it
- [ ] Wait… asks for a reason with "SLA paused" or "SLA keeps running"; Resolve, Open, Reopen and Cancel follow the state; a closed or cancelled ticket has no actions or composer
- [ ] An RCA draft shows Approve and send to a lead only; approving adds the RCA as a reply
- [ ] The context shows as plain text (no links, no HTML)
- [ ] Admin › Users as a Super Admin: Support (Tier, Support lead) under Role; lead disabled with Tier None; flagged users show an SDA/SE badge; an Administrator sees no Support field

### Report an issue and Help › My tickets (N-WI-22, reporter side)

Journey: the user hits a problem → **Report an issue** (Help's header, the profile menu, or **Report this** on an error toast, on project pages, /admin, /account and /support alike (N-BUG-76); the root error page links to `/help?tab=tickets&report=1`) → fills Summary, What happened, Kind and How bad, removes any context line they don't want sent → **Send** → "Sent as SUP-<n>" with a link to `/:key/help?tab=tickets&ticket=SUP-<n>` (no link when the user has no project) → follows replies in **My tickets** → **Confirm** or **Reopen** once support resolves it.

Routes: `/:key/help?tab=tickets` (My tickets), `&ticket=SUP-<n>` (that ticket open), `&report=1` (opens the form, then drops the parameter); `/help?…` lands on `/:key/help?…` with the query kept (the ticket emails' links).

- [ ] The form opens from Help's header, the profile menu and an error toast's **Report this** (prefilled with the toast's message); Send is disabled until Summary, What happened and How bad are filled
- [ ] Opened on a page whose address has `?token=…`, the Page line has no query; a failed call's line has no query either
- [ ] Removing a line leaves it out of what is sent
- [ ] My tickets: Open / Resolved / All; "Waiting on you"; resolved shows Confirm and Reopen; closed shows Report a follow-up and no reply box; Withdraw asks first
- [ ] An Administrator sees the My tickets / My organisation's tickets switch; an Editor doesn't
- [ ] `/help?tab=tickets&ticket=SUP-1` opens `/<key>/help?tab=tickets&ticket=SUP-1` with the ticket open
- [ ] Guide, Step-by-step, Videos and Shortcuts are unchanged

### Login — `/login`

- [ ] Full-bleed login layout renders
- [ ] Logged out: visiting any app route redirects to `/login?callbackUrl=...`
- [ ] Sign In with a seed user + that account's own local-only password (see internal notes (not published)) redirects to the callback URL (or dashboard)
- [ ] Wrong password shows an inline error, does not redirect
- [ ] Forgot password → email (Mailpit) → reset → sign in with the new password
- [ ] `/forgot-password` and `/reset-password` use the sign-in screen's frame (brand panel left, form right)
- [ ] Invite link from Mailpit (`/reset-password?…&purpose=invite`): the card shows organisation, email, role, project access, inviter and expiry; first and last name prefilled and editable; Accept and sign in lands inside Testlane, and a changed name shows in Admin › Users with a Last login (N-WI-3)
- [ ] An expired link (or the old link after Resend invite), a used link, a broken token, a deactivated organisation and a sixth reload within 15 minutes each show their fixed message and no form; never a server message
- [ ] A reset link shows the reset version (no card, no name fields) and still works
- [ ] Expired password shows a distinct expiry error and links to reset; Testlane Admin is exempt
- [ ] My Account › Security: a single-sign-on user (no Testlane password, or an SSO session) sees the SSO note, not Change password; `POST /api/users/me/password` for them is 409 `NO_TESTLANE_PASSWORD`
- [ ] My Account › Account data › Change email address (WI-139): a wrong password shows in the dialog; the right one and a new address close it and the row says "We sent a link to …"; Mailpit has the link at the new address and a notice at the old one; the link opened signed out shows one **Confirm new email** button and changes nothing until it's pressed; then "Your sign-in email is now …" and **Sign in**; the new address signs in, the old doesn't, and a tab signed in before gets "Your session has expired"; the same link again: "This link has expired or was already used…"; an SSO-only user sees the SSO note and no button; × with text typed asks to discard
- [ ] My Account › Recent sign-ins: your last 10 sign-ins (when, method, browser and system, IP address; "Not recorded" and "Unknown browser" for older rows); "No sign-ins recorded yet." when there are none; a user with no project sees theirs
- [ ] Changing password on My Account invalidates a second browser session within ~5s
- [ ] With `CAS_ENABLED` unset: SSO button stays disabled placeholder; password login unchanged
- [ ] With `CAS_ENABLED=true`: SSO button navigates to CAS; `?bypass=1` shows break-glass badge; `SSO_ENFORCED` probe message when ordinary accounts try password
- [ ] `/auth/cas/callback` reachable logged out; failed exchange → `/login?sso_error=1`
- [ ] `/:key/login` redirects to `/login`
- [ ] Top-bar user menu shows name/email/role; Sign Out returns to `/login` (CAS sessions also hit CAS SLO when enabled)

### Product walkthrough — `/demo` (public / unauthenticated, NEW-18)

- [ ] Logged out: `/demo` → 200, no redirect to `/login`; fixed navy page (no theme toggle); video top edge above the fold at 1280×720
- [ ] `GET /demo/testlane-walkthrough-v1.mp4` with `Range: bytes=0-1` → 206, `Content-Type: video/mp4`, `Content-Range` present
- [ ] Poster `.jpg` → 200; captions `.vtt` → 200 with `text/vtt` (or equivalent)
- [ ] Middleware regression: `/DP/dashboard`, `/admin`, `/DP/testcases` still 307 → `/login` when logged out; `/demo-anything` is **not** exempted
- [ ] Logged in: `/demo` still renders; visiting `/DP/dashboard` afterwards shows the normal app shell
- [ ] Player: poster overlay → play; overlay before `loadedmetadata`; `#t=90` seeks without autoplay; source error fallback
- [ ] Chapters: 3-column grid, full summaries (no clamp); click seeks+plays; active card follows playback; copy-link works
- [ ] Login left panel: **Watch the product walkthrough** → `/demo`; client nav from `/login` shows no white/navy band
- [ ] CTA **Return to Testlane** → `/` (logged out → `/login`; signed in → app landing)
- [ ] `#t=135` + play starts at ~2:15; WebKit/background-tab play button visible before interaction

### Audit — `/:key/audit`

- [ ] The table renders five columns (When (UTC), Actor, Action, Entity type, Entity) as plain text; deactivated actors struck through
- [ ] Area chips, the Actor picker and the Date range (presets and Custom, UTC days) each change the request (`area=`, `actorId=`, `from=` / `to=`)
- [ ] The URL (`?scope=`, `area=`, `actor=`, `range=` or `from=`/`to=`, `entity=`) restores the filter on reload; a project switch resets it
- [ ] Rows per page (10/25/50/100, default 25), "1–25 of N" ("of 10,000+" past 10,000), previous and next (WI-115); a page replaces the rows; a filter or scope change goes back to page 1; the filter bar's count reads the total
- [ ] Clicking a row opens the trail panel with that event highlighted; maximize, restore, close and Escape work; `?entity=` opens it directly
- [ ] An edit shows Field / Old / New with changed fields first; an older row shows the new value with the "Older entry" hint
- [ ] Export CSV downloads every event matching the filter (server-side, capped at 10,000 rows); Re-generate in Reports → Exports shows the Audit Trail message
- [ ] The Export button opens the drawer with CSV and PDF (WI-219); the Scope line says "the export stops at 10,000" for CSV and "the PDF holds up to <n> rows (your organisation's PDF limit)" for PDF; PDF opens the print dialog on A4 landscape: the project name, "Audit Trail", the filter line as the screen shows it, the generated line and the columns When (UTC), Actor, Action, Entity type, Entity (My history adds Project); no old or new values; past the organisation's PDF export row limit it holds the newest rows with the narrow-the-filter note; the entry appears in Reports › Exports and Print there works

### Admin org Audit Trail — `/admin/audit-trail` (WI-26, WI-35)

- [ ] Six columns (Project before Entity), rows from several projects and organisation events; the header stays in view while the table scrolls
- [ ] Organisation chip, Project picker (`projectId=`), Actor picker and Date range each change the request; the URL (`area`, `project`, `actor`, `range` or `from`/`to`, `entity`) restores them
- [ ] A project row opens its project trail; an organisation row (a user's role change) opens that user's full trail, newest first
- [ ] Export CSV downloads `audit-trail-org-<date>.csv` matching the filter; the toast says when it was capped
- [ ] Export PDF (WI-219) shows Preparing…, then the print dialog: the organisation's name (and the Project filter's key), the filter line, the Project column; a Project Administrator gets 403 from the PDF route; a Super Admin working in another organisation gets that organisation's rows and name
- [ ] Sign-ins are hidden until the Sign-ins chip is on (`signins=1`), in the table, the counts and the export
- [ ] `/admin/audit-log` answers 307 to `/admin/audit-trail` and keeps the query string

### Admin — `/admin/custom-fields`, `/admin/projects`, `/admin/users`, `/admin/roles`

- [ ] Edit admin profile display name → sidebar navigation prompts; Save clears guard
- [ ] Custom fields Projects tab: search, scroll, search-scoped bulk select, round-trip save
- [ ] Custom fields dialog: Create custom field and Edit custom field open in the newer popup frame (header, hints, footer); every setting saves as before
- [ ] Custom fields list: search by name; Required on all projects and Required on some projects filters; New projects filter; the N of M line
- [ ] Custom fields as an Administrator without Manage custom fields for all projects: Add automatically is greyed out with its reason; Required is greyed out while the field is on all projects; Required on every active project ticked by hand (an archived one left out) is refused on save; Test Cases › Import (CSV) of a new required field into the organisation's only active project fails that field's rows with the field-named message, and the other rows import; a Super Admin can tick both
- [ ] Roles: a Super Admin turns Manage custom fields for all projects on for the Administrator role; an Administrator then can tick both custom field settings; the switch is locked on custom roles
- [ ] Assign a field to selected projects; only assigned fields appear in each project's activation panel
- [ ] Activate a required field; case detail blocks empty save and clears the error after a value is entered
- [ ] Admin → Projects → Details: project key is editable; rename persists to DB slug and redirects to the new key URL
- [ ] Rename to an existing key shows inline DUPLICATE_SLUG; create project with a freed old key succeeds
- [ ] Create project rejects `_` in the key at typing time (letters/numbers/hyphens only)
- [ ] Create project, from Admin › Projects or the switcher, goes straight on with no browser Leave site prompt (BUG-326)
- [ ] Archive a project from its row ⋯ menu (Administrator or Super Admin): it leaves the list and the switcher, a deep link to it shows "wasn't found", every API route on it is 403 for every role; the Archived view lists it with when and by whom; Restore brings it back with the same cases, runs and plans (WI-102)
- [ ] Archive is refused while a bulk job is queued or running on the project, including a copy or move into it (BUG-306); Editors and Project Administrators see no row menu; an API token gets 403 `SESSION_REQUIRED`
- [ ] Delete (WI-102): with `ALLOW_PROJECT_DELETE` unset no Delete item for anyone; set, only a holder of Delete projects (Super Admin and Administrator by default, WI-140) sees Delete, only in the Archived view; Delete project stays disabled until the key is typed (any case); a refusal (a running job on the project) shows in the dialog, which stays open
- [ ] Delete: after confirming, the row leaves Archived, an Administrator in another browser no longer sees the project in the switcher, Admin › Projects or a deep link, the bell shows the job's progress and then "Project <name> deleted"; afterwards the key can be used for a new project
- [ ] Owner is mandatory with no Unassigned option; old empty local cases display a migrated owner
- [ ] User row ⋯ kebab opens Edit/Password/Disable/Remove menu; break-glass and final-admin guards preserved
- [ ] Status and role filters compose with search; Export CSV matches filtered set across all pages
- [ ] Users exports (WI-219): the CSV's first three bytes are EF BB BF and an accented name opens correctly in Excel or Numbers; Export is one menu (Export CSV, Export PDF) and the filters stay on the toolbar's row at 1440 px; Export PDF shows Preparing…, then the print dialog: A4 landscape, the org name, "Users", the filter line (Status, Role, Search), the six columns and the same rows as the CSV; past the PDF export row limit the first rows and the note; `POST /api/admin/users/print` refuses a Project Administrator (403), a token (403 `SESSION_REQUIRED`), a row of five cells (400) and a body over 4 MB (413)
- [ ] Invite from CSV (WI-111): Download template gives five columns; a file with good and bad rows previews each row's status with the server's reason and "N rows ready · M with problems"; Download problems holds exactly the problem rows with an `error` column; nothing is created before Invite
- [ ] Invite from CSV: 60 ready rows go as one validate call, then commits of 25, 25 and 10 with "Inviting 25 of 60…"; the list shows the new users with their roles and project keys; a failed chunk marks the rest "Not sent" and Download failed rows re-uploads as ready
- [ ] Invite from CSV refuses a 501-row file and a file without an `email` column before sending anything; × and the backdrop don't close it while inviting; a Project Administrator or Editor never reaches it (Admin access required)
- [ ] Invite from CSV with Silent invite: rows read "Created, password in the download", no invite email, Download results has a filled `temporary password` column and no password is on screen
- [ ] Invite from CSV with Silent invite: Done asks first while the passwords haven't been downloaded (Keep open keeps the results; after Download results, Done closes at once)
- [ ] A row click opens the user panel on the right (the row highlighted, `?user=<id>` in the address, reload reopens it); the same row, × or Escape closes it, another row switches; with unsaved edits each of those, a sidebar link and a reload ask first; Save and Discard changes are disabled until something changed; a Super Admin's panel is read-only for an Administrator; Invite user is still a popup
- [ ] Changing an Editor's email in the panel survives a reload (lowercased, audited), signs the Editor out and queues an `auth.email_changed` notice to the old address; an email someone else has, in this organisation or another, shows "This email can't be used. It may already belong to a Testlane account." in the panel (BUG-279), and so does an invite to it; a never-signed-in user's change shows the Resend invite note and sends no notice; an Administrator sees a peer Administrator's Email greyed out ("Only a Super Admin can change an administrator's email.") and the PATCH returns 403 `ROLE_ABOVE_ACTOR` (BUG-270)
- [ ] Project access column and CSV show each user's real project keys (All projects for Administrator and above, None for none); Edit with only a name or role change leaves `project_roles` untouched; ticking one project adds one membership, unticking removes one (BUG-202)
- [ ] `/admin/users?role=Editor` opens with the Role filter on Editor and `?q=<email>` with the search filled; changing either filter updates the address
- [ ] `/admin/integrations`: Jira Add/Edit works; non-Jira integrations still disabled (coming soon)
- [ ] Profile menu → My Profile and My Account open `/account/profile` and `/account/settings` for every role; the main sidebar's Admin link shows only for Administrators and Super Admins; `/admin/profile` and `/admin/account` land on the account pages
- [ ] `/account/profile` Profile photo (WI-119), any role: Upload photo crops to a square preview, Save shows it at once on the profile menu button and card, Replace and Remove (asks first) work; a PDF or an image over 10 MB is refused in the page; a picked, unsaved photo asks before leaving; with attachment storage off the buttons are disabled with a note; the photo shows in Admin › Users and a project's Members tab for colleagues in the same org, initials for anyone without one
- [ ] `/account/profile`: display name editable by any role (Save, "Saved", profile menu updates without signing in again, Audit Trail "Changed display name from … to …")
- [ ] `/account/profile` Theme gallery (WI-123), every role: five themes (Light, Dimmed, Dark, True black, High contrast dark), live preview on hover and focus, Follow my computer with a preferred dark theme; a choice applies at once and after reload with no light flash; a new browser with no cookie opens Light
- [ ] Profile menu **Dark mode** switch (N-WI-6), every role: off in Light with "Using Light"; flipping goes to the user's dark theme at once and back to their light one (Dimmed stays Dimmed), the card stays open, Space flips it, Escape closes the card; with Follow my computer on it turns Follow off; **More themes** opens My Profile, whose gallery follows without a reload; hidden when `THEME_SWITCHING_ENABLED` is false
- [ ] `/admin/organization` and project Settings → Override: report logo Upload disabled
- [ ] `/admin/organization` as an Administrator: Settings has no section badge; Allow re-opening test runs and Allow editing test results (Unlimited, Never, Admins only) save on change with "Saved", hold after a reload, and are audited "Settings updated"; a refused save puts the old value back with a message; Allow re-opening milestones and Report logo are greyed with a Coming soon badge each (WI-134)
- [ ] `/admin/organization` PDF export row limit (WI-219): a Super Admin sees 2,000 by default with a number input; Save stays disabled for an unchanged value, 50, 20,000 or 2.5; 3,000 saves with "Saved", holds after a reload and is audited "Settings updated"; an Administrator sees "3,000 Set by a Super Admin" with no input, and the PATCH answers 403 (`SESSION_REQUIRED` with an API token)
- [ ] `/admin/organization` as an Administrator: the real name, slug and created date; rename saves and shows in the top bar; no Organisations table. As a Super Admin: the Organisations table; create (seven built-in roles), rename, deactivate (its users signed out) and reactivate; their home org can't be deactivated
- [ ] Super Admin: the org pill, profile menu Organisation row and Admin top bar switch org; after the switch `testlane-demo-v2` holds no project of the old org and no `testlane.runFilters:` entry is left; project addresses carry `?org=`; another org's link asks first (Switch lands on the link in that org; Stay and Escape keep the org, never open the same key there, and say "Stayed in …"); `?org=nope` toasts and stays. Administrator and Editor: no pill or Organisation row, addresses unchanged
- [ ] Invite as a Super Admin into another org: only Administrator, no project access; the new Admin signs in to an empty org and is pointed to Admin › Projects
- [ ] Automation is in the Admin sidebar for Super Admins only; `/admin/automation` → `/admin-forbidden` for an Administrator and a Project Administrator
- [ ] `/admin/automation` as a Super Admin: General's retention saves (Off, 7, 30, 90 days, 1 year); Sources lists each source per project with runs and last run, Edit sets a display name and retention (Inherit shows the org's period) and Cancel discards; Fields lists each field with its projects, Edit sets a display name; search narrows both; an org with no automated runs shows "No automated runs yet…"; an automated run's Details tab then shows the field and source display names
- [ ] An automated run's Details tab: **Pinned** switch for a user with `testRuns.edit` (Yes/No text otherwise; none on a manual run). With a retention period set, `POST /api/scheduler/tick` (`x-testlane-scheduler-token`) runs `automation.retention` daily: expired automated runs go to the Recycle Bin (audit `run.recycled`, no actor, reason `automation_retention`), pinned ones stay; Off records `skipped`
- [ ] `/admin/api-keys`: Create API key → the key is shown once (Copy works); the table then shows only its prefix
- [ ] `/account/settings` as a Project Administrator: API keys → + Create API key → the key is shown once ("Acts as you", Copy works); the table shows its prefix; Revoke (confirm) → Revoked and the key gets 401; the 11th active key shows "You already have 10 active API keys…"
- [ ] `/account/settings` as an Editor or Viewer: no API keys section (none while loading either)
- [ ] An admin makes a key acting as an Editor on `/admin/api-keys` → the Editor's My Account shows it ("Created by: An administrator", "Your role can't create API keys. You can still revoke these.", no Create button); the Editor revokes it
- [ ] Invite user opens with Select a role and All projects off; Invite with no role is refused ("Select a role", nothing sent); a role and no projects creates a user with Project access None (N-WI-7)
- [ ] Switch to Editor — invite button shows permission message
- [ ] Switch to Viewer — user management page read-only/denied
- [ ] Silent invite creates **Silent created** status, does **not** enqueue invite/SSO-welcome email, and shows the password once; normal invite → **Pending invite**, sends the invite email and shows "Invitation email sent to <address>" with no password
- [ ] Role Management lists roles most powerful first with captions and user counts; selecting one shows its permissions as switches in five groups; changing a switch shows the save bar, Save changes persists (reload), Reset discards; a more powerful role is view only
- [ ] Role Management padlocks: as an Administrator, Super Admin, every built-in role and a role holding a permission you lack show a padlock; hover or focus shows "Cannot Edit: <reason>"; switch padlocks for own-role, purge and permissions you lack. Permission names read View / Create / Edit / Delete / Manage…
- [ ] Filter by permission ("Execute test runs") shows only roles with it on and "N roles · M active users have it"; "Any permission" clears it; reload keeps `?perm=`
- [ ] Duplicate on Editor makes "Editor (copy)" (custom, same scope and permissions) and opens it; again → "Editor (copy 2)"; disabled with the padlock reason on Super Admin for an Administrator
- [ ] Deleting a custom role a user (even a deactivated one) or a project membership still has → "Can't delete <name>: … still have this role. Give them another role first."; nothing deleted
- [ ] Role Management Members tab: lists the role's users (Disabled greyed, not counted), searches by name or email, Manage and "Open in User Management" open User Management filtered; `?role=<id>&tab=members` opens on the tab
- [ ] Audit History → My history shows only the signed-in user's events across accessible projects
- [ ] + Create role adds a draft; a name is required; saving creates it and selects it; rename and delete ("…" menu) → survive reload (in `role_definitions`, global-admin session)
- [ ] Create, reveal once, revoke an API key → the row stays as Revoked after reload; the key gets 401 (in `api_keys`, global-admin session)
- [ ] Non-global-admin session falls back to the mock roster (console warn, no crash)
- [ ] Audit log records invite, edit, disable, role CRUD, actor switch
- [ ] Project role add / change / remove each write one `project_member.*` entry (project and admin Audit Trail) naming the actor, the user and the old and new role; re-assigning the same role writes nothing; a role permission edit's `role.updated` entry lists the keys granted and revoked (BUG-182)
- [ ] `/admin/import-history`: completed imports (success / completed with warnings / partial / failed) appear with project, initiator, counts (Cases created, Cases updated, Need attention = failed rows only, Warnings; BUG-349), and a Download of the stored error CSV; a Testiny re-run reads 0 created with its updated cases; a Testiny import whose only rows are warnings reads **Completed with warnings** and its dialog "Import complete, with N warnings" with the check icon
- [ ] `/admin/background-jobs`: jobs from every project, newest first; Project, State and Type filters; a failed row expands to its full error; a running import's progress updates without Refresh; Load more pages past 50 with no repeats

### API workspace — `/runs/api` (optional)

- [ ] Requires Docker + seed
- [ ] Create run; update case result
- [ ] `pnpm api:validate` passes

---

## Mandatory post-change smoke test (agents)

After every user-visible feature change, route change, schema/localStorage change, RBAC change, or module flow change, agents must:

1. Stop any stale dev server (`bash scripts/reset-web-dev.sh`)
2. Run `pnpm build`
3. Serve the standalone production build (`pnpm start:standalone` / `pnpm start`)
4. Browser smoke test affected routes **and** core regression routes (below)
5. Record WebM evidence where tooling supports it (see `.cursor/rules/testlane-shared.mdc` §6)
6. Capture screenshots for failures
7. Write `<qa-folder>/<branch-or-feature>/qa-report.md`
8. Do not push until evidence is reviewed or explicitly waived

Evidence lives under a local QA folder outside the repository (not `/tmp` — macOS purges it). Temporary Playwright scripts under `/tmp/` are fine; do not add permanent test dependencies in feature PRs unless already present.

**Core regression routes:** `/admin/users`, `/admin/roles`, `/admin/audit-trail` (old `/admin/audit-log` redirects), `/DP/settings`, `/DP/dashboard`, `/DP/testcases`, `/DP/testruns`, `/DP/plans`

**Dark mode (WI-123):** when a change touches colours, check the core routes in Light and in one dark theme (cookie `testlane-theme=dark`, or choose it in My Profile): no white surface and no white text on a light fill in dark, and Light unchanged.

**Admin / RBAC smoke behaviours:** user table load; silent invite → Silent created, password shown once; normal invite → Pending invite, invite email sent, no password; edit/disable/reactivate; final Super Admin/Administrator guard; no actor switcher (manage buttons follow the signed-in user's org role level, BUG-171); real Editor/Viewer sessions blocked; built-in roles + custom CRUD; audit entries; refresh preserves `testlane-demo-v2` at the current `DEMO_SCHEMA_VERSION`.

**Project smoke behaviours:** testcases/testruns/plans load; create/open run and add cases; project switch without flicker (when switcher available).

---

## Secondary work (not this branch)

| Item | Why it is parked | Suggested next |
|------|------------------|----------------|
| Reports declutter / customisable widgets | Left rail was flattened to use space; a real redesign needs a planned information architecture, not another drive-by layout pass | Design session + dedicated task |

---

## Related documentation

| Doc | Role |
|-----|------|
| [`user-guide.md`](user-guide.md) | User-facing how-to |
| [`ux-philosophy.md`](ux-philosophy.md) | UX rationale (stable reference) |
| [`design-system.md`](design-system.md) | Visual tokens |
| [`changelog.md`](changelog.md) | Release history |
| [`docs/_authoritative/*`](../_authoritative/README.md) | Contracts and as-built truth |
