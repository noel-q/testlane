/**
 * Import-only fields (WI-90, Testiny import R1): the gate, the checks and the audit marker every route that
 * accepts an import-only field uses (external IDs, original authors and dates, the `/import/…` endpoints).
 *
 * Without such fields a route behaves exactly as before. With one present (not `undefined`) and an actor who
 * lacks the permission, the route refuses with 403: an import-only field is never silently ignored.
 */

import { inArray } from 'drizzle-orm'
import { users } from '../../schema'
import { db } from '../index'
import {
  assertOrgPermission,
  getActorOrgAccess,
  getEffectiveOrgPermissions,
  InsufficientPermissionsError,
  isOrgAdminLevel,
} from '../rbac/assert-min-role'
import { hasPermission } from '../rbac/permissions'

export const IMPORT_PERMISSION_MESSAGE = 'This field needs the import permission (org admins only).'
/** The refusal of a whole import route (bulk imports, history import, import delete), not one field. */
export const IMPORT_ROUTE_PERMISSION_MESSAGE = 'This needs the import permission (org admins only).'

/** How far ahead of the server clock an imported date may be (clock skew between importer and server). */
const IMPORT_DATE_FUTURE_TOLERANCE_MS = 5 * 60 * 1000

/**
 * The one accepted shape: `YYYY-MM-DDTHH:MM[:SS[.fff]]` (at most 3 fractional digits) then `Z` or `±HH:MM` /
 * `±HHMM`, anchored at both ends. `Date.parse` alone also takes RFC 2822 and date-only strings, and rolls an
 * impossible day forward (`2024-02-30` → 1 March), so the parts are checked too.
 */
const STRICT_ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):?(\d{2}))$/

/** A real calendar date and wall-clock time (no 24:00, no 2023-02-29), with an offset of at most ±23:59. */
function isRealDateTime(match: RegExpExecArray): boolean {
  // Year, month, day, hour, minute, then the optional second and offset (absent → 0).
  const [y, mo, d, h, mi, sec, oh, om] = match.slice(1).map((part) => Number(part ?? 0))
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return false
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate()
  return d >= 1 && d <= daysInMonth
}

/** `VALIDATION_ERROR`: a combination the route's zod refuses first, checked again for callers that skip zod. */
export type ImportFieldErrorCode = 'UNKNOWN_USER' | 'INVALID_IMPORT_DATE' | 'INVALID_EXTERNAL_REF' | 'VALIDATION_ERROR'

/** A bad import-only value (unknown author, bad date, bad external reference): 400 with its code. */
export class ImportFieldError extends Error {
  constructor(
    public readonly code: ImportFieldErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ImportFieldError'
  }
}

/** An importer's source id, as stored in `external_source` / `external_id` (WI-90). */
export type ExternalRef = { externalSource: string; externalId: string }

/** On a create's result: set (only) when the record was found by its external ID instead of created. */
export type ExistingFlag = { existing?: true }

/**
 * The external ID pair from a create's input: both present → the pair, neither → null. One alone is refused
 * (`INVALID_EXTERNAL_REF`): the job path doesn't go through the route's zod refine.
 */
export function readExternalRef(input: { externalSource?: string | null; externalId?: string | null }): ExternalRef | null {
  const source = input.externalSource ?? undefined
  const id = input.externalId ?? undefined
  if (source === undefined && id === undefined) return null
  if (source === undefined || id === undefined) {
    throw new ImportFieldError('INVALID_EXTERNAL_REF', 'externalSource and externalId must be sent together.')
  }
  return { externalSource: source, externalId: id }
}

/** The audit marker for a create that carried an external ID (`importAuditMetadata` with the pair). */
export function externalRefAuditMetadata(
  existing: Record<string, unknown> | undefined,
  ref: ExternalRef,
): Record<string, unknown> {
  return importAuditMetadata(existing, { importSupplied: ['externalSource', 'externalId'], ...ref })
}

/**
 * The import permission: `import.write` from the actor's **org** role, and an org role at Administrator level
 * or above. A project-level role override never grants it (no `assertPermission`).
 */
export async function assertImportWrite(actorId: string, message: string = IMPORT_PERMISSION_MESSAGE): Promise<void> {
  const access = await getActorOrgAccess(actorId)
  if (!access?.isActive || !isOrgAdminLevel(access.level)) {
    throw new InsufficientPermissionsError(message)
  }
  try {
    await assertOrgPermission(actorId, 'import', 'write')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) throw new InsufficientPermissionsError(message)
    throw err
  }
}

/** The same checks as `assertImportWrite`, as a boolean (for `GET /api/me`). */
export async function hasImportWrite(actorId: string): Promise<boolean> {
  const access = await getActorOrgAccess(actorId)
  if (!access?.isActive || !isOrgAdminLevel(access.level)) return false
  const permissions = await getEffectiveOrgPermissions(actorId)
  return permissions !== null && hasPermission(permissions, 'import', 'write')
}

/**
 * Every id must be a user of the org; active is not required (former staff are imported as deactivated
 * users). Throws `UNKNOWN_USER` naming the first missing or other-org id.
 */
export async function assertUsersInOrg(orgId: string, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  const inOrg = await selectUsersInOrg(orgId, unique)
  const missing = unique.find((id) => !inOrg.has(id))
  if (missing !== undefined) throw unknownUserError(missing)
}

/** The given ids that are users of the org (one select). */
async function selectUsersInOrg(orgId: string, ids: string[]): Promise<Set<string>> {
  const rows = await db.select({ id: users.id, orgId: users.orgId }).from(users).where(inArray(users.id, ids))
  return new Set(rows.filter((r) => r.orgId === orgId).map((r) => r.id))
}

/** The `UNKNOWN_USER` error for an id that is not a user of the actor's org. */
export function unknownUserError(id: string): ImportFieldError {
  return new ImportFieldError('UNKNOWN_USER', `User ${id} does not exist in this organisation.`)
}

/**
 * WI-99: which of these ids are users of the actor's org (active or not), checked once for a whole batch so
 * each item can be refused on its own (`unknownUserError`) instead of failing the batch.
 */
export async function usersInActorOrg(actorId: string, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return new Set()
  const access = await getActorOrgAccess(actorId)
  if (!access) throw new InsufficientPermissionsError('User not found.')
  return selectUsersInOrg(access.orgId, unique)
}

/** `assertUsersInOrg` for the actor's own org: the wrapper routes and services call. */
export async function assertUsersInActorOrg(actorId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const access = await getActorOrgAccess(actorId)
  if (!access) throw new InsufficientPermissionsError('User not found.')
  await assertUsersInOrg(access.orgId, ids)
}

/**
 * An imported date: strict ISO 8601 with an offset or `Z`, not more than 5 minutes in the future. Stored as given
 * (UTC). `field` names the field in the error.
 */
export function parseImportDate(value: string, field: string): Date {
  const ms = Date.parse(value)
  const match = STRICT_ISO_DATE_TIME.exec(value)
  if (!match || !isRealDateTime(match) || Number.isNaN(ms) || ms > Date.now() + IMPORT_DATE_FUTURE_TOLERANCE_MS) {
    throw new ImportFieldError(
      'INVALID_IMPORT_DATE',
      `${field} must be an ISO 8601 date-time with offset, not in the future.`,
    )
  }
  return new Date(ms)
}

/**
 * The import-only fields present (not `undefined`) on an input, in the order given: what gates the write and
 * what the audit row lists as `importSupplied` (WI-94).
 */
export function suppliedImportFields<T extends object>(input: T, fields: ReadonlyArray<keyof T & string>): string[] {
  return fields.filter((field) => input[field] !== undefined)
}

/**
 * An import's original dates on a create (WI-94), parsed with the 5-minute rule. An omitted `updatedAt` with a
 * supplied `createdAt` is the `createdAt`, so an imported old record doesn't read "updated just now".
 */
export function readImportDates(input: { createdAt?: string; updatedAt?: string }): { createdAt?: Date; updatedAt?: Date } {
  const createdAt = input.createdAt !== undefined ? parseImportDate(input.createdAt, 'createdAt') : undefined
  const updatedAt = input.updatedAt !== undefined ? parseImportDate(input.updatedAt, 'updatedAt') : createdAt
  return { ...(createdAt ? { createdAt } : {}), ...(updatedAt ? { updatedAt } : {}) }
}

/**
 * The audit marker for a write that used an import-only field: merged into the row's existing metadata. The
 * audit row's actor stays the real request actor, never the imported author.
 */
export function importAuditMetadata(
  existing: Record<string, unknown> | undefined,
  fields: { importSupplied: string[]; externalSource?: string; externalId?: string },
): Record<string, unknown> {
  const marker = Object.fromEntries(
    Object.entries({ source: 'import', ...fields }).filter(([, value]) => value !== undefined),
  )
  return { ...existing, ...marker }
}

/**
 * A MySQL duplicate-key error (1062) on the named unique index. MySQL names the key `table.index` in the
 * message, so the match is on the suffix; any other 1062 is a different conflict.
 */
export function isDuplicateKeyOn(err: unknown, indexName: string): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { errno?: unknown; sqlMessage?: unknown; message?: unknown }
  if (e.errno !== 1062) return false
  const message = typeof e.sqlMessage === 'string' ? e.sqlMessage : typeof e.message === 'string' ? e.message : ''
  const match = /for key '([^']*)'/.exec(message)
  if (!match) return false
  const key = match[1]
  return key === indexName || key.endsWith(`.${indexName}`)
}
