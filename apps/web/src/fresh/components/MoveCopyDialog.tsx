'use client'

import { useEffect, useMemo, useState } from 'react'
import { useFresh } from '../data/FreshProvider'
import type { CaseBulkScope } from '@/lib/testlane/case-client'
import { useNotifications } from '../hooks/useNotifications'
import type { BulkJobView } from '@/lib/testlane/bulk-job-client'
import { fetchRealFolders, previewBulkCases, realFolderToLocal, type BulkCasesBody } from '@/lib/testlane/case-client'
import { fetchRealProjectsWithPermission } from '@/lib/testlane/project-client'
import { DialogResizeHandles, useDialog } from './useDialog'
import { StyledSelect } from './StyledSelect'

/**
 * Move/Copy dialog (close-out Area D, move/copy slice — task 04 port).
 *
 * Supports case move/copy and folder move/copy. Every mode can target any project the user
 * can create cases in (SN-17): the server copies or moves picked cases, scoped selections
 * and folder trees, and the dialog shows its count and what comes along first.
 */
export type MoveCopySubject =
  | { kind: 'cases'; caseIds: string[]; scope?: CaseBulkScope; count?: number }
  | { kind: 'folder'; folderId: string }

interface MoveCopyDialogProps {
  open: boolean
  subject: MoveCopySubject | null
  initialMode?: 'move' | 'copy'
  onClose: () => void
  /** Called after a successful move/copy so callers can clear selection. */
  onDone?: () => void
}

interface DestOption {
  key: string
  label: string
  depth: number
  folderId: string | null
}

export function MoveCopyDialog({ open, subject, initialMode = 'move', onClose, onDone }: MoveCopyDialogProps) {
  // VF-02: target picker only — no authored content to discard; guard not registered.
  const {
    state,
    activeProject,
    projects,
    moveCases,
    copyCasesServer,
    updateFolder,
    transferFolder,
  } = useFresh()
  const { refreshJobs, refreshNotifications } = useNotifications()
  const [mode, setMode] = useState<'move' | 'copy'>(initialMode)
  const [targetProjectId, setTargetProjectId] = useState(activeProject.id)
  const [destinationFolders, setDestinationFolders] = useState(state.folders)
  const [destKey, setDestKey] = useState<string | null>(null)
  const [keepTags, setKeepTags] = useState(true)
  const [keepRequirements, setKeepRequirements] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  // BUG-166, SN-17: scoped selections, folders and copies or moves to another project show the
  // server's count (and a folder move's left-behind cases) before the user confirms.
  const [preview, setPreview] = useState<{
    count: number | null
    archivedLeftBehind: number
    recycledLeftBehind: number
    error: string | null
  }>({ count: null, archivedLeftBehind: 0, recycledLeftBehind: 0, error: null })
  // SN-17: the projects the user can create cases in (null while loading).
  const [targetProjects, setTargetProjects] = useState<Array<{ id: string; name: string }> | null>(null)
  const dialog = useDialog({ open: open && !!subject, onClose, resizable: true })

  const otherProject = targetProjectId !== activeProject.id
  const previewBody = useMemo<BulkCasesBody | null>(() => {
    if (!open || !subject) return null
    const target = otherProject ? { targetProjectId } : {}
    if (subject.kind === 'folder') {
      const tree = mode === 'copy' || otherProject
      return {
        action: mode,
        ...(mode === 'copy' ? { preset: 'copy' as const } : {}),
        scope: { folderId: subject.folderId },
        ...(tree ? { withFolders: true } : {}),
        ...target,
      }
    }
    if (!subject.scope && !otherProject) return null
    return {
      action: mode,
      ...(mode === 'copy' ? { preset: 'copy' as const } : {}),
      ...(subject.scope ? { scope: subject.scope } : { caseIds: subject.caseIds }),
      ...target,
    }
  }, [open, subject, mode, otherProject, targetProjectId])

  useEffect(() => {
    if (!previewBody) {
      setPreview({ count: null, archivedLeftBehind: 0, recycledLeftBehind: 0, error: null })
      return
    }
    let cancelled = false
    setPreview({ count: null, archivedLeftBehind: 0, recycledLeftBehind: 0, error: null })
    previewBulkCases(activeProject.id, previewBody)
      .then((result) => {
        if (!cancelled) {
          setPreview({
            count: result.count,
            archivedLeftBehind: result.archivedLeftBehind ?? 0,
            recycledLeftBehind: result.recycledLeftBehind ?? 0,
            error: null,
          })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setPreview({
            count: null,
            archivedLeftBehind: 0,
            recycledLeftBehind: 0,
            error: err instanceof Error ? err.message : 'The server did not answer.',
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [previewBody, activeProject.id])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setTargetProjects(null)
    fetchRealProjectsWithPermission('testCases.create')
      .then((list) => {
        if (!cancelled) setTargetProjects(list.map((project) => ({ id: project.id, name: project.name })))
      })
      .catch(() => {
        if (!cancelled) setTargetProjects([])
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    setMode(initialMode)
    setTargetProjectId(activeProject.id)
    setDestKey(null)
    setKeepTags(true)
    setKeepRequirements(true)
    setSubmitting(false)
  }, [open, initialMode, activeProject.id])

  useEffect(() => {
    if (!open || targetProjectId === activeProject.id) {
      setDestinationFolders(state.folders)
      return
    }
    let cancelled = false
    fetchRealFolders(targetProjectId)
      .then(({ folders }) => {
        if (!cancelled) setDestinationFolders(folders.map(realFolderToLocal))
      })
      .catch(() => {
        if (!cancelled) {
          setDestinationFolders(
            state.folders.filter((folder) => folder.projectId === targetProjectId),
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, targetProjectId, activeProject.id, state.folders])

  const options = useMemo<DestOption[]>(() => {
    const result: DestOption[] = []
    const targetName =
      targetProjects?.find((project) => project.id === targetProjectId)?.name ??
      projects.find((project) => project.id === targetProjectId)?.name ??
      activeProject.name
    const excludedFolderIds = new Set<string>()
    if (subject?.kind === 'folder' && targetProjectId === activeProject.id) {
      excludedFolderIds.add(subject.folderId)
      const queue = [subject.folderId]
      while (queue.length > 0) {
        const parentId = queue.shift() as string
        for (const child of state.folders.filter((folder) => folder.parentId === parentId)) {
          if (excludedFolderIds.has(child.id)) continue
          excludedFolderIds.add(child.id)
          queue.push(child.id)
        }
      }
    }
    const addFolderTree = (parentId: string | null, depth: number) => {
      const children = destinationFolders
        .filter(
          (folder) =>
            folder.projectId === targetProjectId &&
            (folder.parentId ?? null) === parentId &&
            !excludedFolderIds.has(folder.id),
        )
        .sort((a, b) => a.name.localeCompare(b.name))
      for (const f of children) {
        result.push({ key: f.id, label: f.name, depth, folderId: f.id })
        addFolderTree(f.id, depth + 1)
      }
    }
    result.push({
      key: '__root__',
      label: `${targetName} (project root / no folder)`,
      depth: 0,
      folderId: null,
    })
    addFolderTree(null, 1)
    return result
  }, [
    projects,
    targetProjects,
    targetProjectId,
    destinationFolders,
    subject,
    state.folders,
    activeProject.id,
    activeProject.name,
  ])

  const projectOptions = useMemo(() => {
    const others = (targetProjects ?? [])
      .filter((project) => project.id !== activeProject.id)
      .sort((a, b) => a.name.localeCompare(b.name))
    return [
      { value: activeProject.id, label: `${activeProject.name} (this project)` },
      ...others.map((project) => ({ value: project.id, label: project.name })),
    ]
  }, [targetProjects, activeProject.id, activeProject.name])

  if (!open || !subject) return null

  const dest = options.find((o) => o.key === destKey) ?? null
  const scopedMove = subject.kind === 'cases' && !!subject.scope
  const needsPreview = !!previewBody
  const countPending = needsPreview && preview.count == null && !preview.error
  const caseCount =
    subject.kind === 'cases'
      ? (preview.count ?? (scopedMove ? (subject.count ?? 0) : subject.caseIds.length))
      : (preview.count ?? 0)
  const casesLabel = `${caseCount.toLocaleString('en-US')}${countPending ? '…' : ''} case${caseCount === 1 ? '' : 's'}`
  const folderName =
    subject.kind === 'folder' ? (state.folders.find((folder) => folder.id === subject.folderId)?.name ?? 'folder') : ''
  const subjectLabel = subject.kind === 'cases' ? casesLabel : `folder “${folderName}”`
  const targetProjectName = projectOptions.find((option) => option.value === targetProjectId)?.label ?? activeProject.name
  const plainTargetName = otherProject ? targetProjectName : activeProject.name
  const destLabel = dest ? (dest.folderId ? dest.label : subject.kind === 'folder' ? 'project root' : 'No folder') : ''
  const toastLabel = otherProject ? `${plainTargetName} › ${destLabel}` : destLabel
  const canSubmit =
    !!dest &&
    !submitting &&
    !countPending &&
    !preview.error &&
    (subject.kind === 'folder' || caseCount > 0)

  /**
   * A scoped Move or Copy runs as a bulk job: the bell's Background Jobs tab shows it, and the
   * server writes its notification (topbar-menus-redesign). Refresh both when it starts and ends.
   */
  function jobNotifier() {
    let jobSeen = false
    return (job: BulkJobView) => {
      if (job.status === 'succeeded' || job.status === 'failed') {
        refreshJobs()
        refreshNotifications({ settle: true })
      } else if (!jobSeen) {
        jobSeen = true
        refreshJobs()
      }
    }
  }

  async function handleSubmit() {
    if (!dest || !subject || !canSubmit) return
    setSubmitting(true)
    let completed = false
    if (subject.kind === 'folder') {
      completed =
        mode === 'move' && !otherProject
          ? await updateFolder(subject.folderId, { parentId: dest.folderId })
          : !!(await transferFolder(
              subject.folderId,
              { mode, targetProjectId, targetParentId: dest.folderId, targetLabel: toastLabel },
              jobNotifier(),
            ))
    } else if (mode === 'move') {
      const onJobProgress = scopedMove || otherProject ? jobNotifier() : undefined
      completed = await moveCases(
        subject.caseIds,
        dest.folderId,
        targetProjectId,
        subject.scope,
        onJobProgress,
        toastLabel,
      )
    } else {
      // BUG-165/166: one server copy for picked rows and scopes alike (SN-17: any project).
      completed = await copyCasesServer(
        {
          caseIds: subject.caseIds,
          scope: subject.scope,
          preset: 'copy',
          folderId: dest.folderId,
          folderLabel: toastLabel,
          keepTags,
          keepRequirements,
          ...(otherProject ? { targetProjectId } : {}),
        },
        jobNotifier(),
      )
    }
    setSubmitting(false)
    if (completed) {
      onDone?.()
      onClose()
    }
  }

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>
            {mode === 'move' ? 'Move' : 'Copy'} {subjectLabel}
          </div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} aria-label="Close move or copy dialog" onClick={onClose}>
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body" style={{ maxHeight: '64vh', overflowY: 'auto' }}>
          <div className="exd-seg" style={{ marginBottom: 4 }}>
            <button type="button" className={`exd-seg-btn${mode === 'move' ? ' on' : ''}`} onClick={() => { setMode('move'); setDestKey(null) }}>
              Move
            </button>
            <button
              type="button"
              className={`exd-seg-btn${mode === 'copy' ? ' on' : ''}`}
              onClick={() => { setMode('copy'); setDestKey(null) }}
            >
              Copy
            </button>
          </div>

          <div className="form-field">
            <label>Project</label>
            <StyledSelect
              ariaLabel="Destination project"
              value={targetProjectId}
              options={projectOptions}
              searchable
              searchPlaceholder="Search projects…"
              onChange={(next) => {
                setTargetProjectId(next)
                setDestKey(null)
              }}
            />
            {targetProjects === null ? (
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Loading the projects you can add test cases to…</div>
            ) : null}
          </div>

          <div className="form-field">
            <label>Destination</label>
            <div className="mcd-tree">
              {options.map((o) => (
                <label
                  key={o.key}
                  className={`mcd-row${destKey === o.key ? ' on' : ''}`}
                  style={{ paddingLeft: 8 + o.depth * 16 }}
                >
                  <input
                    type="radio"
                    name="mcd-dest"
                    checked={destKey === o.key}
                    onChange={() => setDestKey(o.key)}
                  />
                  <i className={`ti ${o.folderId ? 'ti-folder' : 'ti-stack'}`} style={{ fontSize: 11, color: 'var(--text3)' }} />
                  <span>{o.label}</span>
                </label>
              ))}
            </div>
          </div>

          {subject.kind === 'cases' && mode === 'copy' && !otherProject ? (
            <div className="form-field">
              <label>Options</label>
              <label className="exd-check">
                <input type="checkbox" checked={keepTags} onChange={(e) => setKeepTags(e.target.checked)} />
                <span>Keep tags</span>
              </label>
              <label className="exd-check">
                <input
                  type="checkbox"
                  checked={keepRequirements}
                  onChange={(e) => setKeepRequirements(e.target.checked)}
                />
                <span>Keep linked requirements</span>
              </label>
              <label className="exd-check exd-disabled" title="Run history is keyed to the original case ids — copies start with no history">
                <input type="checkbox" disabled />
                <span>Keep run history — <em>not supported</em></span>
              </label>
            </div>
          ) : null}

          {preview.error ? (
            <div className="mcd-warn" role="alert" style={{ color: 'var(--fail)' }}>
              <i className="ti ti-alert-triangle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
              <span>{preview.error}</span>
            </div>
          ) : null}
          {subject.kind === 'folder' && preview.count != null ? (
            <div className="mcd-warn">
              <i className="ti ti-info-circle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
              <span>
                {preview.count.toLocaleString('en-US')} test case{preview.count === 1 ? '' : 's'} in this folder and its subfolders.
              </span>
            </div>
          ) : null}
          <div className="mcd-warn" data-testid="mcd-carry-note">
            <i className="ti ti-alert-triangle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
            <span>
              {otherProject && mode === 'copy'
                ? `${subject.kind === 'folder' ? 'The folder tree and its cases are copied. ' : ''}Copies steps, fields ${plainTargetName} uses, tags and attachments. Requirement, defect and Jira links, comments and history stay behind.`
                : otherProject && mode === 'move'
                  ? `Moving across projects assigns a new case reference and removes source-project plan and requirement links. Run history remains with its original run snapshots. Values of fields ${plainTargetName} doesn't use are dropped; attachments move with the cases.`
                  : subject.kind === 'folder' && mode === 'copy'
                    ? 'The folder tree and its cases are copied. Run history is not copied.'
                    : 'Changes are persisted immediately.'}
            </span>
          </div>
          {subject.kind === 'folder' && mode === 'move' && otherProject && preview.archivedLeftBehind + preview.recycledLeftBehind > 0 ? (
            <div className="mcd-warn" data-testid="mcd-left-behind">
              <i className="ti ti-archive" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
              <span>
                {preview.archivedLeftBehind > 0
                  ? `${preview.archivedLeftBehind.toLocaleString('en-US')} archived case${preview.archivedLeftBehind === 1 ? '' : 's'} will stay in ${activeProject.name}, No folder.`
                  : ''}
                {preview.recycledLeftBehind > 0
                  ? `${preview.archivedLeftBehind > 0 ? ' ' : ''}${preview.recycledLeftBehind.toLocaleString('en-US')} case${preview.recycledLeftBehind === 1 ? '' : 's'} in the recycle bin will stay in ${activeProject.name}.`
                  : ''}
              </span>
            </div>
          ) : null}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {submitting ? 'Working…' : mode === 'move' ? 'Move' : 'Copy'} {subject.kind === 'cases' ? subjectLabel : 'folder'}
            {dest ? ` to ${otherProject ? `${plainTargetName} › ` : ''}${dest.folderId ? dest.label : 'project root'}` : ''}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
