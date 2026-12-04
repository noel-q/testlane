'use client'

import { useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { useConfirmUnsaved } from '@/fresh/components/UnsavedChangesGuard'
import { IMPORT_JOB_ACTIVE_GUARD_ID } from '@/fresh/components/import-job-guard'
import { useFresh } from '../data/FreshProvider'

/** The import-in-progress prompt shown before leaving the project (and before switching org, WI-109). */
export const IMPORT_SWITCH_PROMPT = {
  scopeId: IMPORT_JOB_ACTIVE_GUARD_ID,
  title: 'Import in progress',
  message: "An import is still running. It'll keep going in the background, but switching "
    + "projects means you won't see its progress here anymore.",
  confirmLabel: 'Switch anyway',
  cancelLabel: 'Stay here',
  subMessage: '',
}

/**
 * Navigate, switching the active project on the way when `nextProjectId` is
 * given, behind the same guards as the project switcher: the
 * import-in-progress prompt first, then the unsaved-changes prompt.
 *
 * BUG-521: both prompts are answered before anything changes. The project is
 * switched (then the route pushed, BUG-01's order) only once the user goes
 * ahead, so "Keep editing" leaves the project, the address and the edit as they were.
 * `onCommit` (BUG-280) runs only then, first: e.g. Notifications' folder to open.
 */
export function useGoToProject() {
  const { setActiveProject } = useFresh()
  const nextRouter = useRouter()
  const confirmDiscard = useConfirmUnsaved()

  return useCallback(
    (href: string, nextProjectId?: string, onCommit?: () => void) => {
      const commit = () => {
        onCommit?.()
        if (nextProjectId) setActiveProject(nextProjectId)
        nextRouter.push(href)
      }
      const confirmUnsavedThenCommit = () => {
        if (confirmDiscard(commit)) commit()
      }
      // Import-scoped prompt first. Confirming it goes straight on, so the
      // same import registration does not immediately re-prompt (as before).
      if (confirmDiscard(commit, IMPORT_SWITCH_PROMPT)) confirmUnsavedThenCommit()
    },
    [confirmDiscard, nextRouter, setActiveProject],
  )
}
