/**
 * demo-project-seed.ts
 * Testlane — Seed data
 *
 * The 7th seeded project: a richly-populated, explorable "Demo Project"
 * (Riley, 2026-07-09 — mvp-backend "wire everything" session). Unlike the
 * other 6 projects (Web App/Mobile App/Viewer/Admin Portal/Reporting/API Gateway, each with
 * a handful of cases and no runs at all), this project exists specifically
 * to give every wired screen (Dashboard/Cases/Plans/Runs/Defects) real,
 * varied data to render on first login — folders with nesting, cases with
 * step counts from 1 to 8, two plans built from different case-selection
 * conditions, and 4 runs spanning every lifecycle stage (two sealed/historical,
 * one in-progress, one not-yet-started) so dashboard aggregates, run history,
 * and per-case result trends all have something real to show. This is also
 * the clone source for the "Create Demo Project" button in ProjectSwitcher.tsx
 * (see DemoProjectService.ts / POST /api/projects/:id/clone).
 *
 * Deliberate scope decisions:
 *   - Requirements/defects are NOT modeled in this file — they're seeded
 *     separately by requirements-defects-seed.ts's insertRequirementsDefectsSeed()
 *     (BE-01/Task 1 seed backfill), which runs after this file and looks up
 *     a handful of these cases by title to link against. Cases below are
 *     varied in every dimension the real schema *can* represent (steps,
 *     priority, type, tags, assignee, folder, archived).
 *   - Test plan "conditions": the real schema has no dynamic-query storage
 *     (see TestPlanService.ts's file header / known-bugs.md GAP-01) — the two
 *     plans below are built by resolving realistic conditions once, here at
 *     seed time (by priority+folder for "Critical Path", by
 *     non-archived-all for "Full Regression"), then persisting the *result*
 *     as static test_plan_cases rows, exactly like TestPlanService.setPlanCases()
 *     would if a screen called it with a client-resolved list.
 *   - Historical run data: the schema now HAS an append-only per-case
 *     execution transition log (`run_case_events`, new-tables candidate Phase
 *     B). The two sealed runs below insert backdated 'created' + 'result'
 *     events (at each case's `executed_at`) alongside the final status, so the
 *     dashboard's week-over-week trend is genuine — one event per real
 *     transition, matching the frontend prototype's `executionLog`, not
 *     fabricated. `created_at`/`sealed_at`/`executed_at` remain realistically
 *     backdated to line the events up on the trend timeline.
 *   - `run_case_step_snapshots` are generated from each case's live
 *     `test_case_steps` at the moment this seed runs (mirrors what
 *     TestRunService.createRun() does transactionally at real spawn time —
 *     duplicated here since this seed backdates runs the live service
 *     wouldn't naturally produce with historical timestamps).
 */

import { sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  caseVersions,
  folders,
  projectRoles,
  projects,
  runAssignees,
  runCaseEvents,
  runCaseStepSnapshots,
  runDefectLinks,
  runStepResults,
  scheduledRuns,
  testCaseSteps,
  testCases,
  testPlanCases,
  testPlans,
  testRunCases,
  testRuns,
  type NewFolder,
  type NewProjectRole,
  type NewRunAssignee,
  type NewRunCaseEvent,
  type NewRunCaseStepSnapshot,
  type NewRunDefectLink,
  type NewRunStepResult,
  type NewTestCase,
  type NewTestCaseStep,
  type NewTestPlan,
  type NewTestPlanCase,
  type NewTestRun,
  type NewTestRunCase,
  type TestQueryDefinition,
} from '../../schema'
import type * as schema from '../../schema'
import { createId } from '../utils/id'
import { recomputeLastResults } from '../../services/LastResultService'
import { ids } from './ids'
import { SEED_ROLE_DEFINITION_ID } from './admin-seed'

type CasePriority = 'critical' | 'high' | 'medium' | 'low'
type CaseType = 'functional' | 'smoke' | 'regression' | 'integration' | 'security'
type CaseResultStatus = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'

interface StepDef {
  action: string
  expectedResult: string
}

interface CaseDef {
  key: string
  title: string
  folderKey: string | null
  priority: CasePriority
  type: CaseType
  tags: string[]
  assignedTo: string
  isArchived?: boolean
  steps: StepDef[]
}

function daysAgo(n: number, hour = 10): Date {
  const d = new Date()
  d.setHours(hour, 0, 0, 0)
  d.setDate(d.getDate() - n)
  return d
}

export async function insertDemoProjectSeed(
  db: MySql2Database<typeof schema>,
  options: { contentOnly?: boolean } = {},
): Promise<void> {
  const projectId = ids.projects.demo

  // ---------------------------------------------------------------------
  // Project
  // ---------------------------------------------------------------------
  if (!options.contentOnly) {
    await db.insert(projects).values({
      id: projectId,
      orgId: ids.org,
      slug: 'dp',
      name: 'Demo Project',
      description:
        'Explorable reference project — populated with sample folders, test cases of varying complexity, plans, and runs at every lifecycle stage. Use "Create Demo Project" in the project switcher to get your own fresh copy.',
      status: 'active',
      createdBy: ids.users.noel,
    })

    // Every seed user gets an explicit project_roles row here (unlike the
    // other 6 projects, which only grant 3 of 8 users a role) — this is meant
    // to be the one project every account can see and explore regardless of
    // global role, so contributor/viewer accounts (who only see projects with
    // an explicit row — see ProjectService.listProjects()) aren't locked out
    // of the default landing project.
    const projectRoleRows: NewProjectRole[] = [
      { id: createId(), projectId, userId: ids.users.noel, roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.riley, roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.elena, roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.devon, roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.owen, roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.sam, roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.hana, roleDefinitionId: SEED_ROLE_DEFINITION_ID.viewer, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.tom, roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.grace, roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.demoAdmin, roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin, grantedBy: ids.users.noel },
      { id: createId(), projectId, userId: ids.users.isaac, roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor, grantedBy: ids.users.noel },
    ]
    await db.insert(projectRoles).values(projectRoleRows)
  }

  // ---------------------------------------------------------------------
  // Folders (one nested, to show hierarchy; 2 cases stay unfiled)
  // ---------------------------------------------------------------------
  const folderIds = {
    auth: createId(),
    authPwReset: createId(),
    checkout: createId(),
    search: createId(),
  }

  const folderRows: NewFolder[] = [
    {
      id: folderIds.auth,
      projectId,
      name: 'Authentication',
      description: 'Login, lockout, and session behaviour',
      position: 0,
      createdBy: ids.users.riley,
    },
    {
      id: folderIds.authPwReset,
      projectId,
      parentId: folderIds.auth,
      name: 'Password Recovery',
      description: 'Reset-link request, redemption, and expiry',
      position: 0,
      createdBy: ids.users.elena,
    },
    {
      id: folderIds.checkout,
      projectId,
      name: 'Checkout & Payments',
      description: 'Cart, payment methods, promo codes, tax',
      position: 1,
      createdBy: ids.users.owen,
    },
    {
      id: folderIds.search,
      projectId,
      name: 'Search & Discovery',
      description: 'Search, filtering, and autocomplete',
      position: 2,
      createdBy: ids.users.hana,
    },
  ]
  await db.insert(folders).values(folderRows)

  // ---------------------------------------------------------------------
  // Cases + steps
  // ---------------------------------------------------------------------
  const caseDefs: CaseDef[] = [
    {
      key: 'login',
      title: 'Log in with valid email and password',
      folderKey: 'auth',
      priority: 'critical',
      type: 'functional',
      tags: ['auth', 'login'],
      assignedTo: ids.users.riley,
      steps: [
        { action: 'Navigate to /login and submit a valid email + password', expectedResult: 'User is redirected to the dashboard' },
        { action: 'Reload the dashboard page', expectedResult: 'Session persists; user remains logged in' },
      ],
    },
    {
      key: 'lockout',
      title: 'Lock account after 5 failed login attempts',
      folderKey: 'auth',
      priority: 'high',
      type: 'security',
      tags: ['auth', 'security'],
      assignedTo: ids.users.devon,
      steps: [
        { action: 'Attempt login with an incorrect password 5 times', expectedResult: 'Account is locked after the 5th attempt' },
        { action: 'Attempt a 6th login with the correct password', expectedResult: 'Login is rejected with an account-locked message' },
        { action: 'Wait for the lockout window to expire and retry', expectedResult: 'Login succeeds with the correct password' },
      ],
    },
    {
      key: 'pwResetLink',
      title: 'Reset password via emailed link',
      folderKey: 'authPwReset',
      priority: 'high',
      type: 'functional',
      tags: ['auth', 'password-reset'],
      assignedTo: ids.users.elena,
      steps: [
        { action: 'Request a password reset from the login page', expectedResult: 'Reset email is sent to the registered address' },
        { action: 'Open the reset link from the email', expectedResult: 'Reset-password form is displayed' },
        { action: 'Enter a new password meeting complexity rules', expectedResult: 'Password is accepted' },
        { action: 'Submit the form', expectedResult: 'Password is updated and user is redirected to login' },
        { action: 'Log in with the new password', expectedResult: 'Login succeeds' },
      ],
    },
    {
      key: 'pwResetExpired',
      title: 'Reject expired password reset link',
      folderKey: 'authPwReset',
      priority: 'medium',
      type: 'functional',
      tags: ['auth', 'password-reset'],
      assignedTo: ids.users.elena,
      steps: [
        { action: 'Request a password reset and wait past the expiry window', expectedResult: 'Reset link expires per policy' },
        { action: 'Open the expired reset link', expectedResult: 'User sees an "expired link" message with a resend option' },
      ],
    },
    {
      key: 'checkoutSavedCard',
      title: 'Complete checkout with a saved credit card',
      folderKey: 'checkout',
      priority: 'critical',
      type: 'functional',
      tags: ['checkout', 'payments'],
      assignedTo: ids.users.owen,
      steps: [
        { action: 'Add an item to the cart', expectedResult: 'Cart count increments' },
        { action: 'Proceed to checkout', expectedResult: 'Checkout page loads with shipping details prefilled' },
        { action: 'Select a saved credit card', expectedResult: 'Card is selected as the payment method' },
        { action: 'Review the order summary', expectedResult: 'Totals match cart contents including tax' },
        { action: 'Place the order', expectedResult: 'Order confirmation page is displayed' },
        { action: 'Check order history', expectedResult: 'New order appears with the correct status' },
      ],
    },
    {
      key: 'promoCode',
      title: 'Apply a valid promo code at checkout',
      folderKey: 'checkout',
      priority: 'medium',
      type: 'functional',
      tags: ['checkout', 'promotions'],
      assignedTo: ids.users.owen,
      steps: [
        { action: 'Enter a valid promo code at checkout', expectedResult: 'Discount is applied to the order total' },
        { action: 'Remove the promo code', expectedResult: 'Order total reverts to the original amount' },
      ],
    },
    {
      key: 'expiredCard',
      title: 'Decline checkout when the saved card is expired',
      folderKey: 'checkout',
      priority: 'high',
      type: 'functional',
      tags: ['checkout', 'payments'],
      assignedTo: ids.users.sam,
      steps: [
        { action: 'Select a saved card with a past expiry date', expectedResult: 'Card is flagged as expired in the UI' },
        { action: 'Attempt to place the order with the expired card', expectedResult: 'Checkout is blocked with an expired-card error' },
        { action: 'Switch to a valid card and retry', expectedResult: 'Order completes successfully' },
      ],
    },
    {
      key: 'multiRegionTax',
      title: 'Calculate tax correctly for a multi-region cart',
      folderKey: 'checkout',
      priority: 'high',
      type: 'regression',
      tags: ['checkout', 'tax', 'regression'],
      assignedTo: ids.users.tom,
      steps: [
        { action: 'Set the shipping address to Region A', expectedResult: 'Tax rate for Region A is displayed at checkout' },
        { action: 'Add a taxable item to the cart', expectedResult: 'Line-item tax matches the Region A rate' },
        { action: 'Add a tax-exempt item to the cart', expectedResult: 'No tax is applied to the exempt item' },
        { action: 'Change the shipping address to Region B', expectedResult: 'Tax recalculates using the Region B rate' },
        { action: 'Apply a promo code alongside the region change', expectedResult: 'Tax is recalculated on the discounted subtotal' },
        { action: 'Add a second item from a third-region warehouse', expectedResult: 'Tax uses the destination-based rate, not the warehouse region' },
        { action: 'Proceed to payment', expectedResult: 'Order summary tax total matches the sum of line-item taxes' },
        { action: 'Place the order', expectedResult: 'Generated invoice shows itemized tax by region' },
      ],
    },
    {
      key: 'searchPartial',
      title: 'Search returns relevant results for a partial query',
      folderKey: 'search',
      priority: 'medium',
      type: 'functional',
      tags: ['search'],
      assignedTo: ids.users.hana,
      steps: [
        { action: 'Enter a partial product name in search', expectedResult: 'Relevant matching products are returned' },
      ],
    },
    {
      key: 'searchFilters',
      title: 'Filter search results by category and price range',
      folderKey: 'search',
      priority: 'medium',
      type: 'functional',
      tags: ['search', 'filters'],
      assignedTo: ids.users.hana,
      steps: [
        { action: 'Run a search query', expectedResult: 'Result list is displayed' },
        { action: 'Apply a category filter', expectedResult: 'Results narrow to the selected category' },
        { action: 'Apply a price range filter', expectedResult: 'Results further narrow to the price range' },
        { action: 'Clear all filters', expectedResult: 'Full result set is restored' },
      ],
    },
    {
      key: 'searchAutocomplete',
      title: 'Autocomplete suggests recently viewed items',
      folderKey: 'search',
      priority: 'low',
      type: 'functional',
      tags: ['search'],
      assignedTo: ids.users.tom,
      steps: [
        { action: 'Focus the search box after viewing two products', expectedResult: 'Recently viewed items appear as autocomplete suggestions' },
      ],
    },
    {
      key: 'apiRateLimit',
      title: 'API rate limit returns 429 with Retry-After header',
      folderKey: null,
      priority: 'high',
      type: 'integration',
      tags: ['api', 'rate-limit'],
      assignedTo: ids.users.noel,
      steps: [
        { action: 'Send requests exceeding the rate limit threshold', expectedResult: 'API returns HTTP 429' },
        { action: 'Inspect the response headers', expectedResult: 'Retry-After header specifies the correct wait time' },
      ],
    },
    {
      key: 'sitemap',
      title: 'sitemap.xml includes all published pages',
      folderKey: null,
      priority: 'low',
      type: 'smoke',
      tags: ['seo'],
      assignedTo: ids.users.noel,
      steps: [
        { action: 'Fetch /sitemap.xml', expectedResult: 'All published pages are listed with correct URLs' },
      ],
    },
    {
      key: 'archivedPlaceholder',
      title: 'Legacy checkout flow (superseded)',
      folderKey: null,
      priority: 'low',
      type: 'functional',
      tags: ['deprecated'],
      assignedTo: ids.users.riley,
      isArchived: true,
      steps: [
        { action: 'Old test — superseded by newer coverage', expectedResult: 'N/A — kept archived for reference' },
      ],
    },
  ]

  const caseIds: Record<string, string> = {}
  const caseRows: NewTestCase[] = []
  const stepRows: NewTestCaseStep[] = []
  const stepsByCase: Record<string, { id: string; action: string; expectedResult: string }[]> = {}

  caseDefs.forEach((def, i) => {
    const caseId = createId()
    caseIds[def.key] = caseId
    caseRows.push({
      id: caseId,
      caseRef: `TC-${1001 + i}`,
      projectId,
      folderId: def.folderKey ? folderIds[def.folderKey as keyof typeof folderIds] : null,
      title: def.title,
      priority: def.priority,
      type: def.type,
      tags: def.tags,
      assignedTo: def.assignedTo,
      isArchived: def.isArchived ?? false,
      createdBy: ids.users.noel,
      position: i,
    })
    stepsByCase[def.key] = []
    def.steps.forEach((s, si) => {
      const stepId = createId()
      stepRows.push({
        id: stepId,
        testCaseId: caseId,
        position: si + 1,
        action: s.action,
        expectedResult: s.expectedResult,
      })
      stepsByCase[def.key].push({ id: stepId, action: s.action, expectedResult: s.expectedResult })
    })
  })

  await db.insert(testCases).values(caseRows)
  await db.insert(testCaseSteps).values(stepRows)

  // Sample case_versions so the History tab demos real server data without a
  // manual edit (mvp-completion task-01). Two versions on the login case.
  const loginCaseId = caseIds.login
  const loginSteps = stepsByCase.login ?? []
  if (loginCaseId) {
    await db.insert(caseVersions).values([
      {
        id: createId(),
        caseId: loginCaseId,
        versionNo: 1,
        snapshot: {
          title: 'User can log in with valid credentials',
          description: 'Earlier draft of the login case.',
          preconditions: 'User account exists',
          priority: 'critical',
          type: 'functional',
          assignedTo: ids.users.noel,
          tags: ['auth', 'smoke'],
          steps: loginSteps.map((s) => ({
            id: s.id,
            action: s.action,
            expected: s.expectedResult,
            expectedResult: s.expectedResult,
          })),
        },
        changes: [
          { field: 'title', from: 'Login works', to: 'User can log in with valid credentials' },
        ],
        createdBy: ids.users.noel,
      },
      {
        id: createId(),
        caseId: loginCaseId,
        versionNo: 2,
        snapshot: {
          title: 'User can log in with valid credentials',
          description: 'Pre-refine snapshot before tagging polish.',
          preconditions: 'User account exists and is unlocked',
          priority: 'critical',
          type: 'functional',
          assignedTo: ids.users.noel,
          tags: ['auth'],
          steps: loginSteps.map((s) => ({
            id: s.id,
            action: s.action,
            expected: s.expectedResult,
            expectedResult: s.expectedResult,
          })),
        },
        changes: [{ field: 'tags', from: 'auth', to: 'auth, smoke' }],
        createdBy: ids.users.riley,
      },
    ])
  }

  // ---------------------------------------------------------------------
  // Plans — two different "conditions", resolved here and persisted as
  // static test_plan_cases (see file header re: no dynamic-query storage).
  // ---------------------------------------------------------------------
  const criticalPathCaseKeys = [
    'login', 'lockout', 'pwResetLink', 'checkoutSavedCard', 'expiredCard', 'multiRegionTax',
  ] // condition: priority in (critical, high) AND folder in (Authentication*, Checkout & Payments)

  const fullRegressionCaseKeys = caseDefs
    .filter((d) => !d.isArchived)
    .map((d) => d.key) // condition: all non-archived cases

  const planIds = { criticalPath: ids.plans.demoCriticalPath, fullRegression: ids.plans.demoFullRegression }

  // GAP-01 Option (a): store each plan's authored query DEFINITION so, after a
  // reseed, they render as real dynamic queries instead of a synthesized static
  // group — and so the new query_definition column is exercised end-to-end.
  //
  // Critical Path's conceptual condition is "priority in (critical,high) AND
  // folder in (Auth*, Checkout)". The frontend TestQuery model can't express
  // that faithfully as one group — QueryField has no 'folder' field and no
  // multi-value ("in") operator, and separate query groups UNION (OR), not AND.
  // So its definition is a faithful STATIC snapshot of the six resolved cases;
  // its resolved list therefore matches test_plan_cases exactly.
  //
  // Full Regression IS faithfully expressible as a dynamic FOLDER query over
  // every folder + unfiled, which resolves (client-side) to all non-archived
  // cases — matching the persisted test_plan_cases list.
  const criticalPathQueryDefinition: TestQueryDefinition[] = [
    {
      id: 'q-seed-critical-path',
      title: 'Critical & high priority — Authentication & Checkout',
      type: 'static',
      caseIds: criticalPathCaseKeys.map((key) => caseIds[key]),
    },
  ]
  const fullRegressionQueryDefinition: TestQueryDefinition[] = [
    {
      id: 'q-seed-full-regression',
      title: 'All cases',
      type: 'folder',
      folderIds: [
        folderIds.auth,
        folderIds.authPwReset,
        folderIds.checkout,
        folderIds.search,
        '__unfiled__',
      ],
    },
  ]

  const planRows: NewTestPlan[] = [
    {
      id: planIds.criticalPath,
      planRef: 'PLAN-001',
      projectId,
      title: 'Critical Path',
      description: 'Critical/high-priority coverage across Authentication and Checkout — resolved from a priority + folder condition.',
      status: 'active',
      environment: 'Staging',
      ownerId: ids.users.riley,
      createdBy: ids.users.riley,
      assigneeIds: [ids.users.riley, ids.users.owen],
      queryDefinition: criticalPathQueryDefinition,
    },
    {
      id: planIds.fullRegression,
      planRef: 'PLAN-002',
      projectId,
      title: 'Full Regression',
      description: 'Every non-archived test case in the project — resolved from an "all cases" condition.',
      status: 'active',
      environment: 'QA',
      ownerId: ids.users.noel,
      createdBy: ids.users.noel,
      assigneeIds: [ids.users.noel, ids.users.devon, ids.users.elena],
      queryDefinition: fullRegressionQueryDefinition,
    },
  ]
  await db.insert(testPlans).values(planRows)

  const planCaseRows: NewTestPlanCase[] = [
    ...criticalPathCaseKeys.map((key, i): NewTestPlanCase => ({
      id: createId(),
      testPlanId: planIds.criticalPath,
      testCaseId: caseIds[key],
      position: i,
      addedBy: ids.users.riley,
    })),
    ...fullRegressionCaseKeys.map((key, i): NewTestPlanCase => ({
      id: createId(),
      testPlanId: planIds.fullRegression,
      testCaseId: caseIds[key],
      position: i,
      addedBy: ids.users.noel,
    })),
  ]
  await db.insert(testPlanCases).values(planCaseRows)

  // ---------------------------------------------------------------------
  // Runs — 4 lifecycle stages: two sealed/historical, one in-progress,
  // one not-yet-started. Helper builds run + run_cases + step snapshots
  // from a case-key list and a per-case result map.
  // ---------------------------------------------------------------------
  function caseDefByKey(key: string): CaseDef {
    const def = caseDefs.find((d) => d.key === key)
    if (!def) throw new Error(`Unknown demo case key: ${key}`)
    return def
  }

  interface RunResultDef {
    status: CaseResultStatus
    testedBy?: string
    comment?: string
  }

  interface BuildRunInput {
    runRef: string
    title: string
    planId: string | null
    status: 'active' | 'sealed'
    createdAt: Date
    sealedAt?: Date
    sealedBy?: string
    environment: string
    createdBy: string
    assignees: string[]
    caseKeys: string[]
    results: Record<string, RunResultDef>
    /** Days-ago offset for executedAt on executed cases, relative to createdAt. */
    executedDaysAfterCreate?: number
  }

  const runRows: NewTestRun[] = []
  const runCaseRows: NewTestRunCase[] = []
  const stepSnapshotRows: NewRunCaseStepSnapshot[] = []
  const stepResultRows: NewRunStepResult[] = []
  const defectLinkRows: NewRunDefectLink[] = []
  const runAssigneeRows: NewRunAssignee[] = []
  const runCaseEventRows: NewRunCaseEvent[] = []

  function buildRun(input: BuildRunInput): string {
    const runId = createId()
    const executedAt = new Date(input.createdAt)
    executedAt.setHours(executedAt.getHours() + (input.executedDaysAfterCreate ?? 0) * 24 + 2)

    runRows.push({
      id: runId,
      runRef: input.runRef,
      projectId,
      testPlanId: input.planId,
      title: input.title,
      status: input.status,
      environment: input.environment,
      createdBy: input.createdBy,
      sealedAt: input.sealedAt ?? null,
      sealedBy: input.sealedBy ?? null,
      createdAt: input.createdAt,
      updatedAt: input.sealedAt ?? input.createdAt,
    })

    input.caseKeys.forEach((key, i) => {
      const def = caseDefByKey(key)
      const caseId = caseIds[key]
      const result = input.results[key] ?? { status: 'not_run' as CaseResultStatus }
      const runCaseId = createId()
      const isExecuted = result.status !== 'not_run'
      // DASH-06/08: stagger executedAt within a run so trend/sparkline has
      // multiple day buckets (base offset + ~6h per executed case index).
      const caseExecutedAt = new Date(executedAt)
      caseExecutedAt.setHours(caseExecutedAt.getHours() + i * 6)

      runCaseRows.push({
        id: runCaseId,
        testRunId: runId,
        testCaseId: caseId,
        snapshotCaseRef: `TC-${1001 + caseDefs.findIndex((d) => d.key === key)}`,
        snapshotTitle: def.title,
        snapshotPriority: def.priority,
        snapshotType: def.type,
        snapshotFolderName: def.folderKey
          ? folderRows.find((f) => f.id === folderIds[def.folderKey as keyof typeof folderIds])?.name ?? null
          : null,
        snapshotTags: def.tags,
        assignedTo: def.assignedTo,
        status: result.status,
        comment: result.comment ?? null,
        executedBy: isExecuted ? (result.testedBy ?? def.assignedTo) : null,
        executedAt: isExecuted ? caseExecutedAt : null,
        position: i,
        createdAt: input.createdAt,
        updatedAt: isExecuted ? caseExecutedAt : input.createdAt,
      })

      // run_case_events (new-tables candidate, Phase B): a 'created' event per
      // case at run creation, plus one backdated 'result' event per executed
      // case (from='not_run' → its final status, at = the case's executedAt).
      // This makes the seeded sealed runs' trend genuine once synced — the
      // dashboard's week-over-week counts read these, via listProjectRuns.events
      // → executionLog.
      runCaseEventRows.push({
        id: createId(),
        testRunCaseId: runCaseId,
        actorId: input.createdBy,
        event: 'created',
        fromStatus: 'not_run',
        toStatus: 'not_run',
        at: input.createdAt,
      })
      if (isExecuted) {
        runCaseEventRows.push({
          id: createId(),
          testRunCaseId: runCaseId,
          actorId: result.testedBy ?? def.assignedTo,
          event: 'result',
          fromStatus: 'not_run',
          toStatus: result.status,
          at: caseExecutedAt,
        })
      }

      const snaps = stepsByCase[key].map((s, si) => {
        const snapId = createId()
        stepSnapshotRows.push({
          id: snapId,
          testRunCaseId: runCaseId,
          originalStepId: s.id,
          position: si + 1,
          action: s.action,
          expectedResult: s.expectedResult,
          createdAt: input.createdAt,
        })
        return snapId
      })

      // Step-level results for a couple of executed multi-step cases only —
      // enough to show the feature working without hand-authoring every
      // step of every case in every run.
      if (isExecuted && (key === 'multiRegionTax' || key === 'checkoutSavedCard') && snaps.length > 0) {
        snaps.forEach((snapId, si) => {
          const stepStatus: CaseResultStatus =
            result.status === 'fail' && si === snaps.length - 2 ? 'fail' : 'pass'
          stepResultRows.push({
            id: createId(),
            testRunCaseId: runCaseId,
            stepSnapshotId: snapId,
            status: stepStatus,
            executedBy: result.testedBy ?? def.assignedTo,
            executedAt: caseExecutedAt,
            createdAt: input.createdAt,
            updatedAt: caseExecutedAt,
          })
        })
      }

      if (result.status === 'fail' || result.status === 'blocked') {
        // Link a defect on the notable failures so Defects/"needs attention"
        // has something real to show.
        if (key === 'multiRegionTax' || key === 'expiredCard') {
          defectLinkRows.push({
            id: createId(),
            testRunCaseId: runCaseId,
            defectRef: key === 'multiRegionTax' ? 'JIRA-4471' : 'JIRA-4522',
            defectUrl: null,
            linkedBy: input.createdBy,
            linkedAt: executedAt,
          })
        }
      }
    })

    input.assignees.forEach((userId) => {
      runAssigneeRows.push({
        id: createId(),
        testRunId: runId,
        userId,
        assignedBy: input.createdBy,
        assignedAt: input.createdAt,
      })
    })

    return runId
  }

  // R1 — sealed, ~18 days ago: Full Regression, a few real failures.
  buildRun({
    runRef: 'RUN-0001',
    title: 'Full Regression — Sprint 40',
    planId: planIds.fullRegression,
    status: 'sealed',
    createdAt: daysAgo(18),
    sealedAt: daysAgo(17, 16),
    sealedBy: ids.users.noel,
    environment: 'QA',
    createdBy: ids.users.noel,
    assignees: [ids.users.noel, ids.users.devon, ids.users.elena],
    caseKeys: fullRegressionCaseKeys,
    executedDaysAfterCreate: 1,
    results: Object.fromEntries(
      fullRegressionCaseKeys.map((key): [string, RunResultDef] => {
        if (key === 'multiRegionTax') {
          return [key, { status: 'fail', testedBy: ids.users.tom, comment: 'Tax miscalculated for the 3rd-region warehouse item — used origin rate instead of destination rate.' }]
        }
        if (key === 'pwResetExpired') {
          return [key, { status: 'fail', testedBy: ids.users.elena, comment: 'Expired-link message not shown; reset form still submits successfully.' }]
        }
        if (key === 'searchAutocomplete') {
          return [key, { status: 'blocked', testedBy: ids.users.tom, comment: 'Recommendation service was down in this environment — could not verify.' }]
        }
        return [key, { status: 'pass', testedBy: caseDefByKey(key).assignedTo }]
      }),
    ),
  })

  // R2 — sealed, ~6 days ago: Full Regression again, improved pass rate
  // (multiRegionTax still failing — same real bug, not yet fixed).
  buildRun({
    runRef: 'RUN-0002',
    title: 'Full Regression — Sprint 42',
    planId: planIds.fullRegression,
    status: 'sealed',
    createdAt: daysAgo(6),
    sealedAt: daysAgo(5, 16),
    sealedBy: ids.users.noel,
    environment: 'QA',
    createdBy: ids.users.noel,
    assignees: [ids.users.noel, ids.users.devon, ids.users.elena],
    caseKeys: fullRegressionCaseKeys,
    executedDaysAfterCreate: 1,
    results: Object.fromEntries(
      fullRegressionCaseKeys.map((key): [string, RunResultDef] => {
        if (key === 'multiRegionTax') {
          return [key, { status: 'fail', testedBy: ids.users.tom, comment: 'Still reproduces — same origin-rate bug as Sprint 40, not yet fixed.' }]
        }
        return [key, { status: 'pass', testedBy: caseDefByKey(key).assignedTo }]
      }),
    ),
  })

  // R3 — active, in progress (~2 days ago): Critical Path, half executed.
  buildRun({
    runRef: 'RUN-0003',
    title: 'Critical Path — Release Candidate',
    planId: planIds.criticalPath,
    status: 'active',
    createdAt: daysAgo(2),
    environment: 'Staging',
    createdBy: ids.users.riley,
    assignees: [ids.users.riley, ids.users.owen],
    caseKeys: criticalPathCaseKeys,
    executedDaysAfterCreate: 0,
    results: {
      login: { status: 'pass', testedBy: ids.users.riley },
      lockout: { status: 'pass', testedBy: ids.users.devon },
      expiredCard: { status: 'fail', testedBy: ids.users.sam, comment: 'Expired card is accepted instead of blocked — regression from last release.' },
      // pwResetLink, checkoutSavedCard, multiRegionTax intentionally left
      // "not_run" (default) — this run is still in progress.
    },
  })

  // R4 — active, not started: Full Regression, freshly spawned today.
  buildRun({
    runRef: 'RUN-0004',
    title: 'Full Regression — Sprint 43',
    planId: planIds.fullRegression,
    status: 'active',
    createdAt: daysAgo(0),
    environment: 'QA',
    createdBy: ids.users.noel,
    assignees: [ids.users.noel, ids.users.devon],
    caseKeys: fullRegressionCaseKeys,
    results: {},
  })

  await db.insert(testRuns).values(runRows)
  await db.insert(testRunCases).values(runCaseRows)
  await recomputeLastResults(db, caseRows.map((c) => c.id).filter((id): id is string => Boolean(id)))
  if (stepSnapshotRows.length > 0) await db.insert(runCaseStepSnapshots).values(stepSnapshotRows)
  if (stepResultRows.length > 0) await db.insert(runStepResults).values(stepResultRows)
  if (defectLinkRows.length > 0) await db.insert(runDefectLinks).values(defectLinkRows)
  if (runAssigneeRows.length > 0) await db.insert(runAssignees).values(runAssigneeRows)
  if (runCaseEventRows.length > 0) await db.insert(runCaseEvents).values(runCaseEventRows)

  // Sample scheduled run (mvp-completion task-02) — due tomorrow so the panel
  // demos a persisted schedule without auto-firing on every Plans load.
  await db.insert(scheduledRuns).values({
    id: createId(),
    projectId,
    testPlanId: planIds.criticalPath,
    name: 'Critical Path — daily smoke',
    cadence: 'daily',
    nextFireAt: daysAgo(-1),
    defaultAssignee: ids.users.noel,
    active: true,
    spawnedRunIds: [],
    createdBy: ids.users.noel,
  })
}

/** Ref-counter seed rows for the demo project — next case/run/plan number after everything above. */
export function demoProjectRefCounterRows(): Array<{
  projectId: string
  entityType: 'case' | 'run' | 'plan' | 'requirement' | 'defect'
  nextValue: number
}> {
  return [
    { projectId: ids.projects.demo, entityType: 'case', nextValue: 1015 },
    { projectId: ids.projects.demo, entityType: 'run', nextValue: 5 },
    { projectId: ids.projects.demo, entityType: 'plan', nextValue: 3 },
    // 4 requirements (REQ-1..4) + 3 defects (DEF-1..3) seeded by
    // requirements-defects-seed.ts's insertRequirementsDefectsSeed().
    { projectId: ids.projects.demo, entityType: 'requirement', nextValue: 5 },
    { projectId: ids.projects.demo, entityType: 'defect', nextValue: 4 },
  ]
}

/**
 * BUG-213: set the Demo Project's five ref counters to the seed's values, as the full seed does (upsert). A project
 * reset deletes them, and a missing counter starts at 1, so the next run would reuse RUN-0001 (DUPLICATE_RUN_REF).
 */
export async function upsertDemoProjectRefCounters(db: MySql2Database<typeof schema>): Promise<void> {
  for (const row of demoProjectRefCounterRows()) {
    await db.execute(sql`
      INSERT INTO ref_counters (project_id, entity_type, next_value)
      VALUES (${row.projectId}, ${row.entityType}, ${row.nextValue})
      ON DUPLICATE KEY UPDATE next_value = ${row.nextValue}
    `)
  }
}
