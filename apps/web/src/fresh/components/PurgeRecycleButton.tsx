'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ConfirmDialog } from './ConfirmDialog'

export type PurgeKind = 'case' | 'run' | 'folder' | 'plan'

export const PURGE_RECYCLE_COPY: Record<PurgeKind, { title: string; message: string; confirmLabel: string; severity: 'warning' | 'danger' }> = {
  case: {
    title: 'End restore offer',
    message: 'This case will no longer be restorable from the Recycle Bin. It stays archived.',
    confirmLabel: 'Purge now',
    severity: 'warning',
  },
  run: {
    title: 'End restore offer',
    message: 'This run will no longer be restorable from the Recycle Bin. It stays archived.',
    confirmLabel: 'Purge now',
    severity: 'warning',
  },
  folder: {
    title: 'Permanently delete folder',
    message: 'This folder and its subfolders will be permanently deleted. This cannot be undone.',
    confirmLabel: 'Delete permanently',
    severity: 'danger',
  },
  plan: {
    title: 'Permanently delete plan',
    message: 'This plan will be permanently deleted. This cannot be undone.',
    confirmLabel: 'Delete permanently',
    severity: 'danger',
  },
}

/**
 * G7: with ALLOW_TRUE_PURGE on, a case or run purge deletes for good, so every kind says so.
 * Folders and plans keep their copy (their purge always deleted).
 */
export const PURGE_FINAL_COPY: Record<PurgeKind, (typeof PURGE_RECYCLE_COPY)[PurgeKind]> = {
  ...PURGE_RECYCLE_COPY,
  case: {
    title: 'Permanently delete test case',
    message:
      'This case, with its steps, versions, comments and attachments, will be permanently deleted and removed from any active runs and plans. This cannot be undone.',
    confirmLabel: 'Delete permanently',
    severity: 'danger',
  },
  run: {
    title: 'Permanently delete test run',
    message: 'This run, with all its results, comments and attachments, will be permanently deleted. This cannot be undone.',
    confirmLabel: 'Delete permanently',
    severity: 'danger',
  },
}

export function PurgeRecycleButton({
  kind,
  onConfirm,
}: {
  kind: PurgeKind
  onConfirm: () => Promise<boolean> | boolean
}) {
  const [open, setOpen] = useState(false)
  const copy = PURGE_RECYCLE_COPY[kind]
  return (
    <>
      <button
        type="button"
        className="btn"
        style={{ fontSize: 10.5, padding: '2px 7px' }}
        onClick={() => setOpen(true)}
      >
        Purge now
      </button>
      {/* Portal: plan-row actions use transform, which traps a position:fixed dialog inside the row. */}
      {open
        ? createPortal(
            <ConfirmDialog
              open
              title={copy.title}
              message={copy.message}
              confirmLabel={copy.confirmLabel}
              severity={copy.severity}
              onConfirm={() => {
                setOpen(false)
                void onConfirm()
              }}
              onCancel={() => setOpen(false)}
            />,
            document.body,
          )
        : null}
    </>
  )
}
