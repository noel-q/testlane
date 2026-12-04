/**
 * user-edit.ts
 *
 * Admin › Users edit save (BUG-202): what changed between the values a user's form opened with and
 * the values being saved. Only changed fields go to `PATCH /api/users/:id`, and project access is
 * a diff: newly ticked projects are granted with the user's org role, still-ticked ones keep their
 * own project role, unticked ones lose the membership. Nothing changed means no call.
 */

import type { UpdateUserPayload } from './admin-reducer'

/** The `PATCH /api/users/:id` fields that differ from what the form opened with. */
export interface UserEditPatch {
  name?: string
  email?: string
  roleDefinitionId?: string
}

export interface EditedProject {
  id: string
  key: string
}

export interface AdminUserEdit {
  id: string
  patch: UserEditPatch
  /** Projects to grant (the server uses the user's org role after this save), then to revoke (the key names a failure). */
  addProjects: EditedProject[]
  removeProjects: EditedProject[]
  /** The saved values, for the local admin state (`admin/updateUser`). */
  local: UpdateUserPayload
}

export type AdminUserEditResult =
  | { ok: true; projectFailures: string[] }
  | { ok: false; code: string; message: string }

/**
 * The membership diff. Only projects in `shown` can change: a membership on a project the form
 * didn't list is never removed (Pitfalls, task-01).
 */
export function diffProjectAccess(input: {
  shown: readonly EditedProject[]
  openedProjectIds: ReadonlySet<string>
  allProjects: boolean
  wantedKeys: readonly string[]
}): { add: EditedProject[]; remove: EditedProject[] } {
  const wantedKeys = new Set(input.wantedKeys)
  const wanted = new Set(
    input.shown.filter((p) => input.allProjects || wantedKeys.has(p.key)).map((p) => p.id),
  )
  const add: EditedProject[] = []
  const remove: EditedProject[] = []
  for (const p of input.shown) {
    const had = input.openedProjectIds.has(p.id)
    if (wanted.has(p.id) && !had) add.push({ id: p.id, key: p.key })
    else if (!wanted.has(p.id) && had) remove.push({ id: p.id, key: p.key })
  }
  return { add, remove }
}
