import { hasImportWrite } from '@testlane/db/import/import-fields'
import { getEffectiveOrgPermissions } from '@testlane/db/rbac/assert-min-role'
import { hasPermission } from '@testlane/db/rbac/permissions'
import { canSetOrgWideFieldSettings } from '@testlane/db/services/custom-field'
import { pdfRowCapForActor } from '@testlane/db/services/organisation'
import { getUserProfile } from '@testlane/db/services/user'
import { isS3Configured } from '@testlane/db/storage/s3-config'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * WI-90 — who the caller is: id, name, email, org role and level, org id, and whether they may import
 * (`canImport`, the import gate). Identity comes from `resolveSessionActor` alone. BUG-234 adds
 * `hasPassword` (the account has a Testlane password; SSO invites don't). WI-109: `orgId` is the effective
 * org; `homeOrgId`, `isSuperAdmin`, `org`. WI-110: `canCreateApiTokens`, the org role holds Create own API
 * keys (it describes the user, so it is true with a token too; the key routes still refuse a token).
 * BUG-209: `roleDefinitionId`, the caller's own org role id, so the admin pages follow a role change
 * without a new sign-in. WI-188: with an API key, `apiKey: { access, projectIds }` (null = all projects), so
 * a script can check what its key may do; absent for a browser session. WI-202: `canSetOrgWideFieldSettings`,
 * whether the caller may change Add automatically in new projects or make a custom field required on all active
 * projects (Super Admin, or an org role holding Manage custom fields for all projects). WI-119: `avatarUrl`, where
 * to fetch the caller's profile photo (null = initials), and `avatarUploadsEnabled`, whether this server stores
 * photos (attachment storage configured). WI-219: `pdfRowCap`, the effective org's PDF export row limit (the most rows one
 * list PDF holds), so the export drawer can say it. Additive only.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const profile = await getUserProfile(actor.id)
    if (!profile) throw new Error('UNAUTHORIZED')
    const canImport = await hasImportWrite(actor.id)
    const orgPermissions = await getEffectiveOrgPermissions(actor.id)
    const canCreateApiTokens = orgPermissions ? hasPermission(orgPermissions, 'apiKeys', 'create') : false
    const canSetOrgWide = await canSetOrgWideFieldSettings(actor.id)
    const pdfRowCap = await pdfRowCapForActor(actor.id)
    return jsonSuccess({
      id: profile.id,
      name: profile.name,
      email: profile.email,
      role: profile.roleName,
      roleLevel: profile.roleLevel,
      roleDefinitionId: profile.roleDefinitionId,
      orgId: profile.orgId,
      canImport,
      hasPassword: profile.hasPassword,
      // WI-109: orgId above is the effective org; these say whose it is.
      homeOrgId: profile.homeOrgId,
      isSuperAdmin: profile.isSuperAdmin,
      org: profile.org,
      canCreateApiTokens,
      canSetOrgWideFieldSettings: canSetOrgWide,
      pdfRowCap,
      avatarUrl: profile.avatarUrl,
      avatarUploadsEnabled: isS3Configured(),
      // N-WI-22: support standing (tier and lead), or null.
      support: profile.support,
      ...(actor.tokenAccess ? { apiKey: actor.tokenAccess } : {}),
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
