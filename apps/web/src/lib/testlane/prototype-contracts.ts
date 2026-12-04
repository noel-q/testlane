/**
 * Route-level prototype contract metadata for agents and UI labelling.
 * Authoritative detail: docs/implementation/frontend-contracts.md
 */

export type RouteDataState = 'api' | 'mock' | 'placeholder'

export interface RouteContract {
  route: string
  label: string
  dataState: RouteDataState
  futureApis?: string[]
  notes?: string
}

export const ROUTE_CONTRACTS: RouteContract[] = [
  {
    route: '/dashboard',
    label: 'Dashboard',
    dataState: 'mock',
    futureApis: ['GET /api/dashboard/summary', 'GET /api/runs?status=active'],
    notes: 'Metrics and needs-attention items are static seed data.',
  },
  {
    route: '/cases',
    label: 'Test Cases',
    dataState: 'mock',
    futureApis: [
      'GET /api/test-cases',
      'POST /api/test-cases',
      'GET /api/test-cases/:caseId',
      'PATCH /api/test-cases/:caseId',
    ],
    notes: 'User-created cases persist in localStorage only.',
  },
  {
    route: '/plans',
    label: 'Test Plans',
    dataState: 'mock',
    futureApis: ['GET /api/test-plans', 'GET /api/test-plans/:planId'],
    notes: 'Spawn run navigates to /runs; does not call POST /api/runs.',
  },
  {
    route: '/runs',
    label: 'Test Runs',
    dataState: 'mock',
    futureApis: [
      'GET /api/runs',
      'POST /api/runs',
      'GET /api/runs/:runId',
      'POST /api/runs/:runId/cases/:runCaseId/result',
    ],
    notes:
      'Riley v1.2 FRESH execution UI (in-memory). Wire to APIs in a later slice — do not replace with legacy layout.',
  },
  {
    route: '/runs/api',
    label: 'Test Runs (API workspace)',
    dataState: 'api',
    futureApis: [
      'GET /api/runs',
      'POST /api/runs',
      'GET /api/runs/:runId',
      'POST /api/runs/:runId/cases/:runCaseId/result',
    ],
    notes: 'Legacy three-pane UI — MySQL-backed. Preserved for api:validate and integration testing.',
  },
  {
    route: '/:projectKey/audit',
    label: 'Audit Trail',
    dataState: 'api',
    futureApis: [
      'GET /api/projects/:projectId/audit',
      'GET /api/projects/:projectId/audit/actors',
      'GET /api/projects/:projectId/audit/export',
      'GET /api/me/audit',
      'GET /api/me/audit/export',
      'GET /api/admin/audit',
      'GET /api/admin/audit/actors',
      'GET /api/admin/audit/export',
    ],
    notes:
      'Live audit_log: table, server-side filters, entity trail panel, CSV export (NEW-12). The admin org Audit Trail is /admin/audit-trail (WI-26, WI-35). Source of truth: docs/_authoritative/FRONTEND_CONTRACTS.md, Audit Trail.',
  },
  {
    route: '/defects',
    label: 'Defects',
    dataState: 'mock',
    futureApis: ['GET /api/defects', 'POST /api/defects', 'PATCH /api/defects/:defectId'],
    notes: 'Defect linking in /runs is not wired to this screen.',
  },
  {
    route: '/settings',
    label: 'Settings',
    dataState: 'api',
    futureApis: ['PATCH /api/projects/:id/settings'],
    notes: 'BUG-233: Project settings page (AdminProjectPanel, page variant) for users with projects.edit; Admin › Projects keeps the side panel.',
  },
  {
    route: '/reports',
    label: 'Reports',
    dataState: 'placeholder',
    futureApis: ['GET /api/reports'],
  },
  {
    route: '/integrations',
    label: 'Integrations',
    dataState: 'placeholder',
    futureApis: ['GET /api/integrations'],
  },
  {
    route: '/help',
    label: 'Help',
    dataState: 'api',
    notes:
      "N-WI-12: replaced AI Studio (/aistudio redirects). Reads GET /api/help/pages, /api/help/pages/:slug and /api/help/assets/:id: Testlane's copy of the BookStack Testlane book, never BookStack.",
  },
]

export function contractForRoute(pathname: string): RouteContract | undefined {
  const normalised = pathname.split('?')[0]
  return ROUTE_CONTRACTS.find(
    (c) => normalised === c.route || normalised.startsWith(`${c.route}/`),
  )
}
