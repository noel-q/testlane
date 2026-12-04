/**
 * UserBulkInviteService — Admin › Users "Invite from CSV" (WI-111): validate a whole file, then invite it in
 * chunks, one outcome per row.
 *
 * The rules are the single invite's: validate mode runs `checkCreateUser` per row, commit mode runs `createUser`
 * per row, so the role ceiling, permissions held, the SSO path and the taken-email message (BUG-279) are never
 * written twice. Only the file-level checks live here (email format, names, a duplicate in the file, role and
 * project names). Rows run one after another, each on its own, so one failing row never fails the rest.
 * Project access is granted on the server, one `assignProjectRole` per project (its checks and audit row).
 */

import { and, eq } from 'drizzle-orm'
import { projects, roleDefinitions } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { InsufficientPermissionsError, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { RoleAboveActorError } from '../src/rbac/assert-role-ceiling'
import { assignProjectRole, ProjectServiceError } from './ProjectService'
import {
  assertGlobalAdmin,
  checkCreateUser,
  createUser,
  emailTakenError,
  findUserIdByEmail,
  normalizeEmail,
  UserServiceError,
  type CreateUserResult,
} from './UserService'

/** A blank role column invites an Editor, the invite form's default. */
export const BULK_INVITE_DEFAULT_ROLE = 'Editor'
/** In the projects column: every active project in the organisation. */
export const BULK_INVITE_ALL_PROJECTS = '*'

export interface BulkInviteRow {
  /** The caller's row number, echoed back so outcomes line up with the file. */
  index: number
  email: string
  firstName: string
  lastName: string
  /** Role name, case-insensitive; blank → Editor. */
  role?: string
  /** Project keys, case-insensitive; `*` = every active project; ignored for Administrator-level roles. */
  projects?: string[]
}

export type BulkInviteRowCode =
  | 'INVALID_EMAIL'
  | 'MISSING_NAME'
  | 'NAME_TOO_LONG'
  | 'DUPLICATE_IN_FILE'
  | 'EMAIL_TAKEN'
  | 'ROLE_NOT_FOUND'
  | 'ROLE_ABOVE_ACTOR'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'NON_SSO_EMAIL_WHILE_SSO_ENFORCED'
  | 'PROJECT_NOT_FOUND'
  | 'INTERNAL'
  | (string & {})

export interface BulkInviteProjectError {
  key: string
  code: string
  message: string
}

export interface BulkInviteItem {
  index: number
  /** `ok`: would be invited (validate); `created`: invited (commit); `error`: refused, see `code`. */
  status: 'ok' | 'created' | 'error'
  email: string
  name: string
  roleName: string
  /** The projects the user gets (keys in capitals); `[]` for Administrator-level roles. */
  projectKeys: string[]
  /** The row named projects but the role sees every project, so they were ignored. */
  projectsIgnored?: boolean
  code?: BulkInviteRowCode
  message?: string
  id?: string
  inviteEmail?: CreateUserResult['inviteEmail']
  /** Only when no invite email was queued and the account has a password (never for SSO). */
  temporaryPassword?: string
  /** The user was created, but access to these projects wasn't granted. */
  projectErrors?: BulkInviteProjectError[]
}

export interface BulkInviteResult {
  mode: 'validate' | 'commit'
  total: number
  ok: number
  created: number
  errors: number
  items: BulkInviteItem[]
}

export interface BulkInviteInput {
  actorId: string
  validateOnly: boolean
  silentInvite: boolean
  rows: BulkInviteRow[]
}

/** The single invite's email rule (`z.string().email()`, zod 3's pattern), at most 255 characters. */
const EMAIL_PATTERN = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+[A-Z]{2,}$/i
const MAX_EMAIL_LENGTH = 255
const MAX_NAME_LENGTH = 255
const INTERNAL_ROW_MESSAGE = 'This row could not be checked or invited because of a server error; it is in the server log. Try it again.'

class RowRefusal extends Error {
  constructor(
    readonly code: BulkInviteRowCode,
    message: string,
  ) {
    super(message)
  }
}

/** A row's failure as its code and message; anything unexpected is INTERNAL (logged with the index only). */
function rowError(index: number, err: unknown): { code: BulkInviteRowCode; message: string } {
  if (err instanceof RowRefusal) return { code: err.code, message: err.message }
  if (err instanceof UserServiceError || err instanceof ProjectServiceError) return { code: err.code, message: err.message }
  if (err instanceof RoleAboveActorError) return { code: err.code, message: err.message }
  if (err instanceof InsufficientPermissionsError) return { code: 'INSUFFICIENT_PERMISSIONS', message: err.message }
  logger.error('[UserBulkInviteService] row failed', { index, error: err instanceof Error ? err.message : String(err) })
  return { code: 'INTERNAL', message: INTERNAL_ROW_MESSAGE }
}

interface OrgRole {
  id: string
  name: string
  level: number
}
interface OrgProject {
  id: string
  key: string
}

/** The projects a row asks for: `*` → all; otherwise each key, with the ones the org doesn't have. */
function resolveProjects(
  keys: string[],
  bySlug: Map<string, OrgProject>,
  all: OrgProject[],
): { found: OrgProject[]; unknown: string[] } {
  const wanted = keys.map((key) => key.trim()).filter((key) => key.length > 0)
  if (wanted.includes(BULK_INVITE_ALL_PROJECTS)) return { found: all, unknown: [] }
  const found = new Map<string, OrgProject>()
  const unknown: string[] = []
  for (const key of wanted) {
    const project = bySlug.get(key.toLowerCase())
    if (project) found.set(project.id, project)
    else if (!unknown.includes(key)) unknown.push(key)
  }
  return { found: [...found.values()], unknown }
}

function unknownProjectsMessage(keys: string[]): string {
  return keys.length === 1
    ? `No active project with the key ${keys[0]} in this organisation.`
    : `No active projects with the keys ${keys.join(', ')} in this organisation.`
}

/**
 * Validate (`validateOnly`, writes nothing) or invite a file's rows into the actor's effective org; the route
 * caps the rows (`bulkInviteUsersBodySchema`: 500 to validate, 50 to invite). Refuses the whole request only
 * when the actor isn't an org admin.
 */
export async function bulkInviteUsers(input: BulkInviteInput): Promise<BulkInviteResult> {
  const { actorId, validateOnly, silentInvite, rows } = input
  const { orgId } = await assertGlobalAdmin(actorId)

  const roleRows = await db
    .select({ id: roleDefinitions.id, name: roleDefinitions.name, level: roleDefinitions.level })
    .from(roleDefinitions)
    .where(eq(roleDefinitions.orgId, orgId))
  const rolesByName = new Map<string, OrgRole>(roleRows.map((role) => [role.name.toLowerCase(), role]))

  const projectRows = await db
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.status, 'active')))
  const allProjects: OrgProject[] = projectRows
    .map((p) => ({ id: p.id, key: p.slug.toUpperCase() }))
    .sort((a, b) => a.key.localeCompare(b.key))
  const projectsBySlug = new Map(allProjects.map((p) => [p.key.toLowerCase(), p]))

  const seenEmails = new Set<string>()
  const items: BulkInviteItem[] = []

  for (const row of rows) {
    const email = normalizeEmail(row.email)
    const name = `${row.firstName.trim()} ${row.lastName.trim()}`.trim()
    const roleInput = row.role?.trim() || BULK_INVITE_DEFAULT_ROLE
    const role = rolesByName.get(roleInput.toLowerCase())
    const askedKeys = (row.projects ?? []).map((key) => key.trim()).filter((key) => key.length > 0)
    const item: BulkInviteItem = {
      index: row.index,
      status: 'ok',
      email,
      name,
      roleName: role?.name ?? roleInput,
      projectKeys: askedKeys.map((key) => (key === BULK_INVITE_ALL_PROJECTS ? key : key.toUpperCase())),
    }
    try {
      // The row's own checks first, in the order the screen documents; then the single invite's.
      if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
        throw new RowRefusal('INVALID_EMAIL', 'Not a valid email address.')
      }
      // The first row with an address keeps it, whatever else is wrong with that row.
      const duplicate = seenEmails.has(email)
      seenEmails.add(email)
      if (!row.firstName.trim() || !row.lastName.trim()) {
        throw new RowRefusal('MISSING_NAME', 'First name and last name are both required.')
      }
      if (name.length > MAX_NAME_LENGTH) {
        throw new RowRefusal('NAME_TOO_LONG', `First and last name together must be ${MAX_NAME_LENGTH} characters or fewer.`)
      }
      if (duplicate) throw new RowRefusal('DUPLICATE_IN_FILE', 'This email is on an earlier row of the file.')
      // The lookup answers the preview; on commit the unique index still decides a race (EMAIL_TAKEN, never a 500).
      if (await findUserIdByEmail(email)) throw emailTakenError()
      if (!role) throw new RowRefusal('ROLE_NOT_FOUND', `No role named “${roleInput}” in this organisation.`)

      const adminLevel = isOrgAdminLevel(role.level)
      const { found, unknown } = adminLevel
        ? { found: [] as OrgProject[], unknown: [] as string[] }
        : resolveProjects(askedKeys, projectsBySlug, allProjects)
      if (adminLevel && askedKeys.length > 0) item.projectsIgnored = true

      if (validateOnly) {
        await checkCreateUser({ actorId, email, roleDefinitionId: role.id })
        // A refused row keeps the keys it asked for, so the preview shows which one is wrong.
        if (unknown.length > 0) throw new RowRefusal('PROJECT_NOT_FOUND', unknownProjectsMessage(unknown))
        item.projectKeys = found.map((p) => p.key)
        items.push(item)
        continue
      }
      item.projectKeys = found.map((p) => p.key)

      const created = await createUser({
        actorId,
        email,
        name,
        roleDefinitionId: role.id,
        silentInvite,
        bulkInvite: true,
      })
      item.status = 'created'
      item.id = created.user.id
      item.inviteEmail = created.inviteEmail
      if (created.temporaryPassword) item.temporaryPassword = created.temporaryPassword

      // The user exists from here on: a grant that fails names its key and the row stays created.
      const projectErrors: BulkInviteProjectError[] = unknown.map((key) => ({
        key: key.toUpperCase(),
        code: 'PROJECT_NOT_FOUND',
        message: unknownProjectsMessage([key.toUpperCase()]),
      }))
      for (const project of found) {
        try {
          await assignProjectRole({ actorId, projectId: project.id, userId: created.user.id, roleDefinitionId: role.id })
        } catch (err) {
          projectErrors.push({ key: project.key, ...rowError(row.index, err) })
        }
      }
      if (projectErrors.length > 0) {
        const failed = new Set(projectErrors.map((e) => e.key))
        item.projectKeys = item.projectKeys.filter((key) => !failed.has(key))
        item.projectErrors = projectErrors
      }
      items.push(item)
    } catch (err) {
      items.push({ ...item, status: 'error', ...rowError(row.index, err) })
    }
  }

  const count = (status: BulkInviteItem['status']) => items.filter((item) => item.status === status).length
  return {
    mode: validateOnly ? 'validate' : 'commit',
    total: items.length,
    ok: count('ok'),
    created: count('created'),
    errors: count('error'),
    items,
  }
}
