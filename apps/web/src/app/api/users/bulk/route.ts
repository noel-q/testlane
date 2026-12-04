import { bulkInviteUsers } from '@testlane/db/services/user-bulk-invite'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleBulkRouteError } from '@/lib/api/errors'
import { bulkInviteUsersBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

/** 500 rows of email, names, role and project keys, with room to spare. */
const BULK_INVITE_BODY_MAX_BYTES = 2 * 1024 * 1024

/**
 * WI-111: Admin › Users, Invite from CSV. `validateOnly` checks up to 500 rows and writes nothing; otherwise
 * up to 50 rows are invited, one outcome per row. Browser session only: a leaked token must not mint accounts.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Users can be invited in bulk only from a signed-in browser session, not with an API token.')
    const body = bulkInviteUsersBodySchema.parse(await readJsonWithLimit(request, BULK_INVITE_BODY_MAX_BYTES))
    const result = await bulkInviteUsers({
      actorId: actor.id,
      validateOnly: body.validateOnly,
      silentInvite: body.silentInvite,
      rows: body.rows,
    })
    if (!body.validateOnly) scheduleMailDrain()
    return jsonSuccess(result)
  } catch (err) {
    return handleBulkRouteError(err)
  }
}
