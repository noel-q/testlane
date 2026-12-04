/**
 * Every API route, with how it is scoped to an organisation (WI-128, cross-org regression spec over HTTP).
 *
 * Written by hand: each entry needs a path builder, the smallest body that gets past validation to the
 * scope check, and a reason, none of which a generator can infer. `services/cross-org.http.spec.ts` calls
 * every `org` route as org A's users with org B's ids (refused), every `orgwide` GET (none of B's rows),
 * every `self` GET (the caller's own data), and fails when a route on disk or in
 * `scripts/api-endpoint-purposes.json` has no entry here, or an entry names a route that is gone.
 *
 * A new route needs an entry. Classes:
 * - `org`: takes an org-scoped id (project, run, case, user, role, key, field, job, org...) in the path, query
 *   or body; built from org B's ids and expected refused (401, 403 or 404, or `refusedAs`).
 * - `orgwide`: takes no org-scoped id; the caller's org is implied. GETs are called and must hold none of B's
 *   ids; writes are not called (each has a reason).
 * - `self`: acts only on the caller. GETs return the caller's own data; writes that take an id are called with
 *   B's and must be refused; the rest have a reason.
 * - `public`, `scheduler`, `auth`: unauthenticated, shared-secret or NextAuth routes; never called.
 * - `excluded`: never called (they clear real data).
 * - `my-role`: `GET /api/projects/[projectId]/my-role` answers 200 with role, level, permissions and
 *   runPolicies null for another org's project (BUG-368's fix).
 */

export type RouteClass = 'org' | 'orgwide' | 'self' | 'public' | 'scheduler' | 'auth' | 'excluded' | 'my-role'

/** Org B's fixture ids (and org A's Demo Project, for the few bodies that need a second project). */
export interface CrossOrgIds {
  orgB: string
  adminB: string
  editorB: string
  projectB: string
  slugB: string
  nameB: string
  /** A spare B project with a slug no other org has (bulk invite looks projects up by key). */
  projectB2: string
  slugB2: string
  folderB: string
  caseB: string
  caseKeyB: string
  attachmentB: string
  planB: string
  runB: string
  runCaseB: string
  /** A second B run marked automated (pin, ingest, automation routes). */
  runAutoB: string
  defectB: string
  apiKeyB: string
  fieldB: string
  /** A custom (not built-in) role in B. */
  roleB: string
  roleNameB: string
  requirementB: string
  milestoneB: string
  /** A finished milestone report (PRJA-4345) whose file has expired, written straight to the database. */
  milestoneReportB: string
  filterB: string
  scheduleB: string
  shareB: string
  /** A shared saved report (N-WI-9); `reportB` is an import report. */
  savedReportB: string
  presetB: string
  /** An export artifact B's Administrator made over HTTP (kept in the server's memory). */
  artifactB: string
  commentB: string
  linkB: string
  stepSnapshotB: string
  jobB: string
  reportB: string
  /** An import session B's Administrator opened over HTTP (kept in the server's memory). */
  sessionB: string
  notificationB: string
  /** N-WI-22: a support ticket B's Editor reported, and a link on it. */
  supportTicketB: string
  supportLinkB: string
  jiraB: string
  templateKeyB: string
  templateSubjectB: string
  /** The fixture case's first version number (the case was edited once). */
  versionNoB: number
  projectA: string
  /** Unique per run, for names a write would create. */
  stamp: string
}

export interface RouteRequest {
  /** Path and query, starting with /api. */
  path: string
  /** JSON body. */
  body?: unknown
  /** A non-JSON body. */
  raw?: { text: string; contentType: string }
}

export interface RouteEntry {
  /** `METHOD /api/path`, as in scripts/api-endpoint-purposes.json. */
  key: string
  cls: RouteClass
  /** The request to send; absent means the route is never called (then `reason` says why). */
  req?: (ids: CrossOrgIds) => RouteRequest
  reason?: string
  /** Browser session only (`requireCookieSession`): an API token gets 403 SESSION_REQUIRED. */
  sessionOnly?: boolean
  /** B's control answers this past the scope check, not 2xx (no external service or data B lacks). */
  controlExpect?: { status: number; code?: string }
  /** The control runs as B's Super Admin (Super Admin-only routes). */
  controlAsSuperAdmin?: boolean
  /** An `orgwide` GET's control must show this B id. */
  bShows?: (ids: CrossOrgIds) => string
  /** A refusal that is the scope check but not 401/403/404. */
  refusedAs?: { status: number; code: string }
  /** A's callers must get exactly this code. */
  attackCode?: string
  /** Flag-gated here; the refusal is proved in that task. */
  provedIn?: string
  /** A gap the spec found (file:line and finding); the route is reported, not failed. */
  knownGap?: string
  /**
   * An `org` route with no B id to pass (it acts on the caller's own org); the call may succeed, but must
   * hold none of B's data, and B's fingerprint must not move.
   */
  noBId?: string
  /**
   * A Super Admin may do this to any org by design: their calls are not expected to be refused (and a write
   * isn't sent as one at all).
   */
  superAdminAnyOrg?: string
  /**
   * Readable only by the user who made it, not by the whole org: a Super Admin switched into B gets this
   * answer on B's id, not 2xx.
   */
  ownerOnly?: { status: number; code: string; reason: string }
  /** A custom refusal check: null when refused, else what is wrong. */
  attackCheck?: (status: number, json: unknown) => string | null
}

const P = (ids: CrossOrgIds) => `/api/projects/${ids.projectB}`

const SUPPORT_ANY_ORG = "Super Admins count as support (Noel, 2026-11-25), and support works every org's tickets (N-WI-22, call 1)"
const R = (ids: CrossOrgIds) => `/api/runs/${ids.runB}`
const RC = (ids: CrossOrgIds) => `/api/runs/${ids.runB}/cases/${ids.runCaseB}`
const JUNIT = '<?xml version="1.0"?><testsuite name="spec"><testcase classname="spec" name="t1"/></testsuite>'
const TESTINY = { address: 'testiny.invalid', apiKey: 'spec-key', testinyProjectId: 1 }
const JIRA_NOT_CONFIGURED = { status: 404, code: 'JIRA_NOT_CONFIGURED' }

export const CROSS_ORG_ROUTES: RouteEntry[] = [
  // ── Admin › API keys ─────────────────────────────────────────────────────
  { key: 'GET /api/admin/api-keys', cls: 'orgwide', sessionOnly: true, req: () => ({ path: '/api/admin/api-keys' }), bShows: (i) => i.apiKeyB },
  { key: 'POST /api/admin/api-keys', cls: 'org', sessionOnly: true, req: (i) => ({ path: '/api/admin/api-keys', body: { name: `Spec cross ${i.stamp}`, userId: i.editorB } }) },
  { key: 'POST /api/admin/api-keys/[keyId]/revoke', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/admin/api-keys/${i.apiKeyB}/revoke` }) },

  // ── Admin › Audit Trail (projectId is only a filter on the caller's org) ─
  { key: 'GET /api/admin/audit', cls: 'orgwide', req: (i) => ({ path: `/api/admin/audit?projectId=${i.projectB}` }), reason: "Called with B's project as the filter: it filters the caller's own org's trail" },
  { key: 'GET /api/admin/audit/actors', cls: 'orgwide', req: () => ({ path: '/api/admin/audit/actors' }), bShows: (i) => i.adminB },
  { key: 'GET /api/admin/audit/export', cls: 'orgwide', req: (i) => ({ path: `/api/admin/audit/export?projectId=${i.projectB}` }), reason: "Called with B's project as the filter" },

  // ── Admin › Automation (Super Admin only) ────────────────────────────────
  { key: 'GET /api/admin/automation', cls: 'orgwide', req: () => ({ path: '/api/admin/automation' }), controlAsSuperAdmin: true },
  { key: 'PATCH /api/admin/automation/fields', cls: 'orgwide', sessionOnly: true, reason: "Renames the caller's own org's automation fields; takes no id" },
  { key: 'PATCH /api/admin/automation/settings', cls: 'orgwide', sessionOnly: true, reason: "Changes the caller's own org's retention; takes no id" },
  { key: 'PATCH /api/admin/automation/sources', cls: 'org', sessionOnly: true, req: (i) => ({ path: '/api/admin/automation/sources', body: { projectId: i.projectB, name: 'ci' } }) },

  // ── Admin › Jobs, mail, templates ────────────────────────────────────────
  { key: 'GET /api/admin/bulk-jobs', cls: 'org', req: (i) => ({ path: `/api/admin/bulk-jobs?projectId=${i.projectB}` }) },
  { key: 'GET /api/admin/email-replies', cls: 'orgwide', req: () => ({ path: '/api/admin/email-replies' }) },
  { key: 'GET /api/admin/email-template-overrides', cls: 'orgwide', req: () => ({ path: '/api/admin/email-template-overrides' }), bShows: (i) => i.templateSubjectB },
  // N-WI-12 (Help page): Help is platform-wide by design (the same content for every org, no org column), so these
  // carry no org data at all; not a cross-org leak.
  { key: 'GET /api/admin/help/sync', cls: 'orgwide', req: () => ({ path: '/api/admin/help/sync' }), controlAsSuperAdmin: true, reason: 'Super Admin only; the platform-wide Help sync log, which belongs to no org' },
  { key: 'POST /api/admin/help/sync', cls: 'orgwide', sessionOnly: true, reason: 'Super Admin only; syncs the platform-wide Help from BookStack (an outside service); takes no id' },
  { key: 'PATCH /api/admin/email-template-overrides', cls: 'orgwide', sessionOnly: true, reason: "Saves the caller's own org's template; the template key is not an org id" },
  { key: 'GET /api/admin/email-template-overrides/[templateKey]', cls: 'orgwide', req: (i) => ({ path: `/api/admin/email-template-overrides/${i.templateKeyB}` }), bShows: (i) => i.templateSubjectB, reason: "Called with the key B has overridden: A must not see B's subject" },
  {
    key: 'DELETE /api/admin/email-template-overrides/[templateKey]', cls: 'org', sessionOnly: true,
    req: (i) => ({ path: `/api/admin/email-template-overrides/${i.templateKeyB}` }),
    noBId: "The template key is the same in every org: deleting it as A acts on A's own override; B's override must stay (fingerprint)",
  },
  { key: 'GET /api/admin/email-template-overrides/defaults', cls: 'orgwide', req: () => ({ path: '/api/admin/email-template-overrides/defaults' }) },
  { key: 'GET /api/admin/email/queue', cls: 'orgwide', req: () => ({ path: '/api/admin/email/queue' }) },
  { key: 'POST /api/admin/email/queue', cls: 'orgwide', reason: 'Sends queued mail (for every org, see the QA report); takes no id' },
  {
    key: 'GET /api/admin/email/test', cls: 'org', req: () => ({ path: '/api/admin/email/test' }),
    noBId: "Reads the caller's own org's SMTP settings (no id to pass): A must not see B's host",
  },
  { key: 'POST /api/admin/email/test', cls: 'org', sessionOnly: true, req: () => ({ path: '/api/admin/email/test', body: { to: 'spec-cross-org@example.test' } }), reason: "Super Admin only; acts on the caller's own org's SMTP settings" },
  { key: 'GET /api/admin/import-history', cls: 'orgwide', req: () => ({ path: '/api/admin/import-history' }), bShows: (i) => i.reportB },
  { key: 'GET /api/admin/import-history/[reportId]/report', cls: 'org', req: (i) => ({ path: `/api/admin/import-history/${i.reportB}/report` }) },

  // ── Admin › Jira ─────────────────────────────────────────────────────────
  { key: 'GET /api/admin/integrations/jira', cls: 'orgwide', req: () => ({ path: '/api/admin/integrations/jira' }) },
  { key: 'GET /api/admin/jira-integration', cls: 'orgwide', req: () => ({ path: '/api/admin/jira-integration' }) },
  {
    key: 'PUT /api/admin/jira-integration', cls: 'org',
    req: (i) => ({
      path: '/api/admin/jira-integration',
      body: { id: i.jiraB, name: 'Hijacked', active: false, readOnly: true, jiraSiteUrl: 'https://spec-b.example.invalid', authMethod: 'api_token', projectScopes: [] },
    }),
  },
  { key: 'DELETE /api/admin/jira-integration', cls: 'org', req: (i) => ({ path: `/api/admin/jira-integration?id=${i.jiraB}` }) },
  {
    key: 'POST /api/admin/jira-integration/test', cls: 'org',
    req: (i) => ({ path: '/api/admin/jira-integration/test', body: { integrationId: i.jiraB, authMethod: 'api_token', jiraSiteUrl: 'https://spec-b.example.invalid' } }),
  },

  // ── Admin › Mail settings, organisations ─────────────────────────────────
  { key: 'GET /api/admin/mail-settings', cls: 'orgwide', req: () => ({ path: '/api/admin/mail-settings' }), bShows: () => 'b.smtp.test' },
  { key: 'PATCH /api/admin/mail-settings', cls: 'orgwide', sessionOnly: true, reason: "Super Admin only; saves the caller's own org's SMTP settings; takes no id" },
  { key: 'GET /api/admin/organisations', cls: 'orgwide', req: () => ({ path: '/api/admin/organisations' }), bShows: (i) => i.orgB },
  { key: 'POST /api/admin/organisations', cls: 'orgwide', sessionOnly: true, reason: 'Super Admin only; creates an organisation; takes no id' },
  {
    key: 'PATCH /api/admin/organisations/[orgId]', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/admin/organisations/${i.orgB}`, body: { name: 'Hijacked' } }),
    superAdminAnyOrg: 'A Super Admin edits any organisation (WI-109); never sent as one, it would rename the org',
  },
  {
    key: 'PATCH /api/admin/organisations/[orgId]/pdf-row-cap', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/admin/organisations/${i.orgB}/pdf-row-cap`, body: { pdfRowCap: 3000 } }),
    superAdminAnyOrg: 'A Super Admin sets any organisation’s PDF export row limit (WI-219); never sent as one, it would change the org',
  },

  // ── Admin › Projects, provisioning, reset ────────────────────────────────
  { key: 'GET /api/admin/project-delete', cls: 'orgwide', req: () => ({ path: '/api/admin/project-delete' }) },
  { key: 'GET /api/admin/projects/archived', cls: 'orgwide', sessionOnly: true, req: () => ({ path: '/api/admin/projects/archived' }), reason: "Each org's archived projects; the lifecycle block proves it with archived projects on both sides (task-03)" },
  { key: 'GET /api/admin/provisioning/status', cls: 'orgwide', req: () => ({ path: '/api/admin/provisioning/status' }) },
  { key: 'POST /api/admin/provisioning/test', cls: 'orgwide', reason: 'Publishes a test message to the provisioning queue; takes no id' },
  { key: 'GET /api/admin/reset', cls: 'orgwide', req: () => ({ path: '/api/admin/reset' }) },
  { key: 'POST /api/admin/reset', cls: 'excluded', reason: 'Full workspace reset: wipes and reseeds; takes no other org id' },
  { key: 'GET /api/admin/reset/preview', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/admin/reset/preview?scope=project&projectId=${i.projectB}` }) },
  {
    key: 'POST /api/admin/reset/project/[projectId]', cls: 'org', sessionOnly: true,
    // All-zero counts never match B's project, so even a broken org check would stop at 409 before deleting.
    req: (i) => ({ path: `/api/admin/reset/project/${i.projectB}`, body: { confirmedCounts: { projects: 0, testCases: 0, testRuns: 0, testPlans: 0, folders: 0, users: 0 } } }),
  },
  { key: 'POST /api/admin/reset/test-data', cls: 'excluded', reason: "Clears the caller's org's test content; takes no other org id" },

  // ── Admin › Roles ────────────────────────────────────────────────────────
  { key: 'GET /api/admin/roles', cls: 'orgwide', req: () => ({ path: '/api/admin/roles' }), bShows: (i) => i.roleB },
  { key: 'POST /api/admin/roles', cls: 'orgwide', sessionOnly: true, reason: "Creates a role in the caller's own org; takes no id" },
  { key: 'PATCH /api/admin/roles/[roleId]', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/admin/roles/${i.roleB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/admin/roles/[roleId]', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/admin/roles/${i.roleB}` }) },
  { key: 'POST /api/admin/users/print', cls: 'orgwide', sessionOnly: true, reason: "Renders only the rows it is sent, headed with the caller's own org (WI-219); reads no user data, takes no id" },

  // ── Attachments ──────────────────────────────────────────────────────────
  { key: 'GET /api/attachments/[attachmentId]/content', cls: 'org', req: (i) => ({ path: `/api/attachments/${i.attachmentB}/content` }) },

  // ── Auth (unauthenticated) ───────────────────────────────────────────────
  { key: 'GET /api/auth/[...nextauth]', cls: 'auth', reason: 'NextAuth: sessions, CSRF and providers; the spec signs in through it' },
  { key: 'POST /api/auth/[...nextauth]', cls: 'auth', reason: 'NextAuth: sign-in and sign-out; the spec signs in through it' },
  { key: 'GET /api/auth/cas/config', cls: 'public', reason: 'Unauthenticated CAS configuration; no org data' },
  { key: 'POST /api/auth/confirm-email', cls: 'auth', reason: 'Unauthenticated, by emailed token; takes no org id' },
  { key: 'POST /api/auth/forgot-password', cls: 'auth', reason: 'Unauthenticated, by email address; always 200' },
  { key: 'POST /api/auth/invite-details', cls: 'auth', reason: 'Unauthenticated, by invite token; takes no org id' },
  { key: 'POST /api/auth/login-probe', cls: 'auth', reason: 'Unauthenticated sign-in probe; a wrong password counts towards the lockout' },
  { key: 'POST /api/auth/reset-password', cls: 'auth', reason: 'Unauthenticated, by emailed token; takes no org id' },

  // ── Bulk jobs ────────────────────────────────────────────────────────────
  { key: 'GET /api/bulk-jobs', cls: 'self', req: () => ({ path: '/api/bulk-jobs' }) },
  {
    key: 'GET /api/bulk-jobs/[jobId]', cls: 'org', req: (i) => ({ path: `/api/bulk-jobs/${i.jobB}` }),
    ownerOnly: { status: 404, code: 'JOB_NOT_FOUND', reason: 'Only the user who started a job reads it (BulkJobService.ts getBulkJob)' },
  },
  { key: 'GET /api/bulk-jobs/active', cls: 'self', req: () => ({ path: '/api/bulk-jobs/active?jobType=import' }) },
  { key: 'POST /api/bulk-jobs/drain', cls: 'scheduler', reason: 'Shared secret (BULK_JOB_DRAIN_TOKEN); runs queued jobs' },

  // ── Custom fields (org level) ────────────────────────────────────────────
  { key: 'GET /api/custom-fields', cls: 'orgwide', req: () => ({ path: '/api/custom-fields' }), bShows: (i) => i.fieldB },
  { key: 'POST /api/custom-fields', cls: 'org', req: (i) => ({ path: '/api/custom-fields', body: { name: `Spec cross ${i.stamp}`, type: 'Text', projectIds: [i.projectB] } }) },
  { key: 'PATCH /api/custom-fields/[fieldId]', cls: 'org', req: (i) => ({ path: `/api/custom-fields/${i.fieldB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/custom-fields/[fieldId]', cls: 'org', req: (i) => ({ path: `/api/custom-fields/${i.fieldB}` }) },
  { key: 'POST /api/custom-fields/[fieldId]/assignments', cls: 'org', req: (i) => ({ path: `/api/custom-fields/${i.fieldB}/assignments`, body: { projectIds: [] } }) },
  { key: 'GET /api/custom-fields/[fieldId]/impact', cls: 'org', req: (i) => ({ path: `/api/custom-fields/${i.fieldB}/impact` }) },

  // ── Health, scheduled and shared-secret routes ───────────────────────────
  { key: 'GET /api/health', cls: 'public', reason: 'Unauthenticated health check; no org data' },
  // ── Help (N-WI-12): platform-wide by design, the same pages for every org; no org data, not a cross-org leak ──
  { key: 'GET /api/help/pages', cls: 'orgwide', req: () => ({ path: '/api/help/pages?q=testlane' }), reason: 'Platform-wide Help pages (no org column); any signed-in user' },
  { key: 'GET /api/help/pages/[slug]', cls: 'orgwide', req: () => ({ path: '/api/help/pages/spec-no-such-help-page' }), controlExpect: { status: 404, code: 'HELP_PAGE_NOT_FOUND' }, reason: 'Platform-wide Help page by slug (not an org id)' },
  { key: 'GET /api/help/assets/[assetId]', cls: 'orgwide', req: () => ({ path: '/api/help/assets/01SPEC0000000000000000HELP' }), controlExpect: { status: 404, code: 'HELP_ASSET_NOT_FOUND' }, reason: 'Platform-wide Help image or video by id (not an org id)' },
  { key: 'POST /api/import-reports/cleanup', cls: 'scheduler', reason: 'Shared secret (IMPORT_REPORT_CLEANUP_TOKEN); deletes old reports' },
  { key: 'POST /api/mail/drain', cls: 'scheduler', reason: 'Shared secret (MAIL_DRAIN_TOKEN); sends queued mail' },
  { key: 'POST /api/mail/scan-bounces', cls: 'scheduler', reason: 'Shared secret (MAIL_BOUNCE_SCAN_TOKEN); reads the IMAP inbox' },
  { key: 'POST /api/mail/scan-defects', cls: 'scheduler', reason: 'Shared secret (MAIL_DEFECT_SCAN_TOKEN); reads the IMAP inbox' },
  { key: 'POST /api/mail/scan-password-expiry', cls: 'scheduler', reason: 'Shared secret (MAIL_DRAIN_TOKEN); queues warning mail' },
  { key: 'POST /api/mail/scan-replies', cls: 'scheduler', reason: 'Shared secret (MAIL_REPLY_SCAN_TOKEN); reads the IMAP inbox' },
  { key: 'POST /api/scheduler/tick', cls: 'scheduler', reason: 'Shared secret (SCHEDULER_TICK_TOKEN); runs every due job' },
  { key: 'GET /api/share/reports/[token]', cls: 'public', reason: 'Unauthenticated public report by share token; the token is not an org id' },

  // ── Me ───────────────────────────────────────────────────────────────────
  { key: 'GET /api/me', cls: 'self', req: () => ({ path: '/api/me' }) },
  { key: 'GET /api/me/api-keys', cls: 'self', sessionOnly: true, req: () => ({ path: '/api/me/api-keys' }) },
  {
    key: 'POST /api/me/api-keys', cls: 'self', sessionOnly: true,
    req: (i) => ({ path: '/api/me/api-keys', body: { name: `Spec cross ${i.stamp}`, projectIds: [i.projectB] } }),
    refusedAs: { status: 400, code: 'API_KEY_PROJECT_NOT_ACCESSIBLE' },
  },
  { key: 'POST /api/me/api-keys/[keyId]/revoke', cls: 'self', sessionOnly: true, req: (i) => ({ path: `/api/me/api-keys/${i.apiKeyB}/revoke` }) },
  { key: 'GET /api/me/audit', cls: 'self', req: () => ({ path: '/api/me/audit' }) },
  { key: 'GET /api/me/audit/export', cls: 'self', req: () => ({ path: '/api/me/audit/export' }) },
  { key: 'PUT /api/me/org', cls: 'self', sessionOnly: true, req: (i) => ({ path: '/api/me/org', body: { orgId: i.orgB } }) },
  { key: 'GET /api/me/sign-ins', cls: 'self', req: () => ({ path: '/api/me/sign-ins' }) },

  // ── Support tickets (N-WI-22) ────────────────────────────────────────────
  // Org A's Administrator has no support flag: B's ticket is 404 to them (never 403). Support staff work every org's
  // tickets by design (call 1), and an active Super Admin always counts as support (Noel, 2026-11-25).
  {
    key: 'GET /api/support/tickets', cls: 'orgwide', sessionOnly: true, req: () => ({ path: '/api/support/tickets?scope=org' }), bShows: (i) => i.supportTicketB,
    reason: "An org Administrator's `scope=org` lists their effective org's tickets only",
  },
  { key: 'POST /api/support/tickets', cls: 'orgwide', sessionOnly: true, reason: "Creates a ticket for the caller, in the caller's effective org" },
  { key: 'GET /api/support/tickets/[ticketId]', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}` }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'PATCH /api/support/tickets/[ticketId]', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}`, body: { tags: ['hijacked'] } }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/replies', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/replies`, body: { body: 'Hijacked', visibility: 'public' } }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/transition', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/transition`, body: { to: 'cancelled' } }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/confirm', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/confirm` }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/reopen', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/reopen`, body: {} }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/assign', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/assign`, body: { assigneeUserId: null } }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/links', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/links`, body: { kind: 'jira', targetType: 'jira_issue', targetKey: 'SPEC-1' } }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'DELETE /api/support/tickets/[ticketId]/links/[linkId]', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/links/${i.supportLinkB}` }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/rca', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/rca`, body: { body: 'Hijacked' } }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  { key: 'POST /api/support/tickets/[ticketId]/rca/[eventId]/approve', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/support/tickets/${i.supportTicketB}/rca/${i.supportLinkB}/approve` }), superAdminAnyOrg: SUPPORT_ANY_ORG },
  {
    key: 'GET /api/support/staff', cls: 'orgwide', sessionOnly: true, req: () => ({ path: '/api/support/staff' }), controlAsSuperAdmin: true,
    reason: 'Platform-wide support staff list (support works every org); 403 SUPPORT_STAFF_REQUIRED to anyone not support',
  },

  // ── Notifications ────────────────────────────────────────────────────────
  { key: 'GET /api/notifications', cls: 'self', req: () => ({ path: '/api/notifications' }) },
  { key: 'POST /api/notifications/[notificationId]/read', cls: 'self', req: (i) => ({ path: `/api/notifications/${i.notificationB}/read` }) },
  { key: 'POST /api/notifications/read-all', cls: 'self', req: () => ({ path: '/api/notifications/read-all' }), noBId: "Marks the caller's own notifications read; B's must stay unread (fingerprint)" },

  // ── Projects ─────────────────────────────────────────────────────────────
  { key: 'GET /api/projects', cls: 'orgwide', req: () => ({ path: '/api/projects' }), bShows: (i) => i.projectB },
  { key: 'POST /api/projects', cls: 'org', req: (i) => ({ path: '/api/projects', body: { orgId: i.orgB, slug: `xorg-${i.stamp}`, name: 'Spec cross-org project' } }) },
  { key: 'PATCH /api/projects/[projectId]', cls: 'org', req: (i) => ({ path: P(i), body: { slug: i.slugB, name: 'Hijacked' } }) },
  {
    key: 'DELETE /api/projects/[projectId]', cls: 'org', sessionOnly: true, provedIn: 'task-03',
    // Never the real key: a broken org check stops at 400 CONFIRM_KEY_MISMATCH, before any delete.
    req: (i) => ({ path: P(i), body: { confirmKey: `wrong-${i.stamp}` } }),
  },
  { key: 'POST /api/projects/[projectId]/archive', cls: 'org', sessionOnly: true, req: (i) => ({ path: `${P(i)}/archive` }) },
  { key: 'POST /api/projects/[projectId]/restore', cls: 'org', sessionOnly: true, req: (i) => ({ path: `${P(i)}/restore` }) },

  // ── Project › Attachments ────────────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/attachments', cls: 'org', req: (i) => ({ path: `${P(i)}/attachments?entityType=test_case&entityId=${i.caseB}` }) },
  {
    key: 'POST /api/projects/[projectId]/attachments', cls: 'org',
    req: (i) => ({ path: `${P(i)}/attachments`, body: { entityType: 'test_case', entityId: i.caseB, filename: 'spec.txt', contentType: 'text/plain', contentBase64: 'aGk=' } }),
  },
  { key: 'GET /api/projects/[projectId]/attachments/[attachmentId]', cls: 'org', req: (i) => ({ path: `${P(i)}/attachments/${i.attachmentB}` }) },
  { key: 'DELETE /api/projects/[projectId]/attachments/[attachmentId]', cls: 'org', req: (i) => ({ path: `${P(i)}/attachments/${i.attachmentB}` }) },
  {
    key: 'POST /api/projects/[projectId]/attachments/uploads', cls: 'org',
    req: (i) => ({ path: `${P(i)}/attachments/uploads`, body: { entityType: 'test_case', entityId: i.caseB, filename: 'spec.txt', contentType: 'text/plain', sizeBytes: 2 } }),
  },

  // ── Project › Audit ──────────────────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/audit', cls: 'org', req: (i) => ({ path: `${P(i)}/audit` }) },
  { key: 'GET /api/projects/[projectId]/audit/actors', cls: 'org', req: (i) => ({ path: `${P(i)}/audit/actors` }) },
  { key: 'GET /api/projects/[projectId]/audit/export', cls: 'org', req: (i) => ({ path: `${P(i)}/audit/export` }) },

  // ── Project › Automation ─────────────────────────────────────────────────
  { key: 'POST /api/projects/[projectId]/automation/results', cls: 'org', req: (i) => ({ path: `${P(i)}/automation/results?source=ci`, raw: { text: JUNIT, contentType: 'application/xml' } }) },
  { key: 'POST /api/projects/[projectId]/automation/runs/complete', cls: 'org', req: (i) => ({ path: `${P(i)}/automation/runs/complete`, body: { runIds: [i.runAutoB] } }) },
  { key: 'GET /api/projects/[projectId]/automation/sources', cls: 'org', req: (i) => ({ path: `${P(i)}/automation/sources` }) },

  // ── Project › Cases ──────────────────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/case-versions', cls: 'org', req: (i) => ({ path: `${P(i)}/case-versions` }) },
  { key: 'GET /api/projects/[projectId]/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/cases` }) },
  { key: 'POST /api/projects/[projectId]/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/cases`, body: { title: 'Spec cross-org case' } }) },
  { key: 'GET /api/projects/[projectId]/cases/[caseId]', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}` }) },
  { key: 'PATCH /api/projects/[projectId]/cases/[caseId]', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}`, body: { title: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/cases/[caseId]', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}` }) },
  { key: 'POST /api/projects/[projectId]/cases/[caseId]/comments', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/comments`, body: { body: 'Hijacked' } }) },
  { key: 'GET /api/projects/[projectId]/cases/[caseId]/custom-field-values', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/custom-field-values` }) },
  { key: 'PATCH /api/projects/[projectId]/cases/[caseId]/custom-field-values', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/custom-field-values`, body: { values: {} } }) },
  { key: 'POST /api/projects/[projectId]/cases/[caseId]/defects', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/defects`, body: { defectId: i.defectB } }) },
  { key: 'DELETE /api/projects/[projectId]/cases/[caseId]/defects', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/defects`, body: { defectId: i.defectB } }) },
  { key: 'POST /api/projects/[projectId]/cases/[caseId]/move', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/move`, body: { targetProjectId: i.projectA } }) },
  { key: 'POST /api/projects/[projectId]/cases/[caseId]/requirements', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/requirements`, body: { requirementId: i.requirementB } }) },
  { key: 'DELETE /api/projects/[projectId]/cases/[caseId]/requirements', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/requirements`, body: { requirementId: i.requirementB } }) },
  { key: 'POST /api/projects/[projectId]/cases/[caseId]/restore', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/restore` }) },
  { key: 'GET /api/projects/[projectId]/cases/[caseId]/versions', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/versions` }) },
  { key: 'POST /api/projects/[projectId]/cases/[caseId]/versions/[versionNo]/restore', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/${i.caseB}/versions/${i.versionNoB}/restore` }) },
  { key: 'PATCH /api/projects/[projectId]/cases/bulk', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/bulk`, body: { action: 'archive', caseIds: [i.caseB] } }) },
  { key: 'POST /api/projects/[projectId]/cases/bulk/preview', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/bulk/preview`, body: { action: 'archive', caseIds: [i.caseB] } }) },
  { key: 'POST /api/projects/[projectId]/cases/custom-field-values', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/custom-field-values`, body: { caseIds: [i.caseB] } }) },
  { key: 'GET /api/projects/[projectId]/cases/export', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/export` }) },
  { key: 'POST /api/projects/[projectId]/cases/import', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import`, body: { rows: [{ title: 'Spec cross-org import' }] } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/batch', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/batch`, body: { importId: i.sessionB, batchIndex: 0, rows: [{ title: 'Spec cross-org import' }] } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/chunks', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/chunks`, body: { jobId: i.jobB, chunkIndex: 0, rows: [{ title: 'Spec cross-org import' }] } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/field-matches', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/field-matches`, body: { headers: ['Priority'] } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/finalise', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/finalise`, body: { importId: i.sessionB } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/job', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/job`, body: { importId: i.sessionB, totalRows: 1, estimatedBatches: 1 } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/ready', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/ready`, body: { jobId: i.jobB } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/rollback', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/rollback`, body: { importId: i.sessionB, scope: 'cases' } }) },
  { key: 'POST /api/projects/[projectId]/cases/import/session', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/import/session`, body: {} }) },
  { key: 'GET /api/projects/[projectId]/cases/picker', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/picker?folderId=${i.folderB}` }) },
  { key: 'GET /api/projects/[projectId]/cases/picker/counts', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/picker/counts` }) },
  { key: 'POST /api/projects/[projectId]/cases/picker/by-ids', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/picker/by-ids`, body: { ids: [i.caseB] } }) },
  { key: 'PATCH /api/projects/[projectId]/cases/reorder', cls: 'org', req: (i) => ({ path: `${P(i)}/cases/reorder`, body: { movedCaseIds: [i.caseB] } }) },
  { key: 'POST /api/projects/[projectId]/clone', cls: 'org', req: (i) => ({ path: `${P(i)}/clone`, body: {} }) },

  // ── Project › Custom fields, dashboard ───────────────────────────────────
  { key: 'GET /api/projects/[projectId]/custom-fields', cls: 'org', req: (i) => ({ path: `${P(i)}/custom-fields` }) },
  { key: 'POST /api/projects/[projectId]/custom-fields/active', cls: 'org', req: (i) => ({ path: `${P(i)}/custom-fields/active`, body: { fieldIds: [i.fieldB] } }) },
  { key: 'GET /api/projects/[projectId]/dashboard', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard` }) },
  { key: 'GET /api/projects/[projectId]/dashboard/results-over-time', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard/results-over-time?start=2026-01-01T00:00:00Z&end=2026-12-31T00:00:00Z&buckets=5` }) },
  { key: 'GET /api/projects/[projectId]/dashboard-layout', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard-layout` }) },
  { key: 'PUT /api/projects/[projectId]/dashboard-layout', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard-layout`, body: { order: ['summary'] } }) },
  { key: 'GET /api/projects/[projectId]/dashboard-layout-presets', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard-layout-presets` }) },
  { key: 'POST /api/projects/[projectId]/dashboard-layout-presets', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard-layout-presets`, body: { name: 'Hijacked', order: ['summary'] } }) },
  { key: 'PATCH /api/projects/[projectId]/dashboard-layout-presets/[presetId]', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard-layout-presets/${i.presetB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/dashboard-layout-presets/[presetId]', cls: 'org', req: (i) => ({ path: `${P(i)}/dashboard-layout-presets/${i.presetB}` }) },

  // ── Project › Defects, exports ───────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/defects', cls: 'org', req: (i) => ({ path: `${P(i)}/defects` }) },
  { key: 'PATCH /api/projects/[projectId]/defects/[defectId]', cls: 'org', req: (i) => ({ path: `${P(i)}/defects/${i.defectB}`, body: { status: 'open' } }) },
  { key: 'GET /api/projects/[projectId]/defects/[defectId]/link-targets', cls: 'org', req: (i) => ({ path: `${P(i)}/defects/${i.defectB}/link-targets` }) },
  { key: 'POST /api/projects/[projectId]/exports', cls: 'org', req: (i) => ({ path: `${P(i)}/exports`, body: { entry: 'dashboard', format: 'csv', sections: ['summary'], scopeLabel: 'All', fileStem: 'spec' } }) },
  { key: 'GET /api/projects/[projectId]/exports/[artifactId]', cls: 'org', req: (i) => ({ path: `${P(i)}/exports/${i.artifactB}` }) },

  // ── Project › Folders ────────────────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/folders', cls: 'org', req: (i) => ({ path: `${P(i)}/folders` }) },
  { key: 'POST /api/projects/[projectId]/folders', cls: 'org', req: (i) => ({ path: `${P(i)}/folders`, body: { name: 'Hijacked' } }) },
  { key: 'PATCH /api/projects/[projectId]/folders/[folderId]', cls: 'org', req: (i) => ({ path: `${P(i)}/folders/${i.folderB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/folders/[folderId]', cls: 'org', req: (i) => ({ path: `${P(i)}/folders/${i.folderB}` }) },
  { key: 'GET /api/projects/[projectId]/folders/[folderId]/recycle-preview', cls: 'org', req: (i) => ({ path: `${P(i)}/folders/${i.folderB}/recycle-preview` }) },
  { key: 'POST /api/projects/[projectId]/folders/[folderId]/restore', cls: 'org', req: (i) => ({ path: `${P(i)}/folders/${i.folderB}/restore` }) },

  // ── Project › Import (API import and Testiny) ────────────────────────────
  // A wrong slug: even a broken org check stops at 400 CONFIRM_SLUG_MISMATCH, before the hard delete.
  { key: 'DELETE /api/projects/[projectId]/import', cls: 'org', req: (i) => ({ path: `${P(i)}/import`, body: { confirmSlug: `wrong-${i.stamp}` } }) },
  { key: 'POST /api/projects/[projectId]/import-flag', cls: 'org', req: (i) => ({ path: `${P(i)}/import-flag` }) },
  { key: 'POST /api/projects/[projectId]/import/case-comments', cls: 'org', req: (i) => ({ path: `${P(i)}/import/case-comments`, body: { items: [{ caseId: i.caseB, body: 'Hijacked', externalSource: 'spec', externalId: `c-${i.stamp}` }] } }) },
  { key: 'POST /api/projects/[projectId]/import/case-work-items', cls: 'org', req: (i) => ({ path: `${P(i)}/import/case-work-items`, body: { items: [{ testCaseId: i.caseB, workItemId: i.defectB, kind: 'defect' }] } }) },
  { key: 'POST /api/projects/[projectId]/import/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/import/cases`, body: { items: [{ title: 'Hijacked', externalSource: 'spec', externalId: `k-${i.stamp}` }] } }) },
  { key: 'POST /api/projects/[projectId]/import/testiny/connect', cls: 'org', req: (i) => ({ path: `${P(i)}/import/testiny/connect`, body: { address: TESTINY.address, apiKey: TESTINY.apiKey } }), reason: "Never sent as B: it would call the Testiny host. A's refusal comes before any call" },
  { key: 'GET /api/projects/[projectId]/import/testiny/enabled', cls: 'orgwide', req: (i) => ({ path: `${P(i)}/import/testiny/enabled` }), reason: 'Never reads the project in its path: answers whether TESTINY_ALLOWED_HOSTS is set' },
  { key: 'POST /api/projects/[projectId]/import/testiny/fields', cls: 'org', req: (i) => ({ path: `${P(i)}/import/testiny/fields`, body: TESTINY }), reason: "Never sent as B: it would call the Testiny host. A's refusal comes before any call" },
  { key: 'POST /api/projects/[projectId]/import/testiny/folders', cls: 'org', req: (i) => ({ path: `${P(i)}/import/testiny/folders`, body: TESTINY }), reason: "Never sent as B: it would call the Testiny host. A's refusal comes before any call" },
  { key: 'POST /api/projects/[projectId]/import/testiny/start', cls: 'org', req: (i) => ({ path: `${P(i)}/import/testiny/start`, body: TESTINY }), reason: "Never sent as B: it would call the Testiny host. A's refusal comes before any call" },
  { key: 'POST /api/projects/[projectId]/import/work-items', cls: 'org', req: (i) => ({ path: `${P(i)}/import/work-items`, body: { items: [{ kind: 'defect', externalSource: 'spec', externalId: `w-${i.stamp}`, title: 'Hijacked' }] } }) },

  // ── Project › Jira (B has no Jira for its project) ───────────────────────
  { key: 'POST /api/projects/[projectId]/jira/defects', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/defects`, body: { action: 'link', issueKey: 'ABC-1' } }) },
  { key: 'POST /api/projects/[projectId]/jira/defects/[defectId]/refresh', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/defects/${i.defectB}/refresh`, body: { issueKey: 'ABC-1' } }) },
  { key: 'GET /api/projects/[projectId]/jira/issue-types', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/issue-types?projectKey=ABC` }), controlExpect: JIRA_NOT_CONFIGURED },
  { key: 'GET /api/projects/[projectId]/jira/issues', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/issues` }) },
  { key: 'POST /api/projects/[projectId]/jira/issues', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/issues`, body: { summary: 'Hijacked' } }) },
  { key: 'GET /api/projects/[projectId]/jira/projects', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/projects` }), controlExpect: JIRA_NOT_CONFIGURED },
  { key: 'POST /api/projects/[projectId]/jira/requirements', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/requirements`, body: { action: 'link', issueKey: 'ABC-1' } }) },
  { key: 'POST /api/projects/[projectId]/jira/requirements/[requirementId]/refresh', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/requirements/${i.requirementB}/refresh`, body: { issueKey: 'ABC-1' } }) },
  { key: 'GET /api/projects/[projectId]/jira/search', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/search?projectKey=ABC&term=x` }), controlExpect: JIRA_NOT_CONFIGURED },
  { key: 'GET /api/projects/[projectId]/jira/status', cls: 'org', req: (i) => ({ path: `${P(i)}/jira/status` }) },

  // ── Project › Members, milestones, my role, my work ──────────────────────
  { key: 'GET /api/projects/[projectId]/members', cls: 'org', req: (i) => ({ path: `${P(i)}/members` }) },
  { key: 'GET /api/projects/[projectId]/members/candidates', cls: 'org', req: (i) => ({ path: `${P(i)}/members/candidates` }) },
  { key: 'GET /api/projects/[projectId]/milestones', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones` }) },
  { key: 'POST /api/projects/[projectId]/milestones', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones`, body: { title: 'Hijacked' } }) },
  { key: 'GET /api/projects/[projectId]/milestones/[milestoneId]', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}` }) },
  { key: 'PATCH /api/projects/[projectId]/milestones/[milestoneId]', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}`, body: { title: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/milestones/[milestoneId]', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}` }) },
  { key: 'POST /api/projects/[projectId]/milestones/[milestoneId]/close', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}/close`, body: {} }) },
  { key: 'POST /api/projects/[projectId]/milestones/[milestoneId]/reopen', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}/reopen`, body: {} }) },
  { key: 'GET /api/projects/[projectId]/milestones/[milestoneId]/summary', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}/summary` }) },
  { key: 'GET /api/projects/[projectId]/milestones/[milestoneId]/defects', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}/defects` }) },
  { key: 'GET /api/projects/[projectId]/milestones/[milestoneId]/requirements', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}/requirements` }) },
  { key: 'PATCH /api/projects/[projectId]/milestones/[milestoneId]/runs', cls: 'org', req: (i) => ({ path: `${P(i)}/milestones/${i.milestoneB}/runs`, body: { add: [i.runB] } }) },
  // PRJA-4345: milestone reports. B's run isn't linked to B's milestone, so B's own config stops at 400
  // RUN_NOT_IN_MILESTONE (past the access check, no job queued); B's report has expired, so its download is 410.
  { key: 'GET /api/projects/[projectId]/milestone-reports', cls: 'org', req: (i) => ({ path: `${P(i)}/milestone-reports` }) },
  { key: 'POST /api/projects/[projectId]/milestone-reports', cls: 'org', req: (i) => ({ path: `${P(i)}/milestone-reports`, body: { milestoneId: i.milestoneB, runIds: [i.runB], format: 'csv' } }) },
  { key: 'POST /api/projects/[projectId]/milestone-reports/preview', cls: 'org', req: (i) => ({ path: `${P(i)}/milestone-reports/preview`, body: { milestoneId: i.milestoneB, runIds: [i.runB], format: 'csv' } }) },
  { key: 'GET /api/projects/[projectId]/milestone-reports/[reportId]', cls: 'org', req: (i) => ({ path: `${P(i)}/milestone-reports/${i.milestoneReportB}` }) },
  { key: 'POST /api/projects/[projectId]/milestone-reports/[reportId]/cancel', cls: 'org', req: (i) => ({ path: `${P(i)}/milestone-reports/${i.milestoneReportB}/cancel`, body: {} }) },
  { key: 'GET /api/projects/[projectId]/milestone-reports/[reportId]/download', cls: 'org', req: (i) => ({ path: `${P(i)}/milestone-reports/${i.milestoneReportB}/download` }), controlExpect: { status: 410, code: 'REPORT_EXPIRED' } },
  { key: 'GET /api/projects/[projectId]/my-role', cls: 'my-role', req: (i) => ({ path: `${P(i)}/my-role` }), reason: "Answers everyone, by design: another org's project gives role, level, permissions and runPolicies null (BUG-368)" },
  { key: 'GET /api/projects/[projectId]/my-work', cls: 'org', req: (i) => ({ path: `${P(i)}/my-work` }) },
  { key: 'GET /api/projects/[projectId]/my-work/runs/[runId]/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/my-work/runs/${i.runB}/cases` }) },

  // ── Project › Plans ──────────────────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/plan-run-stats', cls: 'org', req: (i) => ({ path: `${P(i)}/plan-run-stats` }) },
  { key: 'GET /api/projects/[projectId]/plans', cls: 'org', req: (i) => ({ path: `${P(i)}/plans` }) },
  { key: 'POST /api/projects/[projectId]/plans', cls: 'org', req: (i) => ({ path: `${P(i)}/plans`, body: { title: 'Hijacked' } }) },
  { key: 'POST /api/projects/[projectId]/plans/resolve', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/resolve`, body: { queryDefinition: [] } }) },
  { key: 'GET /api/projects/[projectId]/plans/[planId]', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}` }) },
  { key: 'PATCH /api/projects/[projectId]/plans/[planId]', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}`, body: { title: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/plans/[planId]', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}` }) },
  { key: 'POST /api/projects/[projectId]/plans/[planId]/archive', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}/archive` }) },
  { key: 'GET /api/projects/[projectId]/plans/[planId]/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}/cases` }) },
  { key: 'PUT /api/projects/[projectId]/plans/[planId]/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}/cases`, body: { caseIds: [] } }) },
  { key: 'POST /api/projects/[projectId]/plans/[planId]/resolve', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}/resolve` }) },
  { key: 'POST /api/projects/[projectId]/plans/[planId]/restore', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}/restore` }) },
  { key: 'POST /api/projects/[projectId]/plans/[planId]/unarchive', cls: 'org', req: (i) => ({ path: `${P(i)}/plans/${i.planB}/unarchive` }) },

  // ── Project › Recycle Bin ────────────────────────────────────────────────
  { key: 'GET /api/projects/[projectId]/recycle-bin', cls: 'org', req: (i) => ({ path: `${P(i)}/recycle-bin` }) },
  { key: 'GET /api/projects/[projectId]/recycle-bin/cases', cls: 'org', req: (i) => ({ path: `${P(i)}/recycle-bin/cases` }) },
  { key: 'GET /api/projects/[projectId]/recycle-bin/purge', cls: 'org', req: (i) => ({ path: `${P(i)}/recycle-bin/purge` }) },
  { key: 'POST /api/projects/[projectId]/recycle-bin/purge', cls: 'org', req: (i) => ({ path: `${P(i)}/recycle-bin/purge`, body: { entityType: 'test_case', entityId: i.caseB } }) },
  { key: 'POST /api/projects/[projectId]/recycle-bin/restore', cls: 'org', req: (i) => ({ path: `${P(i)}/recycle-bin/restore`, body: { entityType: 'test_case', entityIds: [i.caseB] } }) },

  // ── Project › Report shares, requirements ────────────────────────────────
  { key: 'GET /api/projects/[projectId]/report-shares', cls: 'org', req: (i) => ({ path: `${P(i)}/report-shares` }) },
  { key: 'POST /api/projects/[projectId]/report-shares', cls: 'org', req: (i) => ({ path: `${P(i)}/report-shares`, body: { title: 'Hijacked', scopeType: 'project', rangeRuns: 10, compare: false } }) },
  { key: 'DELETE /api/projects/[projectId]/report-shares/[shareId]', cls: 'org', req: (i) => ({ path: `${P(i)}/report-shares/${i.shareB}` }) },
  { key: 'POST /api/projects/[projectId]/report-shares/email', cls: 'org', req: (i) => ({ path: `${P(i)}/report-shares/email`, body: { title: 'Hijacked', scopeType: 'project', rangeRuns: 10, compare: false, to: 'spec-cross-org@example.test' } }) },
  // WI-133: the Reports summary and drill-down, with B's plan and B's run as the scope.
  { key: 'GET /api/projects/[projectId]/reports/summary', cls: 'org', req: (i) => ({ path: `${P(i)}/reports/summary?scopeType=plan&scopeId=${i.planB}&rangeRuns=0` }) },
  { key: 'GET /api/projects/[projectId]/reports/drill-down', cls: 'org', req: (i) => ({ path: `${P(i)}/reports/drill-down?scopeType=run&scopeId=${i.runB}&runId=${i.runB}&statuses=fail` }) },
  { key: 'GET /api/projects/[projectId]/requirements', cls: 'org', req: (i) => ({ path: `${P(i)}/requirements` }) },
  { key: 'GET /api/projects/[projectId]/requirements/[requirementId]/coverage', cls: 'org', req: (i) => ({ path: `${P(i)}/requirements/${i.requirementB}/coverage` }) },
  { key: 'PATCH /api/projects/[projectId]/requirements/[requirementId]', cls: 'org', req: (i) => ({ path: `${P(i)}/requirements/${i.requirementB}`, body: { status: 'approved' } }) },

  // ── Project › Roles, saved reports, saved filters, scheduled runs, settings ─────────────
  { key: 'GET /api/projects/[projectId]/roles', cls: 'org', req: (i) => ({ path: `${P(i)}/roles` }) },
  { key: 'POST /api/projects/[projectId]/roles', cls: 'org', req: (i) => ({ path: `${P(i)}/roles`, body: { userId: i.editorB, roleDefinitionId: i.roleB } }) },
  { key: 'DELETE /api/projects/[projectId]/roles', cls: 'org', req: (i) => ({ path: `${P(i)}/roles`, body: { userId: i.editorB } }) },
  { key: 'GET /api/projects/[projectId]/saved-reports', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-reports` }) },
  { key: 'POST /api/projects/[projectId]/saved-reports', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-reports`, body: { name: 'Hijacked', scopeType: 'project', rangeRuns: 10, compare: false } }) },
  { key: 'PATCH /api/projects/[projectId]/saved-reports/[reportId]', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-reports/${i.savedReportB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/saved-reports/[reportId]', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-reports/${i.savedReportB}` }) },
  { key: 'GET /api/projects/[projectId]/saved-filters', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-filters` }) },
  { key: 'POST /api/projects/[projectId]/saved-filters', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-filters`, body: { viewContext: 'cases', name: 'Hijacked', filterState: {} } }) },
  { key: 'PATCH /api/projects/[projectId]/saved-filters/[filterId]', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-filters/${i.filterB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/saved-filters/[filterId]', cls: 'org', req: (i) => ({ path: `${P(i)}/saved-filters/${i.filterB}` }) },
  { key: 'GET /api/projects/[projectId]/scheduled-runs', cls: 'org', req: (i) => ({ path: `${P(i)}/scheduled-runs` }) },
  {
    key: 'POST /api/projects/[projectId]/scheduled-runs', cls: 'org',
    req: (i) => ({ path: `${P(i)}/scheduled-runs`, body: { name: 'Hijacked', cadence: 'daily', nextFireAt: '2099-01-01T09:00:00Z', testPlanId: i.planB } }),
  },
  { key: 'PATCH /api/projects/[projectId]/scheduled-runs/[scheduleId]', cls: 'org', req: (i) => ({ path: `${P(i)}/scheduled-runs/${i.scheduleB}`, body: { name: 'Hijacked' } }) },
  { key: 'DELETE /api/projects/[projectId]/scheduled-runs/[scheduleId]', cls: 'org', req: (i) => ({ path: `${P(i)}/scheduled-runs/${i.scheduleB}` }) },
  { key: 'POST /api/projects/[projectId]/scheduled-runs/fire-due', cls: 'org', req: (i) => ({ path: `${P(i)}/scheduled-runs/fire-due` }) },
  { key: 'GET /api/projects/[projectId]/settings', cls: 'org', req: (i) => ({ path: `${P(i)}/settings` }) },
  { key: 'PATCH /api/projects/[projectId]/settings', cls: 'org', sessionOnly: true, req: (i) => ({ path: `${P(i)}/settings`, body: { settings: {} } }) },

  // ── Runs (most take the project in the query or body as well as the run) ─
  { key: 'GET /api/runs', cls: 'org', req: (i) => ({ path: `/api/runs?projectId=${i.projectB}` }) },
  { key: 'POST /api/runs', cls: 'org', req: (i) => ({ path: '/api/runs', body: { projectId: i.projectB, caseIds: [i.caseB] } }) },
  { key: 'GET /api/runs/summaries', cls: 'org', req: (i) => ({ path: `/api/runs/summaries?projectId=${i.projectB}` }) },
  { key: 'GET /api/runs/[runId]', cls: 'org', req: (i) => ({ path: `${R(i)}?projectId=${i.projectB}` }) },
  { key: 'PATCH /api/runs/[runId]', cls: 'org', req: (i) => ({ path: R(i), body: { projectId: i.projectB, title: 'Hijacked' } }) },
  { key: 'POST /api/runs/[runId]/assignees', cls: 'org', req: (i) => ({ path: `${R(i)}/assignees`, body: { projectId: i.projectB, assigneeIds: [] } }) },
  { key: 'GET /api/runs/[runId]/cases', cls: 'org', req: (i) => ({ path: `${R(i)}/cases?projectId=${i.projectB}` }) },
  { key: 'POST /api/runs/[runId]/cases', cls: 'org', req: (i) => ({ path: `${R(i)}/cases`, body: { projectId: i.projectB, caseIds: [i.caseB] } }) },
  { key: 'PATCH /api/runs/[runId]/cases/bulk', cls: 'org', req: (i) => ({ path: `${R(i)}/cases/bulk`, body: { projectId: i.projectB, testRunCaseIds: [i.runCaseB], assignedTo: null } }) },
  { key: 'GET /api/runs/[runId]/cases/locate', cls: 'org', req: (i) => ({ path: `${R(i)}/cases/locate?projectId=${i.projectB}&caseKey=${encodeURIComponent(i.caseKeyB)}` }) },
  { key: 'POST /api/runs/[runId]/cases/preview', cls: 'org', req: (i) => ({ path: `${R(i)}/cases/preview`, body: { projectId: i.projectB, selection: { scopes: [], includeIds: [i.caseB], excludeIds: [] } } }) },
  { key: 'GET /api/runs/[runId]/cases/[runCaseId]', cls: 'org', req: (i) => ({ path: `${RC(i)}?projectId=${i.projectB}` }) },
  { key: 'GET /api/runs/[runId]/cases/[runCaseId]/attempts', cls: 'org', req: (i) => ({ path: `${RC(i)}/attempts?projectId=${i.projectB}` }) },
  { key: 'GET /api/runs/[runId]/cases/[runCaseId]/comments', cls: 'org', req: (i) => ({ path: `${RC(i)}/comments` }) },
  { key: 'POST /api/runs/[runId]/cases/[runCaseId]/comments', cls: 'org', req: (i) => ({ path: `${RC(i)}/comments`, body: { content: 'Hijacked' } }) },
  { key: 'DELETE /api/runs/[runId]/cases/[runCaseId]/comments/[commentId]', cls: 'org', req: (i) => ({ path: `${RC(i)}/comments/${i.commentB}` }) },
  { key: 'GET /api/runs/[runId]/cases/[runCaseId]/defects', cls: 'org', req: (i) => ({ path: `${RC(i)}/defects?projectId=${i.projectB}` }) },
  { key: 'POST /api/runs/[runId]/cases/[runCaseId]/defects', cls: 'org', req: (i) => ({ path: `${RC(i)}/defects`, body: { projectId: i.projectB, defectRef: 'Hijacked-1' } }) },
  { key: 'DELETE /api/runs/[runId]/cases/[runCaseId]/defects/[linkId]', cls: 'org', req: (i) => ({ path: `${RC(i)}/defects/${i.linkB}?projectId=${i.projectB}` }) },
  {
    key: 'POST /api/runs/[runId]/cases/[runCaseId]/events/import', cls: 'org',
    req: (i) => ({ path: `${RC(i)}/events/import`, body: { items: [{ status: 'fail', actorId: i.adminB, at: '2026-11-01T00:00:00Z' }] } }),
  },
  { key: 'POST /api/runs/[runId]/cases/[runCaseId]/result', cls: 'org', req: (i) => ({ path: `${RC(i)}/result`, body: { status: 'blocked' } }) },
  { key: 'POST /api/runs/[runId]/cases/[runCaseId]/steps/[stepSnapshotId]/result', cls: 'org', req: (i) => ({ path: `${RC(i)}/steps/${i.stepSnapshotB}/result`, body: { status: 'blocked' } }) },
  { key: 'POST /api/runs/[runId]/import/defect-links', cls: 'org', req: (i) => ({ path: `${R(i)}/import/defect-links`, body: { items: [{ testRunCaseId: i.runCaseB, defectId: i.defectB }] } }) },
  {
    key: 'POST /api/runs/[runId]/import/results', cls: 'org',
    req: (i) => ({ path: `${R(i)}/import/results`, body: { items: [{ testRunCaseId: i.runCaseB, status: 'blocked', executedAt: '2026-11-01T00:00:00Z', executedBy: i.adminB }] } }),
  },
  { key: 'GET /api/runs/[runId]/ingest', cls: 'org', req: (i) => ({ path: `/api/runs/${i.runAutoB}/ingest?projectId=${i.projectB}` }) },
  { key: 'PUT /api/runs/[runId]/pin', cls: 'org', req: (i) => ({ path: `/api/runs/${i.runAutoB}/pin?projectId=${i.projectB}` }) },
  { key: 'DELETE /api/runs/[runId]/pin', cls: 'org', req: (i) => ({ path: `/api/runs/${i.runAutoB}/pin?projectId=${i.projectB}` }) },
  { key: 'POST /api/runs/[runId]/recycle', cls: 'org', req: (i) => ({ path: `${R(i)}/recycle`, body: { projectId: i.projectB } }) },
  { key: 'GET /api/runs/[runId]/rerun-preview', cls: 'org', req: (i) => ({ path: `${R(i)}/rerun-preview?projectId=${i.projectB}` }) },
  { key: 'GET /api/runs/[runId]/summary', cls: 'org', req: (i) => ({ path: `${R(i)}/summary?projectId=${i.projectB}` }) },

  // ── Users ────────────────────────────────────────────────────────────────
  { key: 'GET /api/users', cls: 'orgwide', req: () => ({ path: '/api/users' }), bShows: (i) => i.editorB },
  {
    key: 'POST /api/users', cls: 'org',
    req: (i) => ({ path: '/api/users', body: { email: `spec-cross-${i.stamp}@example.test`, name: 'Spec cross-org', roleDefinitionId: i.roleB, silentInvite: true } }),
  },
  { key: 'PATCH /api/users/[userId]', cls: 'org', req: (i) => ({ path: `/api/users/${i.editorB}`, body: { name: 'Hijacked' } }) },
  {
    key: 'PATCH /api/admin/users/[userId]/support', cls: 'org', sessionOnly: true,
    req: (i) => ({ path: `/api/admin/users/${i.editorB}/support`, body: { tier: 'sda', lead: false } }),
    superAdminAnyOrg: "A Super Admin sets the support flag on any org's user (N-WI-22, call 1); never sent as one, it would flag B's Editor",
  },
  { key: 'DELETE /api/users/[userId]', cls: 'org', req: (i) => ({ path: `/api/users/${i.editorB}` }) },
  {
    key: 'GET /api/users/[userId]/avatar', cls: 'org', req: (i) => ({ path: `/api/users/${i.editorB}/avatar` }),
    attackCode: 'USER_NOT_FOUND', controlExpect: { status: 404, code: 'AVATAR_NOT_FOUND' },
    superAdminAnyOrg: "A Super Admin sees any user's photo (UserAvatarService.ts:177)",
  },
  { key: 'GET /api/users/[userId]/holdings', cls: 'org', req: (i) => ({ path: `/api/users/${i.editorB}/holdings` }) },
  { key: 'POST /api/users/[userId]/password', cls: 'org', sessionOnly: true, req: (i) => ({ path: `/api/users/${i.editorB}/password`, body: {} }) },
  { key: 'POST /api/users/[userId]/reassign', cls: 'org', req: (i) => ({ path: `/api/users/${i.editorB}/reassign`, body: { toUserId: i.adminB } }) },
  { key: 'POST /api/users/[userId]/resend-invite', cls: 'org', req: (i) => ({ path: `/api/users/${i.editorB}/resend-invite` }) },
  {
    key: 'POST /api/users/bulk', cls: 'org', sessionOnly: true,
    // B's role name and B's project key, looked up in A: each row must be refused, nothing written.
    req: (i) => ({
      path: '/api/users/bulk',
      body: {
        validateOnly: true,
        rows: [
          { index: 0, email: `spec-bulk-a-${i.stamp}@example.test`, firstName: 'Spec', lastName: 'Role', role: i.roleNameB },
          { index: 1, email: `spec-bulk-b-${i.stamp}@example.test`, firstName: 'Spec', lastName: 'Project', projects: [i.slugB2] },
        ],
      },
    }),
    attackCheck: (status, json) => {
      if ([401, 403, 404].includes(status)) return null
      if (status !== 200) return `status ${status}`
      const items = ((json as { data?: { items?: Array<{ code?: string; error?: { code?: string } }> } })?.data?.items ?? [])
      const codes = items.map((it) => it.error?.code ?? it.code)
      return codes[0] === 'ROLE_NOT_FOUND' && codes[1] === 'PROJECT_NOT_FOUND' ? null : `rows not refused: ${JSON.stringify(codes)}`
    },
  },
  { key: 'PATCH /api/users/me', cls: 'self', sessionOnly: true, reason: 'Renames the caller; takes no id' },
  { key: 'POST /api/users/me/avatar', cls: 'self', sessionOnly: true, reason: "Replaces the caller's photo (needs S3); takes no id" },
  { key: 'DELETE /api/users/me/avatar', cls: 'self', sessionOnly: true, reason: "Removes the caller's photo; takes no id" },
  { key: 'POST /api/users/me/email-change', cls: 'self', sessionOnly: true, reason: 'Sends a confirmation mail; takes no id' },
  { key: 'POST /api/users/me/password', cls: 'self', sessionOnly: true, reason: "Ends the caller's other sessions and sends mail; takes no id" },
]

/** The area a route is grouped under in the spec and the report (as the API appendix groups them). */
export function routeArea(key: string): string {
  const path = key.split(' ')[1]
  const parts = path.split('/').filter(Boolean).slice(1)
  if (parts[0] === 'projects' && parts[1] === '[projectId]' && parts[2]) return `projects/${parts[2]}`
  if (parts[0] === 'admin' && parts[1]) return `admin/${parts[1]}`
  return parts[0]
}

export function routeMethod(key: string): string {
  return key.split(' ')[0]
}
