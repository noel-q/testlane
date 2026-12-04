'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CreateProjectModal } from '@/fresh/components/CreateProjectModal'
import { GuardedLink, useConfirmUnsaved } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { BUILTIN_ROLE_LEVELS } from '@/fresh/data/rbac'
import { useMe } from '@/fresh/hooks/useMe'
import { projectPath } from '@/fresh/lib/project-routes'
import { fetchBulkJob } from '@/lib/testlane/bulk-job-client'
import {
  archiveRealProject,
  deleteRealProject,
  fetchArchivedProjects,
  fetchProjectDeleteAvailability,
  TestlaneApiError,
  restoreRealProject,
  type ArchivedRealProject,
} from '@/lib/testlane/project-client'
import {
  AdminProjectPanel,
  adminProjectDetailsGuardId,
  adminProjectFieldsGuardId,
  adminProjectSettingsGuardId,
} from '../AdminProjectPanel'
import { AdminPageShell } from '../AdminPageShell'
import {
  AdminModal,
  AdminRowMenu,
  AdminRowMenuButton,
  AdminSearchInput,
  AdminTable,
  AdminToolbar,
  useAdminRowMenu,
} from '../admin-ui'
import { ListPager } from '../../ListPager'

/** WI-122: Test Cases' default. */
const DEFAULT_PAGE_SIZE = 25

type ProjectsView = 'active' | 'archived'

/** How often an open page checks a project delete job; the jobs panel shows its progress meanwhile. */
const DELETE_POLL_MS = 2500

function formatArchivedOn(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function AdminProjectsPageContent() {
  const { projects, refreshProjects, notifyError } = useFresh()
  const { me } = useMe()
  // WI-102: archive and restore are org-admin actions (Administrator or Super Admin).
  const orgAdmin = me !== null && me.roleLevel <= BUILTIN_ROLE_LEVELS.Administrator
  const [view, setView] = useState<ProjectsView>('active')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [createOpen, setCreateOpen] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [panelMaximized, setPanelMaximized] = useState(false)
  const rowMenu = useAdminRowMenu()
  const confirmUnsaved = useConfirmUnsaved()
  const [archived, setArchived] = useState<ArchivedRealProject[] | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<{ id: string; name: string; key: string } | null>(null)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // WI-102: Delete shows only when the environment allows it and the caller holds Delete projects (WI-140).
  const [deleteAllowed, setDeleteAllowed] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string; key: string } | null>(null)
  const [deleteTyped, setDeleteTyped] = useState('')
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  /** Set synchronously while a delete starts: two quick Enter presses see it before `deleting` re-renders. */
  const startingDeleteRef = useRef(false)
  /** False once the page is left: a job follow-up stops polling and touches no state. */
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadArchived = useCallback(async () => {
    try {
      setArchived(await fetchArchivedProjects())
    } catch (err) {
      setArchived([])
      notifyError(err instanceof TestlaneApiError ? err.message : 'Failed to load archived projects.')
    }
  }, [notifyError])

  useEffect(() => {
    if (view === 'archived' && orgAdmin) void loadArchived()
  }, [view, orgAdmin, loadArchived])

  useEffect(() => {
    if (!orgAdmin) return
    let alive = true
    fetchProjectDeleteAvailability()
      .then((allowed) => { if (alive) setDeleteAllowed(allowed) })
      .catch(() => { if (alive) setDeleteAllowed(false) })
    return () => { alive = false }
  }, [orgAdmin])

  // The job removes its own row with the project, so 404 JOB_NOT_FOUND means it finished. Admin has no
  // bell: the jobs panel (in the app) and Admin › Background Jobs show the job, and the bell its notification.
  const followDelete = useCallback(
    async (jobId: string) => {
      for (;;) {
        await new Promise((resolve) => window.setTimeout(resolve, DELETE_POLL_MS))
        if (!mountedRef.current) return
        try {
          const job = await fetchBulkJob(jobId)
          if (job.status === 'failed') break
        } catch (err) {
          if (!(err instanceof TestlaneApiError && err.code === 'JOB_NOT_FOUND')) {
            console.warn('[testlane] project delete: polling stopped', err)
          }
          break
        }
      }
      if (mountedRef.current) void loadArchived()
    },
    [loadArchived],
  )

  const rows = useMemo(
    () =>
      view === 'active'
        ? projects.map((p) => ({ id: p.id, name: p.name, key: p.key, description: p.description ?? null }))
        : (archived ?? []).map((p) => ({ id: p.id, name: p.name, key: p.slug.toUpperCase(), description: p.description })),
    [view, projects, archived],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(
      (p) => p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q),
    )
  }, [rows, search])

  // A page past the end (the filtered list shrank) falls back to the last page.
  const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  const selectedProject = selectedProjectId && view === 'active'
    ? projects.find((p) => p.id === selectedProjectId) ?? null
    : null
  const archivedById = useMemo(() => new Map((archived ?? []).map((p) => [p.id, p])), [archived])

  function handleSearch(v: string) {
    setSearch(v)
    setPage(1)
    rowMenu.close()
  }

  function handleView(next: ProjectsView) {
    if (next === view) return
    leavePanel(() => {
      setView(next)
      setPage(1)
      rowMenu.close()
      handleClosePanel()
    })
  }

  // WI-23: a row opens its project in the side panel beside the list (not maximised); the same
  // row again closes it; another row switches the panel and keeps its maximised state. Archived
  // rows don't open it: its tabs read project routes, which refuse an archived project (WI-102).
  function handleRowClick(projectId: string) {
    if (view !== 'active') return
    leavePanel(() => {
      if (selectedProjectId === projectId) handleClosePanel()
      else setSelectedProjectId(projectId)
    })
  }

  function handleClosePanel() {
    setSelectedProjectId(null)
    setPanelMaximized(false)
  }

  // BUG-219, WI-145: switching or closing the panel drops its unsaved Details, Settings and Custom
  // fields edits, so it asks the panel's three guards first, as Admin › User Management does.
  function leavePanel(go: () => void) {
    if (!selectedProjectId) {
      go()
      return
    }
    const scopeId = [
      adminProjectSettingsGuardId(selectedProjectId),
      adminProjectDetailsGuardId(selectedProjectId),
      adminProjectFieldsGuardId(selectedProjectId),
    ]
    if (confirmUnsaved(go, { scopeId })) go()
  }

  async function confirmArchive() {
    if (!archiveTarget) return
    setBusy(true)
    setArchiveError(null)
    try {
      await archiveRealProject(archiveTarget.id)
      if (selectedProjectId === archiveTarget.id) handleClosePanel()
      setArchiveTarget(null)
      // The archived project leaves the list; if it was the active project, the store picks another.
      await refreshProjects()
    } catch (err) {
      setArchiveError(err instanceof TestlaneApiError ? err.message : 'Failed to archive the project.')
    } finally {
      setBusy(false)
    }
  }

  const deleteKeyMatches = !!deleteTarget && deleteTyped.trim().toUpperCase() === deleteTarget.key.toUpperCase()

  async function confirmDelete() {
    if (!deleteTarget || !deleteKeyMatches || startingDeleteRef.current) return
    startingDeleteRef.current = true
    setDeleting(true)
    setDeleteError(null)
    try {
      const { jobId } = await deleteRealProject(deleteTarget.id, deleteTyped.trim())
      if (!mountedRef.current) return
      const removedId = deleteTarget.id
      setArchived((list) => (list ?? []).filter((p) => p.id !== removedId))
      setDeleteTarget(null)
      void followDelete(jobId)
    } catch (err) {
      // A refusal (running job, held cases, storage) keeps the dialog open with its message.
      if (mountedRef.current) setDeleteError(err instanceof TestlaneApiError ? err.message : 'Failed to start the delete.')
    } finally {
      startingDeleteRef.current = false
      if (mountedRef.current) setDeleting(false)
    }
  }

  async function handleRestore(projectId: string) {
    rowMenu.close()
    try {
      await restoreRealProject(projectId)
      await Promise.all([refreshProjects(), loadArchived()])
    } catch (err) {
      notifyError(err instanceof TestlaneApiError ? err.message : 'Failed to restore the project.')
      void loadArchived()
    }
  }

  const menuRow = rowMenu.menu ? rows.find((r) => r.id === rowMenu.menu?.id) ?? null : null
  const columns = (view === 'active' ? 3 : 4) + (orgAdmin ? 1 : 0)

  return (
    <AdminPageShell title="Projects">
      <div className={`admin-projects-layout${selectedProject ? ' panel-open' : ''}${panelMaximized ? ' panel-maximized' : ''}`}>
        <div className="admin-projects-main">
          <AdminToolbar
            left={
              <>
                <button type="button" className="btn btn-p admin-btn-fit" onClick={() => setCreateOpen(true)}>
                  + Create a new project
                </button>
                {orgAdmin ? (
                  <div className="exd-seg" role="group" aria-label="Show projects">
                    <button
                      type="button"
                      className={`exd-seg-btn${view === 'active' ? ' on' : ''}`}
                      aria-pressed={view === 'active'}
                      onClick={() => handleView('active')}
                    >
                      Active
                    </button>
                    <button
                      type="button"
                      className={`exd-seg-btn${view === 'archived' ? ' on' : ''}`}
                      aria-pressed={view === 'archived'}
                      onClick={() => handleView('archived')}
                    >
                      Archived
                    </button>
                  </div>
                ) : null}
              </>
            }
            right={<AdminSearchInput value={search} onChange={handleSearch} />}
          />

          <AdminTable>
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                {view === 'active' ? <th>Description</th> : (
                  <>
                    <th>Archived on</th>
                    <th>Archived by</th>
                  </>
                )}
                {orgAdmin ? <th style={{ width: 28 }} aria-label="Actions" /> : null}
              </tr>
            </thead>
            <tbody>
              {view === 'archived' && archived === null ? (
                <tr><td colSpan={columns} className="admin-muted">Loading archived projects…</td></tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={columns} className="admin-muted" style={{ textAlign: 'center', padding: '18px 0' }}>
                    {view === 'archived' ? 'No archived projects.' : 'No projects match.'}
                  </td>
                </tr>
              ) : pageItems.map((p) => (
                <tr
                  key={p.id}
                  className={selectedProjectId === p.id ? 'sel' : ''}
                  onClick={() => handleRowClick(p.id)}
                  style={view === 'active' ? { cursor: 'pointer' } : undefined}
                >
                  {view === 'active' ? (
                    <td onClick={(e) => e.stopPropagation()}>
                      <GuardedLink href={projectPath(p.key, 'dashboard')}>{p.name}</GuardedLink>
                    </td>
                  ) : (
                    <td>{p.name}</td>
                  )}
                  <td style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>{p.key}</td>
                  {view === 'active' ? (
                    <td className="admin-muted">{p.description ?? '—'}</td>
                  ) : (
                    <>
                      <td>{formatArchivedOn(archivedById.get(p.id)?.archivedAt ?? null)}</td>
                      <td>{archivedById.get(p.id)?.archivedBy?.name ?? '—'}</td>
                    </>
                  )}
                  {orgAdmin ? (
                    <td style={{ width: 28, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                      <AdminRowMenuButton label={`Actions for ${p.name}`} onClick={(e) => rowMenu.toggle(p.id, e)} />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </AdminTable>

          <ListPager
            page={safePage}
            pageSize={pageSize}
            rowCount={pageItems.length}
            total={filtered.length}
            hasNext={safePage * pageSize < filtered.length}
            onPage={setPage}
            onPageSize={(size) => { setPageSize(size); setPage(1) }}
          />
        </div>

        {selectedProject ? (
          <AdminProjectPanel
            project={selectedProject}
            maximized={panelMaximized}
            onToggleMaximize={() => setPanelMaximized((m) => !m)}
            onClose={() => leavePanel(handleClosePanel)}
          />
        ) : null}
      </div>

      {menuRow ? (
        <AdminRowMenu menu={rowMenu.menu} onClose={rowMenu.close}>
          {view === 'active' ? (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                rowMenu.close()
                const target = { id: menuRow.id, name: menuRow.name, key: menuRow.key }
                const openArchive = () => {
                  setArchiveError(null)
                  setArchiveTarget(target)
                }
                // Archiving the open project closes its panel (BUG-219).
                if (target.id === selectedProjectId) leavePanel(openArchive)
                else openArchive()
              }}
            >
              <i className="ti ti-archive" /> Archive
            </button>
          ) : (
            <>
              <button type="button" className="ctx-item" onClick={() => void handleRestore(menuRow.id)}>
                <i className="ti ti-restore" /> Restore
              </button>
              {deleteAllowed ? (
                <>
                  <div className="ctx-sep" />
                  <button
                    type="button"
                    className="ctx-item ctx-item-danger"
                    onClick={() => {
                      rowMenu.close()
                      setDeleteTyped('')
                      setDeleteError(null)
                      setDeleteTarget({ id: menuRow.id, name: menuRow.name, key: menuRow.key })
                    }}
                  >
                    <i className="ti ti-trash" /> Delete
                  </button>
                </>
              ) : null}
            </>
          )}
        </AdminRowMenu>
      ) : null}

      <AdminModal
        open={!!archiveTarget}
        title={`Archive ${archiveTarget?.name ?? 'project'}?`}
        onClose={() => { if (!busy) setArchiveTarget(null) }}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setArchiveTarget(null)} disabled={busy}>Cancel</button>
            <button type="button" className="btn btn-p" disabled={busy} onClick={() => void confirmArchive()}>
              {busy ? 'Archiving…' : 'Archive project'}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
          It disappears for everyone until an administrator restores it.
        </p>
        <p style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.55 }}>
          Nothing in <strong>{archiveTarget?.key}</strong> is deleted: its test cases, runs, plans and files stay as they
          are, and Restore in the Archived view brings it back unchanged.
        </p>
        {archiveError ? <div className="admin-form-error" role="alert">{archiveError}</div> : null}
      </AdminModal>

      <AdminModal
        open={!!deleteTarget}
        title={`Delete ${deleteTarget?.name ?? 'project'}?`}
        onClose={() => { if (!deleting) setDeleteTarget(null) }}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setDeleteTarget(null)} disabled={deleting}>Cancel</button>
            <button
              type="button"
              className="btn"
              style={{ background: 'var(--fail)', color: 'var(--on-accent)', border: 'none' }}
              disabled={!deleteKeyMatches || deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? 'Deleting…' : 'Delete project'}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
          This permanently deletes the project and everything in it: test cases, runs, plans, results, comments and
          files. It can&apos;t be undone.
        </p>
        <div className="form-field">
          <label htmlFor="delete-project-key">Type {deleteTarget?.key} to confirm</label>
          <input
            id="delete-project-key"
            value={deleteTyped}
            autoComplete="off"
            onChange={(e) => setDeleteTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void confirmDelete() }}
          />
        </div>
        {deleteError ? <div className="admin-form-error" role="alert">{deleteError}</div> : null}
      </AdminModal>

      <CreateProjectModal open={createOpen} onClose={() => setCreateOpen(false)} redirectOnCreate={false} />
    </AdminPageShell>
  )
}
