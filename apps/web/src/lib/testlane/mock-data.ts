/**
 * Centralised mock data for frontend-only prototype screens.
 * Shapes are kept close to likely backend contracts — see prototype-contracts.ts
 * and docs/implementation/frontend-contracts.md.
 */

export type {
  AttentionItem,
  AuditEvent,
  DemoCase,
  DemoPlan,
  RunCard,
  SuiteNode,
} from '@/fresh/data/types'

export {
  ATTENTION_ITEMS,
  AUDIT_EVENTS,
  COVERAGE_ITEMS,
  DEFECT_NAMES,
  INITIAL_CASES,
  MODULES,
  PLANS,
  RUN_CARDS,
  SUITE_TREE,
} from '@/fresh/data/seed'

export type DefectSeverity = 'critical' | 'high' | 'medium' | 'low'
export type DefectStatus = 'open' | 'in_progress' | 'resolved' | 'closed'

export interface MockDefect {
  id: string
  title: string
  severity: DefectSeverity
  status: DefectStatus
  module: string
  linkedCaseRef?: string
  linkedRunName?: string
  owner: string
  createdAt: string
  updatedAt: string
}

export const MOCK_DEFECTS: MockDefect[] = [
  {
    id: 'DEF-4419',
    title: 'Viewer permission not persisted after role mapping',
    severity: 'critical',
    status: 'open',
    module: 'Web App',
    linkedCaseRef: 'TC-1004',
    linkedRunName: 'Web App Regression — Sprint 44',
    owner: 'Aisha Rahman',
    createdAt: '2d ago',
    updatedAt: '1h ago',
  },
  {
    id: 'DEF-4421',
    title: 'Run summary export omits skipped execution rows',
    severity: 'high',
    status: 'in_progress',
    module: 'Reporting',
    linkedCaseRef: 'TC-1008',
    linkedRunName: 'Reporting Module — Integration Suite',
    owner: 'Owen Marsh',
    createdAt: '4d ago',
    updatedAt: '3h ago',
  },
  {
    id: 'DEF-4422',
    title: 'Reporting export blocked while run data is syncing',
    severity: 'high',
    status: 'open',
    module: 'Reporting',
    linkedRunName: 'Web App Regression — Sprint 44',
    owner: 'Devon Reyes',
    createdAt: '3d ago',
    updatedAt: '6h ago',
  },
  {
    id: 'DEF-4398',
    title: 'Reader role accessing executor-only endpoint',
    severity: 'medium',
    status: 'resolved',
    module: 'Auth',
    linkedCaseRef: 'TC-1012',
    linkedRunName: 'Auth Role Matrix — Permission Validation',
    owner: 'Tom Bright',
    createdAt: '1w ago',
    updatedAt: '2d ago',
  },
  {
    id: 'DEF-4402',
    title: 'Bulk API import drops request header metadata',
    severity: 'medium',
    status: 'open',
    module: 'API Gateway',
    owner: 'Devon Reyes',
    createdAt: '5d ago',
    updatedAt: '8h ago',
  },
]

export interface MockWorkspaceUser {
  name: string
  initials: string
  email: string
  role: string
  modules: string[]
}

export const MOCK_WORKSPACE_USERS: MockWorkspaceUser[] = [
  { name: 'Noel Quadri', initials: 'NQ', email: 'noel.quadri@example.com', role: 'Super Admin', modules: ['All'] },
  { name: 'Riley Chen', initials: 'SS', email: 'riley.chen@example.com', role: 'Administrator', modules: ['Web App', 'Mobile App'] },
  { name: 'Elena Voss', initials: 'MD', email: 'elena.voss@example.com', role: 'Contributor', modules: ['Web App', 'Viewer'] },
  { name: 'Sam Okafor', initials: 'AC', email: 'sam.okafor@example.com', role: 'Viewer', modules: ['Web App'] },
]

export const MOCK_WORKSPACE_MODULES = [
  { id: 'web', name: 'Web App', cases: 87, active: true },
  { id: 'mobile', name: 'Mobile App', cases: 64, active: true },
  { id: 'viewer', name: 'Viewer', cases: 29, active: true },
  { id: 'sso', name: 'Auth', cases: 52, active: true },
  { id: 'reporting', name: 'Reporting', cases: 18, active: false },
  { id: 'api-gateway', name: 'API Gateway', cases: 12, active: false },
] as const
