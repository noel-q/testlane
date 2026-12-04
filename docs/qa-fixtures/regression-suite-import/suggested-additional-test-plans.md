# Suggested additional test plans, grouped by area

Beyond the one all-402 plan (`test-plan-full-suite.md`), it's worth having smaller, faster-to-run plans
scoped to a functional area — useful for spot-checking one part of the app after a targeted change,
without re-running the whole suite. Each suggestion below groups folders that are naturally exercised
together (shared screens, shared workflow, or shared risk profile), sized so each plan is a reasonable
single sitting.

Setup for any of these: **Test Plans → New plan**, build the condition as **OR-of-AND groups** — one
group per folder, each group's single condition being `Folder equals "<folder name>"` — using the same
`ConditionBuilder` as the full-suite plan. (`Type equals Regression` as an extra AND condition in every
group is optional insurance if the project ever holds non-regression cases too.)

| Suggested plan | Folders included | Cases | Why grouped together |
|---|---|---|---|
| **Navigation & Session Basics** | `01 Navigation and Shell`, `02 Login and Auth Session`, `03 Dashboard`, `04 My Work`, `06 Settings Redirect` | 35 | The first-five-minutes-of-using-Testlane surface — sidebar, session/auth, landing dashboard, My Work, and the Settings redirect. Fast to run, good smoke-test candidate after any shell/layout change. |
| **Multi-Project Workflow** | `05 Multi-Project Workflow` | 10 | Project create/switch/clone/rename/delete — a self-contained workflow, worth isolating since it's the one area that mutates which project every other plan runs against. |
| **Test Case Management** | `07 Test Cases - CRUD and Detail`, `08 Test Cases - Filtering and Saved Filters`, `09 Test Cases - CSV and Testiny Import` | 66 | Everything under the Test Cases screen — authoring, folders, custom fields, bulk actions, filtering/saved filters, and CSV/migration import. One screen, one plan. |
| **Test Planning & Execution** | `10 Test Plans`, `11 Test Runs and Execution` | 96 | Testlane's single most load-bearing workflow (plan → spawn run → execute → seal) and its largest folder (Test Runs, 70 cases alone). Worth its own dedicated plan given the size and business criticality — this is the area every release should re-verify before shipping. |
| **Traceability** | `12 Requirements`, `13 Defects`, `14 Audit` | 30 | Requirements/Defects/Audit — the cross-referencing layer that links back to Test Cases and Runs (defect-to-execution links, audit trail of every action). |
| **Admin & Reporting** | `19 Admin - Users Roles API Keys Projects`, `20 Admin - Custom Fields Catalog`, `21 Admin - Mail and SMTP`, `15 Reports` | 86 | The two areas Riley specifically floated pairing together. Admin (users/roles/API keys/mail) and Reports both live behind admin-adjacent screens and are typically owned/reviewed by the same person; bundling them makes one plan cover "everything outside the day-to-day tester workflow that an admin or team lead would check." |
| **Security & Destructive-Action Safety** | `23 RBAC Permission Boundaries`, `24 Destructive Action Safety`, `22 API Validation Workspace` | 64 | Cross-cutting, role- and safety-focused rather than screen-focused — every RBAC boundary and every delete/disable/reset control, plus the legacy API validation workspace. Best run with real per-role credentials (see the master suite's own methodology notes), so it's worth scheduling separately from the screen-by-screen plans above. |
| **Placeholders & Low-Priority Modules** | `16 Milestones`, `17 AI Studio`, `18 Integrations` | 11 | Deliberately light coverage for genuinely undeveloped/placeholder modules. Low priority to re-run; mainly useful as a tripwire if one of these modules gets real functionality added later. |
| **Verification Addendum** | `25 Verification Addendum` | 4 | The 4 cases added during the live-verification pass itself (new findings, not original drafting) — small enough to just fold into whichever area-plan you're already running, or keep standalone if you want to track "addendum" cases separately from the original 398. |

**Not double-counted:** every one of the 402 cases appears in exactly one row above (the full-suite plan
aside), so these eight plans partition the suite rather than overlap it — useful if you want "sum of
area-plan case counts == 402" as a sanity check after setting them up.

## A note on `AUTO-` (recommended follow-up, not yet drafted)

`work-items-master-2026-08-27.md` (Epic 14) flags `/admin/automation` as a real, fully-built,
zero-coverage admin page discovered during the live-verification pass — a follow-up `AUTO-` folder
(~10–15 cases: retention save/cancel, per-source override, Sources/Fields filter+pagination, RBAC gate)
is recommended but not yet drafted or included in this batch. Worth adding as a 26th folder once
written, most naturally alongside the **Admin & Reporting** plan above.
