import type {
  AdminCustomField,
  AdminRole,
  AdminSettings,
  AdminUser,
  AuditLogEntry,
} from './demo-model'
import { type AdminUserRole } from './rbac'

const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

function ago(ms: number): number {
  return NOW - ms
}

export const SEED_ADMIN_USER_ID = 'admin-user-demo'

// Real team member IDs — see apps/web/src/fresh/data/team-users.ts for the
// canonical 8-name roster shared with the rest of the demo app. Roles below
// were assigned by Riley 2026-07-09: Super Admin (Testlane Admin, unchanged), Administrator
// (Riley, Noel), Run Manager (Tom), Run Executor (Owen, Devon), Editor (Elena,
// Sam), Viewer (Hana).
const SEED_USER_IDS = {
  demo: 'admin-user-demo',
  riley: 'admin-user-riley',
  noel: 'admin-user-noel',
  tom: 'admin-user-tom',
  owen: 'admin-user-owen',
  devon: 'admin-user-devon',
  elena: 'admin-user-elena',
  sam: 'admin-user-sam',
  hana: 'admin-user-hana',
} as const

export const SEED_CUSTOM_FIELD_IDS = [
  'admin-cf-testrail',
  'admin-cf-priority',
  'admin-cf-references',
  'admin-cf-automated',
  'admin-cf-ti-version',
  'admin-cf-signature',
  'admin-cf-web-tags',
  'admin-cf-component',
] as const

function user(
  id: string,
  firstName: string,
  lastName: string,
  email: string,
  role: AdminUserRole,
  status: AdminUser['status'],
  lastLoginAt: number,
  projectAccess: string[] = ['__all__'],
): AdminUser {
  return {
    id,
    firstName,
    lastName,
    name: `${firstName} ${lastName}`,
    email,
    role,
    status,
    lastLoginAt,
    projectAccess,
  }
}

function seedUsers(): AdminUser[] {
  return [
    user(SEED_USER_IDS.demo, 'Testlane', 'Admin', 'demo@example.com', 'Super Admin', 'Active', NOW),
    user(SEED_USER_IDS.riley, 'Riley', 'Chen', 'riley.chen@example.com', 'Administrator', 'Active', ago(HOUR)),
    user(SEED_USER_IDS.noel, 'Noel', 'Quadri', 'noel.quadri@example.com', 'Administrator', 'Active', ago(3 * HOUR)),
    user(SEED_USER_IDS.tom, 'Tom', 'Bright', 'tom.bright@example.com', 'Run Manager', 'Active', ago(DAY)),
    user(SEED_USER_IDS.owen, 'Owen', 'Marsh', 'owen.marsh@example.com', 'Run Executor', 'Active', ago(2 * DAY), ['DP', 'Web App']),
    user(SEED_USER_IDS.devon, 'Devon', 'Reyes', 'devon.reyes@example.com', 'Run Executor', 'Active', ago(5 * HOUR), ['DP']),
    user(SEED_USER_IDS.elena, 'Elena', 'Voss', 'elena.voss@example.com', 'Editor', 'Active', ago(30 * MIN), ['DP', 'Web App']),
    user(SEED_USER_IDS.sam, 'Sam', 'Okafor', 'sam.okafor@example.com', 'Editor', 'Active', ago(4 * DAY), ['Web App']),
    user(SEED_USER_IDS.hana, 'Hana', 'Lindqvist', 'hana.lindqvist@example.com', 'Viewer', 'Active', ago(6 * DAY), ['Admin Portal']),
  ]
}

/** The users whose organisation role is `roleName`, Disabled users included (WI-86: Role Management's Members tab). */
export function roleMembers(users: readonly AdminUser[], roleName: string): AdminUser[] {
  return users.filter((u) => u.role === roleName)
}

/** Whether a member counts towards a role's "N users": everyone but Disabled users. */
export function countsTowardRoleUsers(u: Pick<AdminUser, 'status'>): boolean {
  return u.status !== 'Disabled'
}

/** Members whose name or email contains `query` (case-insensitive); all of them for an empty query. */
export function filterRoleMembers(members: readonly AdminUser[], query: string): AdminUser[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...members]
  return members.filter((u) => formatAdminUserName(u).toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
}

export function syncRoleUserCounts(users: AdminUser[], roles: AdminRole[]): AdminRole[] {
  return roles.map((r) => ({ ...r, userCount: roleMembers(users, r.name).filter(countsTowardRoleUsers).length }))
}

function seedCustomFields(): AdminCustomField[] {
  const rows: Omit<AdminCustomField, 'id'>[] = [
    { name: 'Testrail ID', type: 'Text', required: false, enabled: true, inNewProjects: false, projectIds: 'all' },
    { name: 'Priority', type: 'Number (integer)', required: false, enabled: true, inNewProjects: true, projectIds: 'all' },
    { name: 'References', type: 'Multi-Line Text', required: false, enabled: true, inNewProjects: true, projectIds: 'all' },
    { name: 'Is Automated', type: 'Boolean', required: false, enabled: true, inNewProjects: true, projectIds: 'all' },
    { name: 'Release Version', type: 'Multi-Select', required: false, enabled: true, inNewProjects: false, projectIds: 'all', values: ['v1.0', 'v1.1', 'v2.0', 'v2.1', 'v2.2'] },
    { name: 'Signature Date', type: 'Date & Time', required: false, enabled: true, inNewProjects: true, projectIds: 'all' },
    { name: 'Web App Tags', type: 'Multi-Select', required: false, enabled: true, inNewProjects: false, projectIds: 'all', values: ['Regression', 'Smoke', 'Usability', 'Performance'] },
    { name: 'Component', type: 'Multi-Select', required: false, enabled: true, inNewProjects: false, projectIds: 'all', values: ['UI', 'API', 'Auth', 'Reporting', 'Data'] },
  ]
  return rows.map((row, i) => ({ ...row, id: SEED_CUSTOM_FIELD_IDS[i] }))
}

function seedAuditLog(): AuditLogEntry[] {
  const rows: Omit<AuditLogEntry, 'id' | 'timestamp'>[] = [
    { area: 'Data', byUser: 'Automation User', operation: 'Create', details: 'Added a comment to test case TC-1001 in test run TR-101' },
    { area: 'Data', byUser: 'Automation User', operation: 'Create', details: 'Inserted a comment' },
    { area: 'Data', byUser: 'Testlane Admin', operation: 'Update', details: 'Updated test case TC-1002 in test run TR-102' },
    { area: 'Data', byUser: 'Testlane Admin', operation: 'Create', details: 'Added a comment to test case TC-1002 in test run TR-102' },
    { area: 'Data', byUser: 'Noel Quadri', operation: 'Create', details: 'Inserted an attachment' },
    { area: 'Data', byUser: 'Noel Quadri', operation: 'Create', details: 'Inserted an attachment' },
    { area: 'Settings', byUser: 'Testlane Admin', operation: 'Update', details: 'Updated organization settings' },
    { area: 'Data', byUser: 'Elena Voss', operation: 'Create', details: 'Added a comment to test case TC-1003 in test run TR-103' },
    { area: 'Data', byUser: 'Automation User', operation: 'Create', details: 'Inserted a comment' },
    { area: 'Data', byUser: 'Sam Okafor', operation: 'Update', details: 'Updated test case TC-1004' },
    { area: 'Settings', byUser: 'Testlane Admin', operation: 'Create', details: 'Created API key my-api-key' },
    { area: 'Data', byUser: 'Noel Quadri', operation: 'Create', details: 'Added a comment to test case TC-1005' },
    { area: 'Data', byUser: 'Elena Voss', operation: 'Create', details: 'Inserted an attachment' },
    { area: 'Settings', byUser: 'Testlane Admin', operation: 'Update', details: 'Updated user role for Elena Voss' },
    { area: 'Data', byUser: 'Testlane Admin', operation: 'Create', details: 'Created test run TR-101' },
  ]
  const offsets = [MIN, MIN, 2 * MIN, 2 * MIN, 5 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 20 * MIN, 30 * MIN, 45 * MIN, HOUR, 2 * HOUR, 3 * HOUR, DAY]
  return rows.map((row, i) => ({
    ...row,
    id: `admin-audit-seed-${i + 1}`,
    timestamp: NOW - offsets[i],
  }))
}

const seedUsersList = seedUsers()

export const initialAdminSettings: AdminSettings = {
  profile: {
    displayName: '',
    language: 'English',
    regionalFormat: 'Standard',
    theme: 'Light',
  },
  account: {
    firstName: '',
    lastName: '',
    twoFactorMethods: [
      { method: 'Authenticator', active: false },
      { method: 'Email', active: false },
      { method: 'Hardware key / Passkey', active: false },
    ],
  },
  organization: {
    fullName: 'Demo Organization',
    allowReopeningTestRuns: 'Unlimited',
    allowReopeningMilestones: 'Unlimited',
    allowEditingTestResults: 'Unlimited',
    oauthEnabled: false,
  },
  // WI-22: no filler API keys; the pages show only real data. Automation settings are server data (WI-158b).
  apiKeys: [],
  users: seedUsersList,
  roles: [],
  customFields: seedCustomFields(),
  auditLog: seedAuditLog(),
}

export function isSeedCustomFieldId(id: string): boolean {
  return (SEED_CUSTOM_FIELD_IDS as readonly string[]).includes(id)
}

export function isInvitedUser(user: AdminUser): boolean {
  return user.id.startsWith('admin-user-inv-')
}

export function formatAdminUserName(u: Pick<AdminUser, 'firstName' | 'lastName' | 'name'>): string {
  const combined = `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim()
  return combined || u.name
}
