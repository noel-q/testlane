# Claude Session Handoff

> Read this at the start of every new Claude (Cowork) session on this project.
> Update this file at the end of any session where meaningful work was done.

---

## Claude's role (read this first)
Claude is a **planning and prompt-drafting assistant**. It does not implement changes to project source files.

- Feature work → draft a Cursor agent prompt in `docs/cursor-prompts/`, then hand it to the user to run in Cursor.
- The only files Claude writes freely are `docs/claude/**` and `docs/cursor-prompts/**`.
- All actual code/config changes are made by Cursor agents working from those prompts.
- If explicitly asked to make a specific file change, that's the exception — not the default.

---

## Active branch
`mvp-requirements-defects-slice` (based on `origin/mvp-main` @ 50c0e1e at time of cut)

**PR #14 status (re-verified 2026-07-02, later same day):** MERGED. `origin/mvp-main` tip is now `ae554fc` ("Merge pull request #14 from qhedroid/mvp-requirements-defects-slice"), with `a9212fc` as a direct parent — confirmed via `git merge-base --is-ancestor a9212fc origin/mvp-main`. PR #13 (`mvp-test-plans`) was already merged earlier (`50c0e1e`) — not something that needed re-merging. A separate PR #15 ("Merge pull request #15 from qhedroid/mvp-main") synced `main` with `mvp-main` post-PR#14; it only touches `main`, not `mvp-main` itself, and needs no action.

Note: this repo's remote-tracking refs updated via the user's own GitHub Desktop session on the shared mount — Claude/Cowork still has no GitHub credentials or push/fetch access in this sandbox.

The next feature branch (`mvp-requirements-module`) can now be cut from `origin/mvp-main`. `chore/cursor-tracked-rules` is still unmerged separately.

---

## Schema version
**Current: v14**

| Version | What changed | Migration |
|---------|-------------|-----------|
| v14 | Local **Requirement** and **Defect** entities; `requirementsById`, `defectsById`, `Case.requirementIds`, `nextRequirementNumByProject`, `nextDefectNumByProject`; REQ/DEF keys; case requirements create/link; run defects create/link (Failed/Blocked); view-only cross-tabs | v13→v14 seeds empty collections + `requirementIds: []` on cases |
| v13 | Test Plans — `TestPlan`, `TestQuery`, `QueryCondition`, `plansById`, `nextPlanNumByProject`, `resolvePlanCases()`, seed plans | v12→v13 |
| v12 | User/role access MVP | v11→v12 via `migrateUserAccessV12` |

---

## Completed work (this branch — mvp-requirements-defects-slice)

### Requirements & Defects frontend slice ✅ (committed `a9212fc`, merged to `mvp-main` via PR #14)

| Area | What it delivered |
|------|------------------|
| Data model | `Requirement`, `Defect` types; schema v14; migration; selectors |
| FreshProvider | `createRequirement`, `linkRequirementToCase`, `createDefectFromExecution`, `linkDefectToExecution` |
| Test Cases | Requirements tab: create/link/view; Defects tab: view-only from run links |
| Test Runs | Requirements tab: view-only from case; Defects tab: create/link when Failed/Blocked + unsealed |
| Defects module | Merges local `DEF-*` with static mock list |
| Docs | user-guide, feature-flow, AS_BUILT_SNAPSHOT, DOMAIN_MODEL, FRONTEND_CONTRACTS |

---

## Known limitations (this slice)

- No dedicated Requirements module screen
- No requirement coverage dashboards or traceability matrix
- No external Jira/integration sync
- Admin audit log does not record project-level requirement/defect activity (admin Settings/Data area only)
- Legacy seed `TI-*` strings on executions remain as display-only external refs
- Defects module: create button still disabled; no full CRUD

---

## QA evidence

See `/tmp/relay-qa-mvp-requirements-defects-slice/qa-report.md` after smoke test.

---

## Gap analysis (2026-07-02, verified against repo)

| Area | Verdict | Evidence |
|------|---------|----------|
| Requirements module route | **Missing** | No `requirements/` folder under `apps/web/src/app/(app)/[projectKey]/`; no `requirements` entry in `MODULE_SLUGS` (`project-routes.ts`) |
| Requirement coverage dashboard | **Missing** | No coverage code; `feature-flow.md` line 214 marks it Partial with "no coverage dashboards" |
| Traceability matrix | **Missing** | No matrix/traceability UI anywhere in `fresh/` |
| Defects module full CRUD | **Partial** | `/[projectKey]/defects` route + `DefectsScreen.tsx` merge local `DEF-*` with mocks; module-level create button `disabled title="Prototype only"` (`DefectsScreen.tsx:89`); no edit/delete |
| RBAC outside `/admin` | **Missing** | `PermissionGate.tsx` / `useActorRbac.ts` exist only under `components/admin/`; zero permission references in `fresh/screens/` (grep verified) |
| BUG-01 (project switch fails first attempt) | **Suspected fixed — needs browser verification** | 07d fix present (`activeProjectIdRef`, `ProjectRouteSync.tsx:20-32`); `projectMismatch` guards in Runs/Cases/Plans screens; known-bugs 05b update says switch now completes |
| BUG-02 (Cases screen residual flicker) | **Open / deferred** | Guard code landed but known-bugs records residual flicker persisting after 05b; non-blocking |
| `chore/cursor-tracked-rules` | **Unmerged** | Single commit `721a9c8` ahead of `origin/mvp-main` (verified via `git log origin/mvp-main..origin/chore/cursor-tracked-rules`) |
| Handoff "uncommitted" claim | **Stale-doc-only** | Slice is committed (`a9212fc`) and pushed — corrected above |

---

## Next target

**Requirements module slice** — branch `mvp-requirements-module`, ready to cut from `origin/mvp-main` now that PR #14 is merged.
Prompt drafted: `docs/cursor-prompts/mvp-requirements-module/task-01-requirements-module-screen.md`.
Scope: dedicated `/[projectKey]/requirements` screen, coverage summary, traceability tab, requirement edit/delete/unlink. No schema bump (stays v14).

Rationale: top three follow-ups from the requirements/defects slice (module route, coverage, traceability) fit one frontend-only slice with zero approval blockers. Defects full CRUD is the natural task-02. RBAC-outside-admin deferred (touches RunsScreen, a non-negotiable area). BUG-02 deferred per known-bugs.

---

## Open questions / pending decisions (2026-07-02)

1. **PR #14 merge** — DONE (merged 2026-07-02, commit `ae554fc`). No longer blocking. Note for future PRs: Claude/Cowork has no GitHub write access in this environment (no credentials, no authorized connector) — merges must be done by Noel via GitHub, or by authorizing a GitHub connector for Claude to act with explicit per-action approval.
2. **Repo lifecycle (clarified 2026-07-02):** current repo (`github.com/qhedroid/Relay`) is Noel's **personal** GitHub, not company infrastructure. Plan is three stages:
   - **Now → full-stack MVP:** keep building and pushing to this personal GitHub repo.
   - **At full-stack MVP:** last update to this repo in its current form, then made **public** on Noel's personal account for portfolio purposes.
   - **At company handover:** the company creates its own **GitLab** repo (regulated, company-owned); that is the eventual destination, not an imminent migration.
   GitHub URLs in docs stay valid throughout stages 1–2; only need updating once the GitLab repo exists at handover.
3. **Backend + frontend scope — resolved.** "Full-stack MVP" is the actual milestone (per repo lifecycle above), so backend work is expected, not a deviation from CLAUDE.md's frontend-only rule. CLAUDE.md's frontend-only clause should be revisited/updated to reflect this once Noel confirms the scope of backend work per increment — individual backend tasks still need scoping same as any feature slice.
4. **`chore/cursor-tracked-rules`** — merge into `mvp-main` around the PR #14 merge so Cursor rules stop drifting.
5. **Backend persistence groundwork (Requirements/Defects)** — started investigation via Fable 2026-07-02, interrupted before any code was written. No new branch created, no changes to `packages/db`. Re-scope/resume pending Noel's direction.

---

## Gotchas

- Workspace folder `Relay-riley-local` is a zip wrapper; **git repo root** is `Relay/` subdirectory.
- Canonical localStorage key: `relay-demo-v2`
- Defect create/link gated on execution status **Failed** or **Blocked** only
