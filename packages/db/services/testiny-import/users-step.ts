/**
 * WI-186 task-04 (D-E, Riley 2026-11-12: "match Tom's solution", `testiny-import-api.md` §7.4): each Testiny user the
 * import references (owner, author, comment author) with an email who isn't a user of the project's organisation is
 * created through the same service as
 * `POST /api/users` (`createUser`: Viewer role, no project roles, nothing mailed), already deactivated, so a case's owner
 * and author are real users, as Tom's tool makes them. Tom's guide creates, then deactivates (`PATCH isActive:
 * false`); that second step mails the person "Your Testlane account has been disabled", so here the account is created
 * inactive in one step instead (`inactive`), the same end state with no mail. A user without a usable email keeps today's text
 * fields ("Testiny Owner", "Testiny Created By").
 *
 * Refused, with a report warning and the text field kept: an email another organisation already uses (`users.email` is
 * unique database-wide; never reused or moved), and one off the SSO domains while SSO is enforced. Users stay when the
 * import is rolled back (they may own other data by then). Resumable: a user made by an attempt that stopped is found by
 * email on the next one, so none is made twice.
 *
 * BUG-469: a job started by a project-limited API key makes no users (`createUsers: false`): each such person is left as
 * text, with a USER_NOT_CREATED warning, before any lookup.
 */

import { and, desc, eq } from 'drizzle-orm'
import { roleDefinitions } from '../../schema'
import { db } from '../../src/index'
import { logger } from '../../src/logger'
import type { TestinyUserRef } from '../../src/testiny/case-to-import-item'
import { createUser, findUserIdByEmail, normalizeEmail, UserServiceError } from '../UserService'


const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** BUG-469 (D4): the tail of every "not added" warning; the name is only in Testiny Owner when that field is imported. */
const KEPT_AS_TEXT = 'Their cases keep the name as text in Testiny Owner where that field is imported.'

/**
 * The org's Viewer role (the guide's `roleDefinitionId`: the role most org members hold, flagged project-level in the
 * seed), the built-in one first, or null.
 */
async function viewerRoleOf(orgId: string): Promise<string | null> {
  const [role] = await db
    .select({ id: roleDefinitions.id })
    .from(roleDefinitions)
    .where(and(eq(roleDefinitions.orgId, orgId), eq(roleDefinitions.name, 'Viewer')))
    .orderBy(desc(roleDefinitions.isBuiltIn))
    .limit(1)
  return role?.id ?? null
}

function nameOf(user: TestinyUserRef, email: string): string {
  return (user.name?.trim() || email.split('@')[0] || email).slice(0, 255)
}

/**
 * Review fix (review, 2026-11-13): makes the Testiny users this import references (a case's owner or author, a comment's
 * author) who aren't in the organisation, as deactivated Viewers, the first time each is met; never every Testiny user,
 * so one selected case adds only its own people. A user made is set on the map (`testlaneUserId`), so the case or comment
 * being converted finds it. Returns a function that takes the Testiny user ids of a page and answers how many it made.
 */
export function testinyUserCreator(input: {
  actorId: string
  orgId: string
  users: Map<number, TestinyUserRef>
  /** BUG-469: false for a job started by a project-limited API key: no user is made, each one is warned about. */
  createUsers: boolean
  /** A report row (prefixed "Warning:"). */
  warn: (message: string) => void
}): (testinyUserIds: Array<number | null | undefined>) => Promise<number> {
  const { actorId, orgId, users: map } = input
  const tried = new Set<number>()
  const madeByEmail = new Map<string, string>()
  let viewer: string | null | undefined
  return async (testinyUserIds) => {
    let created = 0
    for (const id of new Set(testinyUserIds)) {
      if (typeof id !== 'number' || tried.has(id)) continue
      tried.add(id)
      const ref = map.get(id)
      if (!ref || ref.testlaneUserId) continue
      const email = typeof ref.email === 'string' ? normalizeEmail(ref.email) : ''
      if (!email || !EMAIL.test(email) || email.length > 255) continue
      const already = madeByEmail.get(email)
      if (already) {
        ref.testlaneUserId = already
        continue
      }
      const label = `${nameOf(ref, email)} (${email}, Testiny user ${id})`
      if (!input.createUsers) {
        input.warn(
          `Warning: USER_NOT_CREATED: ${label} isn't a Testlane user and wasn't added: this import was started with an API key limited to some projects, which can't add users to the organisation. ${KEPT_AS_TEXT}`,
        )
        continue
      }
      // `users.email` is unique across organisations: the map found no user of this one, so a hit is another's.
      if (await findUserIdByEmail(email)) {
        input.warn(`Warning: OWNER_IN_OTHER_ORG: ${label} belongs to another organisation in Testlane. ${KEPT_AS_TEXT}`)
        continue
      }
      if (viewer === undefined) viewer = await viewerRoleOf(orgId)
      if (!viewer) {
        input.warn(`Warning: Testiny users who aren't in Testlane weren't created: the organisation has no Viewer role. ${KEPT_AS_TEXT}`)
        continue
      }
      try {
        const { user } = await createUser({ actorId, email, name: nameOf(ref, email), roleDefinitionId: viewer, silentInvite: true, inactive: true, importSource: 'testiny' })
        ref.testlaneUserId = user.id
        madeByEmail.set(email, user.id)
        created += 1
        input.warn(`Warning: ${label} wasn't a Testlane user, so they were added as a deactivated user (Viewer, no invitation sent).`)
      } catch (err) {
        if (!(err instanceof UserServiceError)) throw err
        const why =
          err.code === 'NON_SSO_EMAIL_WHILE_SSO_ENFORCED'
            ? 'their email is not on a sign-in (SSO) domain'
            : err.code === 'EMAIL_TAKEN'
              ? 'another organisation already uses that email'
              : err.message
        input.warn(`Warning: USER_NOT_CREATED: ${label} couldn't be added to Testlane (${why}). ${KEPT_AS_TEXT}`)
        logger.warn('[testiny-import] Testiny user not created', { code: err.code })
      }
    }
    return created
  }
}
