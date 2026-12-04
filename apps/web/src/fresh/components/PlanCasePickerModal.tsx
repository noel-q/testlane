'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CasePicker } from './CasePicker'
import { DialogResizeHandles, useDialog } from './useDialog'
import type { CaseSelection } from '../lib/case-selection'
import { applySelectionToPlanQueries, selectionFromPlanQueries } from '../lib/plan-selection'
import { newId, type TestQuery } from '../data/demo-model'
import { previewRealPlanQueries } from '@/lib/testlane/plan-client'

const COUNT_DEBOUNCE_MS = 300

interface PlanCasePickerModalProps {
  open: boolean
  projectId: string
  /** The plan's queries as edited; the tree is seeded from its Folder and Static ones when it opens. */
  queries: TestQuery[]
  /** Each query's full count from the screen's preview, for the "isn't shown here" lines. */
  countsByQueryId?: Record<string, number>
  /** Called once per Apply, only when the queries changed. */
  onApply: (next: TestQuery[]) => void
  onClose: () => void
}

/**
 * Select cases and folders (plan-tree-picker task-03, N-WI-8 and N-BUG-25): the shared CasePicker in plan mode
 * over the whole project, read from the server a folder or a search at a time. Ticked folders land in the
 * plan's Folder queries, ticked cases in its Static queries; one save per Apply, never one per tick.
 */
export function PlanCasePickerModal(props: PlanCasePickerModalProps) {
  if (!props.open) return null
  // Mounted only while open, so each open seeds from the queries as they are now.
  return <PlanCasePickerDialog {...props} />
}

function PlanCasePickerDialog({ projectId, queries: openedWith, countsByQueryId, onApply, onClose }: PlanCasePickerModalProps) {
  // The queries as they were when the dialog opened: the seed, the count and Apply all work from them.
  const [queries] = useState(openedWith)
  const [seed] = useState(() => selectionFromPlanQueries(queries))
  const before = seed.selection
  const [after, setAfter] = useState<CaseSelection>(before)
  const [count, setCount] = useState<number | null>(null)
  const [counting, setCounting] = useState(true)
  const [countFailed, setCountFailed] = useState(false)
  const countToken = useRef(0)

  // What Apply would save; ids of new groups don't matter to the count.
  const preview = useMemo(
    () => applySelectionToPlanQueries(queries, before, after, () => 'tq-preview'),
    [queries, before, after],
  )

  useEffect(() => {
    const token = ++countToken.current
    setCounting(true)
    const handle = window.setTimeout(() => {
      previewRealPlanQueries(projectId, preview)
        .then((res) => {
          if (countToken.current !== token) return
          setCount(res.total ?? res.caseIds.length)
          setCountFailed(false)
        })
        .catch(() => {
          if (countToken.current !== token) return
          setCountFailed(true)
        })
        .finally(() => {
          if (countToken.current === token) setCounting(false)
        })
    }, COUNT_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [projectId, preview])

  function handleApply() {
    const next = applySelectionToPlanQueries(queries, before, after, () => newId('tq'))
    if (next !== queries) onApply(next)
    onClose()
  }

  const dialog = useDialog({ open: true, onClose, resizable: true, initialMaximized: true })

  const skipped = seed.skippedQueryIds
    .map((id) => queries.find((q) => q.id === id))
    .filter((q): q is TestQuery => !!q)
    .map((q) => {
      const n = countsByQueryId?.[q.id] ?? (q.type === 'static' ? new Set(q.caseIds ?? []).size : undefined)
      const size = n === undefined ? `${(q.folderIds ?? []).length.toLocaleString('en-US')} folders` : `${n.toLocaleString('en-US')} cases`
      return { id: q.id, text: `${q.title} (${size}) isn't shown here: it holds more than the tree can edit at once. Edit it on its card.` }
    })

  const status = counting
    ? 'Counting…'
    : countFailed
      ? "Couldn't count the cases."
      : count === null
        ? ''
        : `The plan will hold ${count.toLocaleString('en-US')} case${count === 1 ? '' : 's'}.`

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={{ ...dialog.dialogStyle, display: 'flex', flexDirection: 'column' }} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Select cases and folders</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" onClick={onClose} aria-label="Close">
              <i className="ti ti-x" aria-hidden />
            </button>
          </div>
        </div>

        <div className="create-body" style={{ padding: 0, display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {skipped.length > 0 ? (
            <div className="cp-notice" role="status">
              {skipped.map((s) => (
                <div key={s.id}>{s.text}</div>
              ))}
            </div>
          ) : null}
          <CasePicker projectId={projectId} mode="plan" value={after} onChange={setAfter} autoFocus />
        </div>

        <div className="create-foot" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 11.5, color: countFailed && !counting ? 'var(--fail)' : 'var(--text3)' }} aria-live="polite">
            {status}
          </span>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button type="button" className="btn" onClick={onClose}>Cancel</button>
            <button type="button" className="btn btn-p" onClick={handleApply}>Apply</button>
          </div>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
