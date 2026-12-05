# Testlane timeline: from first commit to 0.12.0-beta

How the project grew from its first commit on 21 May 2026 to the 0.12.0-beta build on 26 November 2026, by month.

**Sources and method.** Everything below comes from commit subjects and dates in the private source repository's history (1,972 commits to 27 November 2026, 71 merges into `main` on its first-parent line), from the release notes in `docs/release-notes/`, and from counts taken on the tree in this repository. Dates are commit dates. Nothing here is taken from memory. Anything inferred rather than read from a commit subject is marked **(inferred)**. Earlier private builds used a different working name; this repository publishes the project as Testlane. No individual contributors are named: the history was written by a small team and this document describes the work, not the people.

**Commits per month** (all commits, including documentation and process commits):

| Month | Commits |
|---|---|
| May 2026 (from 21 May) | 13 |
| June | 132 |
| July | 178 |
| August | 114 |
| September | 303 |
| October | 501 |
| November (to 27 Nov) | 731 |

**The tree in this repository (measured, not from history):** 250 API route handlers, 98 database migrations, 208 spec and test files, 15 screen components under `apps/web/src/fresh/screens/`, 66 service modules in `packages/db/services/`, package version `0.12.0-beta`.

---

## May 2026: a runs API and an execution screen (13 commits, 21 to 29 May)

- 21 May: repository baseline restructured, local development environment bootstrapped, current implementation state documented.
- 22 May: test run creation flow (`TestRunService`), case result execution service, a minimal API layer with documented contracts and read endpoints for runs.
- 22 May: first data-backed Test Runs screen with a create-run flow.
- 29 May: the execution workspace for stepping through a run, plus collaborator onboarding docs and a refreshed README.

## June 2026: a front-end prototype over local state (132 commits)

- 10 Jun: the UI is rebuilt from a static mockup as an isolated "fresh" layer with demo data held client-side. Most of this day is polish on Test Cases (folders, quick create, tags, detail panel) and the Dashboard and Runs donut charts.
- 11 Jun: contract-aware prototype screens.
- 17 Jun: multi-project store with key-based routing (for example `/DP/testcases`).
- 18 Jun: the global Admin panel route group, with store-backed CRUD modals and an audit log.
- 19 Jun: per-project custom field activation, case detail tabs (Attachments, Defects, Requirements, Runs), last-result sparklines and an advanced filter panel.
- 22 Jun: case ID collisions across projects fixed; global keyword search; a create-run button.
- 23 Jun: user and role management with demo RBAC and silent invite.
- All of June's persistence is browser-side **(inferred from the commit subjects mentioning a store schema version and demo data; the backend work starts in July)**.

## July 2026: a real backend, then hardening (178 commits)

- 1 to 3 Jul: first merges into `main` (the long-running `mvp-main` branch, then test plans, then dashboard metrics).
- 8 to 9 Jul: a visual overhaul: design-token foundation, new app shell, reskinned Test Cases, Plans, Runs and Admin, six new screens.
- 9 to 10 Jul: the `mvp-backend` branch replaces local state with the MySQL/Drizzle backend module by module: real login, RBAC, user and project API; cases, plans, dashboard, defects and audit endpoints; a real project picker; Runs wired to the API. Wait-for-server writes with optimistic Pass/Fail/Blocked/Skip and rollback; ad-hoc runs on the server.
- 14 to 15 Jul: port close-out in tiers: My Work, rich text, dashboard customisation, coverage badges; saved filters and scheduled runs; bulk case actions, manual ordering with drag and drop, archive view, case version history; Reports and an app-wide Export drawer.
- 15 to 16 Jul: five more merged branches (sweeps, completion hardening, phase 2 per-module behaviour); accessibility pass on dialogs.
- 22 Jul: attachments stored in the database for cases and defects; shareable frozen-snapshot report links.
- 27 Jul: the audit sweep lands: backend hardening, security and RBAC (the `/api/runs` impersonation path closed, `/admin/*` gated, session-based RBAC, login hardening), audit completeness. The same day, polish branches merge for Dashboard, Plans, My Work, Test Cases, Requirements and Defects, and shells; custom fields follow on 28 Jul.
- 28 to 30 Jul: Docker deployment guide and production compose file, a recorded QA evidence pass over the main screens, a consolidation branch.
- 31 Jul: history from a second remote merged with no content change.

## August 2026: custom fields, CSV import and performance (114 commits)

- 3 Aug: create-only CSV import for test cases; drag-resizable and maximisable dialogs.
- 4 Aug: custom fields backed by MySQL, CSV values imported into custom fields; phased server-side pagination for Test Cases; project sync scoped to the active screen; dashboard shared layout presets, widget picker and complete KPI status coverage; project membership defaults; workspace resets hardened and scoped.
- 5 Aug: batched case creation writes in CSV import.
- 6 Aug: seed accounts get unique local passwords.
- 10 Aug: invite passwords minted server-side with an admin reset; a batch of client performance fixes (debounced state persistence, lazy-loaded case versions, memoised folder counts); fix for rapid case creation exhausting the MySQL pool.
- 11 Aug: per-case assignees and bulk reassign in Runs; auto-advance follows the on-screen folder order.
- 26 Aug: outbound SMTP transport added.
- Six merges into `main` this month (6, 7, 10, 24 and twice on 27 Aug).

## September 2026: mail, Jira, SSO groundwork and destructive-action safety (303 commits)

- 4 Sep: mail phase 1: outbound transport, outbox and admin-configurable SMTP settings. Work is organised in numbered "epics" from this point; epic 1 (migration and import) lands the same day.
- 5 to 7 Sep: epic 11 (filtering); self-service password change; shared email templating; password-expiry warning scan.
- 8 to 9 Sep: bounce scan, reply tokens and defect intake by email (mail phases 4a to 4c); epic 8 (admin panel usability); Jira create-issue MVP from Runs and Defects.
- 9 Sep: CAS single sign-on backend foundation, SSO break-glass on password login, and invite branching by SSO domain. All of it is off unless `CAS_ENABLED` is set. In this public repository the identity-provider specifics are replaced by a labelled placeholder (see the README).
- 11 Sep: epic 7 (audit and attribution integrity).
- 15 Sep: epic 6 (destructive-action safety) with the recycle bin merged the same day.
- 18 Sep: epic 12 and miscellaneous improvements.
- 23 Sep: a link from the login screen to a public `/demo` walkthrough page. The page's video is not published in this repository.
- 24 Sep: `package.json` set to `0.1.0-beta`.

## October 2026: first numbered releases, scale, themes and multi-tenancy (501 commits)

- Releases: 0.2.0-beta (12 Oct), 0.3.0-beta (14 Oct), 0.4.0-beta (16 Oct), 0.5.0-beta (27 Oct), 0.5.1-beta (28 Oct).
- 7 Oct: export fixes; a migration journal guard added to the build.
- 8 to 9 Oct: bulk actions work on Select all with server-side counts; Reset, Create run, plans, reports and drag-and-drop made to work at 125,000 cases; queued mail sent at once.
- 10 Oct: Jira sign-in with OAuth 2.0 or a scoped token as well as an API token.
- 11 Oct: Audit Trail rebuilt as a filtered table with per-entity trails.
- 12 Oct: copy and move test cases and folders between projects.
- 13 Oct: CSV import stops creating duplicates on re-import, keeps files in S3-compatible storage, can delete a failed import.
- 15 to 16 Oct: dark mode: the plumbing and palette on 15 Oct, then five themes and a theme gallery behind a preview switch on 16 Oct. Admin lists and Audit Trails page like Test Cases.
- 16 Oct: multi-tenancy (organisations, Super Admins, per-organisation administrators); users create their own API keys on My Account; sign-in and reset hardening.
- 21 Oct: administrators can no longer take over peer administrators; only a Super Admin changes the mail server.

## November 2026: API v1, automation, Testiny import, reports and milestones (731 commits to 27 Nov)

- Releases: 0.6.0-beta (3 Nov), 0.7.0-beta (4 Nov), 0.7.1-beta (5 Nov), 0.7.2-beta (8 Nov), 0.8.0-beta (12 Nov), 0.9.0-beta (13 Nov), 0.10.0-beta (14 Nov), 0.11.0-beta (16 Nov), 0.11.1-beta (23 Nov), 0.12.0-beta (26 Nov). Ten version bumps between 3 and 26 November. Release notes for 0.6.0 to 0.11.1 are in `docs/release-notes/`.
- 2 Nov: formula-cell guard in every CSV export through one cell writer; rich text gains tables, headings, code blocks, nested lists and underline.
- 3 Nov: automation: CI pipelines post JUnit reports and Testlane records them as automated runs. Release notes for 0.8.0 later add a JSON results format (Playwright reports are covered by the ingest specs under `packages/db/src/automation/`).
- 3 to 8 Nov: import straight from Testiny (steps as one compact table, large imports made lighter and resumable), change your own sign-in email, Testiny Connect with project-limited keys, Jira statuses read in English.
- 12 Nov: per-token and per-client-address API rate limits; `/api/v1` for the public endpoints with a single paging style; API keys with access levels and project limits (0.8.0-beta release notes).
- 13 to 14 Nov: Testiny import grows field mapping, case attachments, inline images, plans, history and a "choose what to bring" step; PDF reports for runs and plans.
- 15 Nov: export test cases as a CSV that re-imports unchanged; a role permission for custom fields across all projects.
- 17 Nov: in-app Help page, populated from a BookStack wiki.
- 18 Nov: OpenAPI 3.1 specification of the public v1 API and a live checker (`pnpm api:v1-check`). The 0.11.0-beta release notes add reports counted and saved on the server.
- 19 Nov: Jira project keys validated and every JQL value quoted.
- 23 Nov: 0.11.1-beta security fixes.
- 25 Nov: milestones become a server model (MS-n references, close and reopen, bulk runs, roll-up); milestone report job and PDF/CSV output; PDF export for the Audit Trail and Users with a row limit; saved reports can be described, edited and copied. Support ticketing is scoped the same day **(inferred from the commit subjects; the schema migration `0097_support_tickets` is in the tree)**.
- 26 to 27 Nov: 0.12.0-beta version bump and the last merge into `main` in this history (27 Nov).

---

## Themes across the months

Each line gives the first commit that introduced the theme and the main follow-ups, taken from the same history.

| Theme | First seen | Main follow-ups |
|---|---|---|
| Role-based access control | 23 Jun (demo RBAC in the prototype) | 9 Jul real RBAC in the backend; 27 Jul security and RBAC sweep; further role and permission commits through Sep and Oct **(inferred from subject keywords)**; 21 Oct peer-administrator protection; 15 Nov role permission for custom fields |
| Public API and API keys | 22 May (first API layer) | 16 Oct own API keys; 12 Nov `/api/v1`, rate limits, access levels; 18 Nov OpenAPI 3.1 and checker |
| Automation results | 3 Nov (JUnit ingest) | 0.8.0-beta JSON format and CI posts into existing runs; 15 Nov CI posts follow the result-edit policy |
| Custom fields | 19 Jun (per-project activation, prototype) | 4 Aug MySQL-backed and importable; 15 Nov role permission; Testiny field mapping |
| Exports and reports | 14 Jul (Reports and Export drawer) | 22 Jul shareable snapshots; 7 Oct export fixes; 14 Nov PDF reports; 15 Nov round-trip CSV; 25 Nov milestone reports and Audit Trail PDF |
| Dark mode and themes | 15 Oct | 16 Oct five themes and gallery |
| Import | 3 Aug (CSV) | 4 Sep epic 1; 13 Oct duplicate-safe and S3-backed; 3 to 14 Nov Testiny import |
| Jira | 8 Sep (create issue) | 10 Oct OAuth and scoped token; 5 Nov English names; 19 Nov key validation |
| Mail | 26 Aug (SMTP transport) | 4 Sep outbox and settings; 8 to 9 Sep bounce, reply and defect intake; 9 Oct queued mail sent at once |
| Audit trail | 18 Jun (prototype log) | 27 Jul audit completeness; 11 Sep attribution integrity; 11 Oct filtered table with entity trails |
| Multi-tenancy | 16 Oct | Per-organisation administrators, organisation switching, cross-organisation specs |
| Milestones | 14 Jul (a browser-only Milestones screen, recorded in this repository's own July commit) | 25 Nov server model, close and reopen, reports |

## This repository's own history

The public Testlane history shares the early commits above. The public conversion itself happened on 14 July 2026 (Testlane naming and branding, teammate names replaced with demo personas, shared dev password replaced, MIT licence, internal planning trail removed, portfolio reskin), with README and link fixes on 17 July. This refresh brings the app to the state of 27 November 2026 and replaces the July snapshot. On 4 December 2026 the public history was rewritten once, so that every commit is attributed to Noel Quadri and files removed from the tree no longer sit in it; commit hashes before that date changed.
