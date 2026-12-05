'use client'

import { FolderKanban } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { useGoToProject } from '../hooks/useGoToProject'
import { useRealProjectRole } from '../hooks/useRealProjectRole'
import { BUILTIN_ROLE_LEVELS } from '../data/rbac'
import { useFresh } from '../data/FreshProvider'
import { clearServerStateCache } from '../data/server-state-cache'
import { ConfirmDialog } from './ConfirmDialog'
import { CreateProjectModal } from './CreateProjectModal'
import { DEFAULT_PROJECT_KEY, projectPath, switchProjectPath } from '../lib/project-routes'
import {
  cloneRealProject,
  DEMO_PROJECT_ID,
  fetchWorkspaceResetAvailability,
  TestlaneApiError,
  fetchResetPreview,
  resetRealProjectData,
  resetRealTestData,
  resetRealWorkspace,
  type WorkspaceResetCounts,
  type WorkspaceResetScope,
} from '@/lib/testlane/project-client'
import { isQueuedBulkJob } from '@/lib/testlane/bulk-job-client'

type ResetKind = 'full' | 'project' | 'test-data'

/** BUG-169: the confirmation leads with what the reset deletes, naming only the kinds it can hit that aren't zero. */
function resetCountsSentence(kind: ResetKind, counts: WorkspaceResetCounts): string {
  const n = (value: number, one: string, many: string) => `${value.toLocaleString('en-GB')} ${value === 1 ? one : many}`
  const parts = [
    kind === 'full' && counts.projects > 0 ? n(counts.projects, 'project', 'projects') : null,
    counts.testCases > 0 ? n(counts.testCases, 'test case', 'test cases') : null,
    counts.testRuns > 0 ? n(counts.testRuns, 'run', 'runs') : null,
    counts.testPlans > 0 ? n(counts.testPlans, 'plan', 'plans') : null,
    counts.folders > 0 ? n(counts.folders, 'folder', 'folders') : null,
    kind === 'full' && counts.users > 0 ? n(counts.users, 'user', 'users') : null,
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return 'This deletes no test cases, runs, plans or folders.'
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `This deletes ${list}.`
}

export function ProjectSwitcher() {
  const {
    activeProject,
    projects,
    updateProject,
    deleteProject,
    notifyError,
    notifyInfo,
  } = useFresh()
  const goToProject = useGoToProject()
  const pathname = usePathname()
  const [open, setOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const [cloning, setCloning] = useState(false)
  const [resetting, setResetting] = useState<ResetKind | null>(null)
  /** BUG-169: the reset whose counts are loading; its item is busy and every reset item disabled meanwhile. */
  const [previewing, setPreviewing] = useState<ResetKind | null>(null)
  const [resetAllowed, setResetAllowed] = useState(false)
  const [confirm, setConfirm] = useState<{
    title: string
    message: string
    confirmLabel: string
    confirmPhrase?: string
    onConfirm: () => void
  } | null>(null)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(-1)
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // F10: filter the in-memory list by name or key, anywhere, any case.
  const needle = query.trim().toLowerCase()
  const shown = needle
    ? projects.filter((p) => p.name.toLowerCase().includes(needle) || p.key.toLowerCase().includes(needle))
    : projects

  // WI-109: each org's own DP (the seed's in Testlane Development Organisation); an org without one has no button.
  const demoProject = projects.find((p) => p.source === 'real' && (p.id === DEMO_PROJECT_ID || p.key === 'DP'))
  // WI-13: decided by the org role's level (the server's isOrgAdminLevel rule), never its name:
  // the JWT's roleName is fixed at sign-in, so a rename hid the menu. Not an admin while loading.
  const { orgLevel, canManageProjects } = useRealProjectRole(activeProject?.id)
  const canResetWorkspace = orgLevel !== null && orgLevel <= BUILTIN_ROLE_LEVELS.Administrator
  /** BUG-169: the full reset is Super Admin only on the server; hide it from everyone else. */
  const canFullReset = orgLevel !== null && orgLevel <= BUILTIN_ROLE_LEVELS['Super Admin']

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
        setRenamingId(null)
        setDraftName('')
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  // Opening the switcher starts a fresh search, focused.
  useEffect(() => {
    if (!open) return
    setQuery('')
    setHighlight(-1)
    searchRef.current?.focus()
  }, [open])

  useEffect(() => {
    if (highlight < 0) return
    listRef.current
      ?.querySelectorAll<HTMLElement>('.proj-item')
      [highlight]?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (renamingId) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight((h) => Math.min(h + 1, shown.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((h) => Math.max(h - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = shown[highlight]
      if (target) handleSelect(target.id)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (query) {
        setQuery('')
        setHighlight(-1)
      } else {
        close()
      }
    }
  }

  useEffect(() => {
    if (open && renamingId && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [open, renamingId])

  useEffect(() => {
    if (!canResetWorkspace) {
      setResetAllowed(false)
      return
    }
    let cancelled = false
    void fetchWorkspaceResetAvailability().then((allowed) => {
      if (!cancelled) setResetAllowed(allowed)
    })
    return () => {
      cancelled = true
    }
  }, [canResetWorkspace])

  function close() {
    setOpen(false)
    setRenamingId(null)
    setDraftName('')
  }

  function handleSelect(projectId: string) {
    const project = projects.find((p) => p.id === projectId)
    if (!project) return
    goToProject(switchProjectPath(pathname, project.key), projectId)
    close()
  }

  function handleRename(projectId: string) {
    const name = draftName.trim()
    if (!name) return
    updateProject(projectId, { name })
    close()
  }

  function handleDelete(projectId: string, projectName: string) {
    const msg =
      projects.length <= 1
        ? `Delete "${projectName}"? A new default project will be created because at least one project must exist.`
        : `Delete "${projectName}" and all its folders, cases, and runs? This cannot be undone.`
    setConfirm({
      title: 'Delete project',
      message: msg,
      confirmLabel: 'Delete all data',
      confirmPhrase: projectName,
      onConfirm: () => {
        setConfirm(null)
        const remaining = projects.filter((p) => p.id !== projectId)
        const wasActive = projectId === activeProject?.id
        deleteProject(projectId)
        close()
        if (wasActive) {
          goToProject(switchProjectPath(pathname, remaining[0]?.key ?? DEFAULT_PROJECT_KEY))
        }
      },
    })
  }

  function startRename(projectId: string, currentName: string) {
    setRenamingId(projectId)
    setDraftName(currentName)
  }

  // "Add demo project" (clone-current-project, client-only) is gone — real
  // projects replaced the old client-only demo-project model, and the
  // data-layer refactor removed `addDemoProject()`/the local fallback
  // entirely. "Create Demo Project" deep-clones the real seeded DP project
  // via POST /api/projects/:id/clone (see ProjectCloneService.ts).
  function reloadAfterReset() {
    // Clear the local cache too (local-only fields can reference deleted rows),
    // then reload from the server-authoritative state. The flag it sets stops the pagehide flush
    // writing the old state back (WI-109).
    clearServerStateCache()
    window.location.assign('/')
  }

  /** BUG-169: open a reset's confirmation only once the server has counted what it would delete. */
  async function openResetConfirm(kind: ResetKind) {
    if (resetting || previewing) return
    if (kind === 'project' && (!activeProject || activeProject.source !== 'real')) return
    setPreviewing(kind)
    try {
      const counts = await fetchResetPreview(resetScope(kind))
      showResetConfirm(kind, counts, false)
    } catch (err) {
      notifyError(err instanceof TestlaneApiError ? err.message : 'Could not count what the reset would delete.')
    } finally {
      setPreviewing(null)
    }
  }

  function resetScope(kind: ResetKind): WorkspaceResetScope {
    return kind === 'project' ? { projectId: activeProject!.id } : kind === 'full' ? 'full' : 'test-data'
  }

  function showResetConfirm(kind: ResetKind, counts: WorkspaceResetCounts, changed: boolean) {
    const lead = `${changed ? 'The data changed since you opened this. ' : ''}${resetCountsSentence(kind, counts)}`
    const copy =
      kind === 'full'
        ? {
            title: 'Reset workspace',
            rest: 'Every project and its data (including clones and anything you created) goes, then Testlane restores Demo Project (with demo data) and Web App, Mobile App, Admin Portal, Payments API and Billing (empty). The Audit Trail is kept. This cannot be undone.',
            phrase: 'RESET WORKSPACE',
          }
        : kind === 'project'
          ? {
              title: 'Reset project data',
              rest: `With them go this project's requirements, defects, attachments, report shares, schedules, dashboard customisation and reference counters. The project itself, its members and roles, custom-field assignments, users, global settings and the Audit Trail are kept.${activeProject?.id === demoProject?.id ? ' Demo Project sample test data will be restored immediately.' : ''} This cannot be undone.`,
              phrase: activeProject?.name ?? '',
            }
          : {
              title: 'Reset test data',
              rest: 'With them go requirements, defects, attachments, report shares, schedules, dashboard customisation and reference counters, from every active project. Archived projects are left as they are. All projects, users, project memberships, role definitions, custom-field definitions and assignments, API keys and the Audit Trail are kept. Demo Project sample test data will be restored immediately. This cannot be undone.',
              phrase: 'RESET TEST DATA',
            }
    setConfirm({
      title: copy.title,
      message: `${lead} ${copy.rest}`,
      confirmLabel: 'Delete all data',
      confirmPhrase: copy.phrase,
      onConfirm: () => {
        setConfirm(null)
        void runReset(kind, counts)
      },
    })
  }

  async function runReset(kind: ResetKind, counts: WorkspaceResetCounts) {
    if (kind === 'project' && (!activeProject || activeProject.source !== 'real')) return
    setResetting(kind)
    close()
    try {
      if (kind === 'full') await resetRealWorkspace(counts)
      else if (kind === 'project') await resetRealProjectData(activeProject!.id, counts)
      else await resetRealTestData(counts)
      reloadAfterReset()
    } catch (err) {
      setResetting(null)
      // BUG-169: something changed after the preview; show the new numbers and ask again.
      const fresh = (err instanceof TestlaneApiError && err.code === 'RESET_COUNTS_CHANGED'
        ? (err.details as { counts?: WorkspaceResetCounts } | undefined)?.counts
        : undefined)
      if (fresh) {
        showResetConfirm(kind, fresh, true)
        return
      }
      const fallback =
        kind === 'full' ? 'Failed to reset the workspace.' : kind === 'project' ? 'Failed to reset this project.' : 'Failed to reset test data.'
      notifyError(err instanceof TestlaneApiError ? err.message : fallback)
    }
  }

  async function handleCloneDemoProject() {
    if (!demoProject || cloning) return
    setCloning(true)
    close()
    try {
      const cloned = await cloneRealProject(demoProject.id)
      // BUG-274: a large Demo Project is copied by a background job; the bell opens it when it's ready.
      if (isQueuedBulkJob(cloned)) {
        notifyInfo("Creating the demo project copy in the background. It opens from the bell when it's ready.")
        setCloning(false)
        return
      }
      window.location.assign(projectPath(cloned.slug.toUpperCase(), 'dashboard'))
    } catch (err) {
      notifyError(err instanceof TestlaneApiError ? err.message : 'Failed to create demo project copy.')
      setCloning(false)
    }
  }

  return (
    <>
      <div className="proj-switcher" ref={ref}>
        <button type="button" className="proj-btn" onClick={() => setOpen((v) => !v)}>
          <FolderKanban size={15} aria-hidden style={{ color: 'var(--text3)', flexShrink: 0 }} />
          <span className="pn">{activeProject?.name ?? 'Project'}</span>
          <i className="ti ti-chevron-down" />
        </button>
        {open ? (
          <div className="proj-dd open">
            <div className="proj-dd-hd">
              {needle ? `Switch project (${shown.length} of ${projects.length})` : 'Switch project'}
            </div>
            <div className="proj-dd-search">
              <i className="ti ti-search" />
              <input
                ref={searchRef}
                value={query}
                placeholder="Search projects"
                aria-label="Search projects"
                onChange={(e) => {
                  setQuery(e.target.value)
                  setHighlight(-1)
                }}
                onKeyDown={onSearchKeyDown}
              />
            </div>
            <div className="proj-dd-list" ref={listRef}>
            {shown.length === 0 ? (
              <div className="proj-dd-empty">No projects match this search.</div>
            ) : null}
            {shown.map((project, index) => (
              <div key={project.id} className="proj-row">
                {renamingId === project.id ? (
                  <div className="proj-form" style={{ flex: 1 }}>
                    <input
                      ref={inputRef}
                      className="proj-form-input"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleRename(project.id)
                        if (e.key === 'Escape') close()
                      }}
                    />
                    <div className="proj-form-actions">
                      <button type="button" className="proj-form-btn" onClick={close}>Cancel</button>
                      <button type="button" className="proj-form-btn primary" onClick={() => handleRename(project.id)}>Save</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`proj-item${project.id === activeProject?.id ? ' active' : ''}${index === highlight ? ' hl' : ''}`}
                      aria-current={project.id === activeProject?.id ? 'true' : undefined}
                      onClick={() => handleSelect(project.id)}
                    >
                      <FolderKanban size={14} aria-hidden />
                      <span className="proj-item-name">{project.name}</span>
                      <span className="proj-item-key">{project.key}</span>
                    </button>
                    {project.source === 'real' ? null : (
                      <div className="proj-row-actions">
                        <button
                          type="button"
                          className="proj-icon-btn"
                          title="Rename project"
                          onClick={(e) => { e.stopPropagation(); startRename(project.id, project.name) }}
                        >
                          <i className="ti ti-pencil" />
                        </button>
                        <button
                          type="button"
                          className="proj-icon-btn danger"
                          title="Delete project"
                          onClick={(e) => { e.stopPropagation(); handleDelete(project.id, project.name) }}
                        >
                          <i className="ti ti-trash" />
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
            </div>
            <div className="proj-divider" />
            <button
              type="button"
              className="proj-action"
              onClick={() => { setCreateOpen(true); close() }}
            >
              <i className="ti ti-plus" />
              Create project…
            </button>
            {demoProject ? (
              <button
                type="button"
                className="proj-action"
                onClick={handleCloneDemoProject}
                disabled={cloning}
                title="Get a fresh copy of the Demo Project — folders, cases, plans, and runs included"
              >
                <i className="ti ti-copy" />
                {cloning ? 'Creating…' : 'Create Demo Project'}
              </button>
            ) : null}
            {/* BUG-233: projects.edit on the active project opens its settings page. */}
            {canManageProjects && activeProject ? (
              <button
                type="button"
                className="proj-action"
                onClick={() => {
                  close()
                  goToProject(projectPath(activeProject.key, 'settings'))
                }}
              >
                <i className="ti ti-settings" />
                Project settings
              </button>
            ) : (
              <button
                type="button"
                className="proj-action muted"
                disabled
                title="Only Project Administrators and Administrators can change project settings"
              >
                <i className="ti ti-settings" />
                Project settings
              </button>
            )}
            {canResetWorkspace && resetAllowed ? (
              <>
                <div className="proj-divider" />
                <div className="proj-dd-hd">Reset data</div>
                <button
                  type="button"
                  className="proj-action"
                  onClick={() => void openResetConfirm('project')}
                  disabled={resetting !== null || previewing !== null || activeProject?.source !== 'real'}
                  aria-busy={previewing === 'project'}
                  title="Delete test data only from the active project; keep the project, access, and custom-field configuration."
                >
                  <i className="ti ti-folder-x" />
                  {resetting === 'project' ? 'Resetting project…' : previewing === 'project' ? 'Counting…' : 'Reset this project’s data…'}
                </button>
                <button
                  type="button"
                  className="proj-action"
                  onClick={() => void openResetConfirm('test-data')}
                  disabled={resetting !== null || previewing !== null}
                  aria-busy={previewing === 'test-data'}
                  title="Delete test data across all active projects; keep projects, users, roles, custom fields, API keys and the Audit Trail."
                >
                  <i className="ti ti-restore" />
                  {resetting === 'test-data' ? 'Resetting test data…' : previewing === 'test-data' ? 'Counting…' : 'Reset test data (keep users & roles)…'}
                </button>
                {canFullReset ? (
                  <button
                    type="button"
                    className="proj-action"
                    onClick={() => void openResetConfirm('full')}
                    disabled={resetting !== null || previewing !== null}
                    aria-busy={previewing === 'full'}
                    title="Delete ALL projects and restore the default workspace (Demo Project + empty Web App/Mobile App/Admin Portal/Payments API/Billing)."
                  >
                    <i className="ti ti-alert-triangle" />
                    {resetting === 'full' ? 'Resetting workspace…' : previewing === 'full' ? 'Counting…' : 'Full reset…'}
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      <CreateProjectModal open={createOpen} onClose={() => setCreateOpen(false)} />
      <ConfirmDialog
        open={confirm != null}
        title={confirm?.title ?? ''}
        message={confirm?.message ?? ''}
        confirmLabel={confirm?.confirmLabel ?? 'Confirm'}
        severity="danger"
        confirmPhrase={confirm?.confirmPhrase}
        onConfirm={() => confirm?.onConfirm()}
        onCancel={() => setConfirm(null)}
      />
    </>
  )
}
