/**
 * Who may edit the break-glass Testlane Admin account (BUG-201). A Super Admin may change its role and
 * name; nobody may disable it, and nobody below Super Admin may edit it at all. Keyed on the seed
 * id, never the email or name, so a rename weakens nothing. Its email and Remove have their own
 * guards in UserService.
 */
import { ids } from '../seed/ids'
import { isSuperAdminLevel } from './assert-min-role'

export const BREAK_GLASS_DISABLE_MESSAGE =
  'This break-glass account cannot be disabled. Its password is managed by `DEMO_USER_PASSWORD`.'
export const BREAK_GLASS_EDIT_MESSAGE = 'Only a Super Admin can edit this break-glass account.'

/** The refusal message for this edit, or null when it may go ahead. */
export function breakGlassEditRefusal(input: {
  userId: string
  actorLevel: number
  patch: { isActive?: boolean }
}): string | null {
  if (input.userId !== ids.users.demoAdmin) return null
  if (input.patch.isActive === false) return BREAK_GLASS_DISABLE_MESSAGE
  if (!isSuperAdminLevel(input.actorLevel)) return BREAK_GLASS_EDIT_MESSAGE
  return null
}
