'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { FreshTopbar } from '../components/FreshTopbar'
import { useFresh } from '../data/FreshProvider'
import type { AdminCustomField, Case, CaseExecution, CasePriority, CaseStep, CaseTemplate, Defect, DemoRun, ExecStatus, Folder } from '../data/demo-model'
import {
  CASE_VERSION_CAP,
  defectIdsForCaseFromRuns,
  runKeysForCaseDefect,
  LEGACY_TO_EXEC,
  folderLabel,
  formatRelativeTime,
  newId,
  PRIORITY_TO_LEGACY,
} from '../data/demo-model'
import { formatActivityDate } from '../data/activity-date'
import { DEFECT_NAMES } from '../data/seed'
import { EXEC_PILL_MAP, PRI_MAP } from '../data/ui-utils'
import { ExecResultGlyph } from '../components/ExecResultGlyph'
import { displayAssigneeName } from '../data/team-users'
import { useProjectMemberOptions } from '../components/runs-v2/useProjectMemberOptions'
import { OPEN_FOLDER_HANDOFF_KEY, OPEN_FOLDER_PARAM, useFreshUI } from '../hooks/useFreshUI'
import { useMe } from '../hooks/useMe'
import { ORG_PARAM } from '../lib/org-link'
import { useNotifications } from '../hooks/useNotifications'
import { parseTestCaseKey, slugToCaseKey, testCasePath, testRunCasePath, testRunPath } from '../lib/project-routes'
import { RichTextField, RichTextView } from '../components/RichTextField'
import { CaseVersionChangeRow } from '../components/CaseVersionChangeRow'
import { ImportCasesModal } from '../components/ImportCasesModal'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { BulkEditFieldsDialog, type BulkEditSubject } from '../components/BulkEditFieldsDialog'
import { MoveCopyDialog, type MoveCopySubject } from '../components/MoveCopyDialog'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { RecycleBinView } from '../components/recycle-bin/RecycleBinView'
import { PromptDialog } from '../components/PromptDialog'
import { RequirementCoverageBadge } from '../components/RequirementCoverageBadge'
import { EntityAttachmentsPanel } from '../components/EntityAttachmentsPanel'
import { CreateRunModal, type CreateRunCaseSource } from '../components/CreateRunModal'
import { DialogResizeHandles, useDialog } from '../components/useDialog'
import { resolveRequirementCoverage, type RequirementCoverage } from '../data/report-utils'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'
import { moveStep, useStepReorder } from '../components/StepReorder'
import { StepsTableEditor, StepsTableView } from '../components/StepsTable'
import { MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE } from '@testlane/db/import/limits'
import { UserNameDisplay } from '../components/UserNameDisplay'
import {
  fetchFolderRecyclePreview,
  fetchRealCase,
  fetchRealCaseRecycleBinPage,
  isArchivedBulkScope,
  isLibraryBulkScope,
  isRealId,
  previewAddCasesToRun,
  previewBulkCases,
  REAL_CASE_TYPES,
  toLocalCaseType,
  type BulkCaseAction,
  type BulkCasesBody,
  type BulkCasesPreview,
  type CaseBulkActionScope,
  type CaseBulkScope,
  type RealFolderRecyclePreview,
  type RecycleBinListItem,
} from '@/lib/testlane/case-client'
import { casesNoun, formatCount, skippedCount, skipReasonText } from '../data/bulk-cases'
import { fetchActiveImportJob, type BulkJobView } from '@/lib/testlane/bulk-job-client'
import { resolveActorName, useSessionUser, useUserDirectory } from '@/lib/testlane/user-directory'
import { fetchProjectCustomFields, fetchProjectCustomFieldsWithVersion } from '@/lib/testlane/custom-field-client'
import { CustomFieldFormRow, isValidCustomFieldValue } from '../components/CustomFieldInput'
import { ListPager } from '../components/ListPager'
import { missingRequiredFieldIds } from '../lib/required-fields'
import { ScreenLoading } from '../components/ScreenLoading'
import { JiraLinkCreatePanel } from '../components/jira/JiraLinkCreatePanel'
import { jiraStepsText } from '../components/jira/jira-create-draft'
import { defectToLinkedRow, LinkedJiraIssuesTable, requirementToLinkedRow } from '../components/LinkedJiraIssuesTable'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { realRequirementToLocal } from '@/lib/testlane/requirement-client'
import { fetchRealDefectsPage, realDefectToLocal } from '@/lib/testlane/defect-client'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { RESULT_STATUS_CHOICES } from '../data/status-labels'
import { caseFieldValueOptions, type DerivableCaseField } from '../data/filter-options'
import { casesFieldRegistry, customFieldsToFilterDefs } from '../data/filter-registry'
import {
  normalizeFilterOperator,
  wrapFlatConditions,
  type FilterGroupSet,
} from '../data/filter-model'
import type { FilterFieldDef } from '../data/filter-registry'
import { decodeFilterGroupSet, encodeFilterGroupSet } from '../data/filter-url'
import { buildFolderIndex, FOLDER_COLLAPSE_THRESHOLD } from '../lib/folder-index'
import { caseVersionsNewestFirst } from '../lib/case-version-order'
import { ConditionBuilder, type FilterValueChoice } from '../components/ConditionBuilder'

type StatusFilter = 'all' | 'pass' | 'fail' | 'blocked' | 'not_run' | 'skip'
type DetailTab = 'details' | 'attachments' | 'defects' | 'requirements' | 'runs' | 'history' | 'activity'

const STATUS_CHIPS: { label: string; value: StatusFilter }[] = [
  { label: 'All status', value: 'all' as StatusFilter },
  ...RESULT_STATUS_CHOICES,
]

const PRI_OPTIONS: CasePriority[] = ['Critical', 'High', 'Medium', 'Low']

const EXEC_COLOR: Record<ExecStatus, string> = {
  Passed:  'var(--pass)',
  Failed:  'var(--fail)',
  Blocked: 'var(--block)',
  Skipped: 'var(--skip)',
  'Not run': 'var(--text3)',
}

const EMPTY_FILTER_GROUP_SET: FilterGroupSet = { groups: [] }
/** BUG-370: Link defects shows the server's first 50 matches, with a hint when there are more. */
const DEFECT_PICKER_PAGE_SIZE = 50

function conditionCount(groupSet: FilterGroupSet): number {
  return groupSet.groups.reduce((n, group) => n + group.conditions.length, 0)
}

function caseFilterValueChoices(
  field: FilterFieldDef,
  activeCases: Case[],
  userNames: string[],
  customFields: AdminCustomField[],
): FilterValueChoice[] {
  if (field.id === 'status' && field.valueSource.kind === 'static') return field.valueSource.choices
  if (field.id === 'priority') {
    return PRI_OPTIONS.map((p) => ({ value: p, label: p }))
  }
  const source = field.valueSource
  if (source.kind === 'derived') {
    const key = source.field
    if (key === 'type' || key === 'assignee' || key === 'tags' || key === 'priority') {
      return caseFieldValueOptions(key as DerivableCaseField, activeCases, userNames).map((value) => ({
        value,
        label: value,
      }))
    }
  }
  if (source.kind === 'customField') {
    const custom = customFields.find((f) => f.id === source.fieldId)
    return (custom?.values ?? []).map((value) => ({ value, label: value }))
  }
  if (source.kind === 'static') return source.choices
  return []
}

function caseLastStatus(runs: { executions: Record<string, { status: ExecStatus }> }[], caseId: string): ExecStatus {
  for (const run of runs) {
    const ex = run.executions[caseId]
    if (ex) return ex.status
  }
  return 'Not run'
}

/** Returns the last N execution statuses for a case, most recent first. */
function caseRecentStatuses(
  runs: { executions: Record<string, { status: ExecStatus }> }[],
  caseId: string,
  n = 5,
): ExecStatus[] {
  const results: ExecStatus[] = []
  for (let i = runs.length - 1; i >= 0; i--) {
    if (results.length >= n) break
    const ex = runs[i].executions[caseId]
    if (ex) results.push(ex.status)
  }
  return results
}

function caseBarRun(
  runs: DemoRun[],
  caseId: string,
  barIndex: number,
): { run: DemoRun; execution: CaseExecution } | null {
  let count = 0
  for (let i = runs.length - 1; i >= 0; i--) {
    const ex = runs[i].executions[caseId]
    if (ex) {
      if (count === barIndex) return { run: runs[i], execution: ex }
      count++
    }
  }
  return null
}

function folderAncestorIds(folders: Folder[], folderId: string): string[] {
  const ids: string[] = []
  let cur = folders.find((f) => f.id === folderId)
  while (cur?.parentId) {
    ids.push(cur.parentId)
    cur = folders.find((f) => f.id === cur!.parentId)
  }
  return ids
}

/** Mirrors TestCaseService.resolveFolderAndDescendantIds — descendants only, not the root. */
function folderDescendantIds(folders: Folder[], folderId: string): string[] {
  const childrenByParent = new Map<string, string[]>()
  for (const folder of folders) {
    if (!folder.parentId) continue
    const list = childrenByParent.get(folder.parentId) ?? []
    list.push(folder.id)
    childrenByParent.set(folder.parentId, list)
  }
  const result: string[] = []
  const queue = [...(childrenByParent.get(folderId) ?? [])]
  while (queue.length > 0) {
    const current = queue.shift() as string
    result.push(current)
    queue.push(...(childrenByParent.get(current) ?? []))
  }
  return result
}

/**
 * WI-173: the "All test cases" view, every live case in the project. Lives only in this screen: the page load sends
 * no folderId for it, so it never reaches the API (`__all__` is admin project access, rbac.ts).
 */
const ALL_CASES_VIEW = '__all_cases__'

function createdCaseInFolderView(
  createdFolderId: string | null,
  selectedFolderId: string,
  folders: Folder[],
): boolean {
  if (selectedFolderId === ALL_CASES_VIEW) return true
  if (selectedFolderId === '__archived__') return false
  if (selectedFolderId === '__recycle_bin__') return false
  if (selectedFolderId === '__folder_recycle_bin__') return false
  if (selectedFolderId === '__unfiled__') return createdFolderId == null
  return (
    createdFolderId != null &&
    (createdFolderId === selectedFolderId ||
      folderAncestorIds(folders, createdFolderId).includes(selectedFolderId))
  )
}

function prependCaseId(ids: string[], caseId: string, pageSize: number): string[] {
  if (ids[0] === caseId) return ids
  const next = [caseId, ...ids.filter((id) => id !== caseId)]
  return next.length > pageSize ? next.slice(0, pageSize) : next
}

function folderRecycleDetail(row: {
  cascadedFolderCount?: number
  unfiledCaseCount?: number
  recycledCaseCount?: number
}): string | null {
  const subs = row.cascadedFolderCount ?? 0
  const deleted = row.recycledCaseCount ?? 0
  const unfiled = row.unfiledCaseCount ?? 0
  const parts: string[] = []
  if (subs > 0) parts.push(`${subs} subfolder${subs === 1 ? '' : 's'}`)
  // WI-163: cases deleted with the folder, and the ones moved to No folder (kept, or with run results).
  if (deleted > 0) parts.push(`${formatCount(deleted)} test case${deleted === 1 ? '' : 's'} deleted with it`)
  if (unfiled > 0) parts.push(`${formatCount(unfiled)} moved to No folder`)
  return parts.length > 0 ? parts.join(', ') : null
}

function FolderTreeNode({
  folder,
  depth,
  cases,
  folders,
  countByFolderId,
  childFolders,
  openFolders,
  selectedFolderId,
  newFolderDraftParentId,
  newFolderInputRef,
  visibleFolderIds,
  onToggleFolder,
  onSelectFolder,
  onCommitNewFolder,
  onCancelNewFolder,
  editingFolderId,
  onBeginRename,
  onCommitRename,
  onDeleteFolder,
  onOrganiseFolder,
  canEditFolders,
  canDeleteFolders,
  dragOverFolderId,
  onFolderDragOver,
  onFolderDrop,
}: {
  folder: Folder
  depth: number
  cases: Case[]
  folders: Folder[]
  countByFolderId: Map<string, number>
  childFolders: (parentId: string) => Folder[]
  openFolders: Set<string>
  selectedFolderId: string | '__unfiled__'
  newFolderDraftParentId: string | null | undefined
  newFolderInputRef: RefObject<HTMLInputElement | null>
  visibleFolderIds: Set<string> | null
  onToggleFolder: (id: string) => void
  onSelectFolder: (id: string) => void
  onCommitNewFolder: (name: string) => void
  onCancelNewFolder: () => void
  editingFolderId: string | null
  onBeginRename: (folderId: string | null) => void
  onCommitRename: (folderId: string, name: string) => void
  onDeleteFolder: (folderId: string) => void
  onOrganiseFolder: (folderId: string) => void
  /** BUG-268: testCases.edit shows Rename and Move or copy. */
  canEditFolders: boolean
  /** BUG-268: testCases.delete shows Move to Recycle Bin. */
  canDeleteFolders: boolean
  dragOverFolderId?: string | null
  onFolderDragOver?: (e: React.DragEvent, folderId: string) => void
  onFolderDrop?: (e: React.DragEvent, folderId: string) => void
}) {
  if (visibleFolderIds && !visibleFolderIds.has(folder.id)) return null

  const kids = childFolders(folder.id)
  const hasKids = kids.length > 0
  const isOpen = openFolders.has(folder.id)
  const draftingHere = newFolderDraftParentId === folder.id
  const showKids = isOpen && (hasKids || draftingHere)
  const isRoot = depth === 0
  const rowClass = isRoot
    ? `st-root${selectedFolderId === folder.id ? ' on' : ''}`
    : `st-sec${selectedFolderId === folder.id ? ' on' : ''}`
  const rowStyle = !isRoot ? { paddingLeft: 10 + depth * 14 } : undefined

  return (
    <div>
      <div
        role="treeitem"
        tabIndex={0}
        className={`${rowClass}${dragOverFolderId === folder.id ? ' drag-over-folder' : ''}`}
        style={rowStyle}
        onDragOver={(e) => onFolderDragOver?.(e, folder.id)}
        onDrop={(e) => onFolderDrop?.(e, folder.id)}
        onClick={() => {
          if (hasKids && !isOpen) onToggleFolder(folder.id)
          onSelectFolder(folder.id)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            if (hasKids && !isOpen) onToggleFolder(folder.id)
            onSelectFolder(folder.id)
          }
        }}
      >
        {hasKids ? (
          <button
            type="button"
            className={`st-tog${isOpen ? ' open' : ''}`}
            aria-label={isOpen ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
            onClick={(e) => { e.stopPropagation(); onToggleFolder(folder.id) }}
          >
            ▶
          </button>
        ) : (
          <span className="st-tog" style={{ visibility: 'hidden' }} aria-hidden>▶</span>
        )}
        <i className="ti ti-folder st-folder-icon" />
        {editingFolderId === folder.id ? (
          <FolderNameInput
            initialName={folder.name}
            onCommit={(name) => onCommitRename(folder.id, name)}
            onCancel={() => onBeginRename(null)}
          />
        ) : (
          <span className="st-folder-name">{folder.name}</span>
        )}
              <span className="st-ct">
          {countByFolderId.get(folder.id) ?? 0}
        </span>
        {editingFolderId !== folder.id && (canEditFolders || canDeleteFolders) ? (
          <span className="st-folder-actions">
            {canEditFolders ? (
              <>
                <button
                  type="button"
                  aria-label={`Rename ${folder.name}`}
                  title="Rename folder"
                  onClick={(event) => {
                    event.stopPropagation()
                    onBeginRename(folder.id)
                  }}
                >
                  <i className="ti ti-pencil" />
                </button>
                <button
                  type="button"
                  aria-label={`Move or copy ${folder.name}`}
                  title="Move or copy folder"
                  onClick={(event) => {
                    event.stopPropagation()
                    onOrganiseFolder(folder.id)
                  }}
                >
                  <i className="ti ti-arrows-move" />
                </button>
              </>
            ) : null}
            {canDeleteFolders ? (
              <button
                type="button"
                aria-label={`Move ${folder.name} to Recycle Bin`}
                title="Move to Recycle Bin"
                onClick={(event) => {
                  event.stopPropagation()
                  onDeleteFolder(folder.id)
                }}
              >
                <i className="ti ti-trash" />
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {showKids ? (
        <div className="st-kids open">
          {kids.map((child) => (
            <FolderTreeNode
              key={child.id}
              folder={child}
              depth={depth + 1}
              cases={cases}
              folders={folders}
              countByFolderId={countByFolderId}
              childFolders={childFolders}
              openFolders={openFolders}
              selectedFolderId={selectedFolderId}
              newFolderDraftParentId={newFolderDraftParentId}
              newFolderInputRef={newFolderInputRef}
              visibleFolderIds={visibleFolderIds}
              onToggleFolder={onToggleFolder}
              onSelectFolder={onSelectFolder}
              onCommitNewFolder={onCommitNewFolder}
              onCancelNewFolder={onCancelNewFolder}
              editingFolderId={editingFolderId}
              onBeginRename={onBeginRename}
              onCommitRename={onCommitRename}
              onDeleteFolder={onDeleteFolder}
              onOrganiseFolder={onOrganiseFolder}
              canEditFolders={canEditFolders}
              canDeleteFolders={canDeleteFolders}
              dragOverFolderId={dragOverFolderId}
              onFolderDragOver={onFolderDragOver}
              onFolderDrop={onFolderDrop}
            />
          ))}
          {draftingHere ? (
            <NewFolderInput
              inputRef={newFolderInputRef}
              onCommit={onCommitNewFolder}
              onCancel={onCancelNewFolder}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function CasesScreen() {
  const { activeFolders, activeCases, activeRuns, activeProject, activeProjectDataLoading, adminSettings, addCase, replaceCase, deleteCase, recycleBinRows, fetchRecycleBin, addFolder, updateFolder, deleteFolder, linkRequirementToCase, unlinkRequirementFromCase, linkDefectToCase, unlinkDefectFromCase, ingestRequirement, ingestDefect, getDefect, getRequirement, state, listSavedFilters, saveFilter, renameSavedFilter, deleteSavedFilter, moveCases, reorderCases, assignCases, archiveCases, unarchiveCases, recycleCases, copyCasesServer, restoreRecycledCases, addCasesToRun, getCaseVersions, ensureCaseVersions, restoreCaseVersion, loadCasesPage, loadRequirementsPage, folderCaseCounts, folderCountProjectId, projectCaseCount, casesMutationEpoch, lastCreatedCase, refreshActiveProjectCasesAndFolders, notifyInfo } = useFresh()
  // BUG-330: view settings belong to the signed-in user, never the demo actor.
  const { prefs, update: updateUiPrefs, rememberCaseTab } = useUiPreferences(useSessionUser()?.id)

  // Area H: requirement coverage rollup (derived, read-only)
  const requirementCoverageById = useMemo(() => {
    const map = new Map<string, RequirementCoverage>()
    for (const cov of resolveRequirementCoverage(state, activeProject.id)) {
      map.set(cov.requirementId, cov)
    }
    return map
  }, [state, activeProject.id])
  const { openCreateCase, importResumeRequest, clearImportResume, openFolderRequest, requestOpenFolder, clearOpenFolder } = useFreshUI()
  const { refreshJobs, refreshNotifications } = useNotifications()
  const {
    canPurgeCases,
    canCreateCases,
    canEditCases,
    canDeleteCases,
    canCreateRuns,
    canEditDefects,
    canEditRequirements,
    canAddAttachments,
    canCreateSavedFilters,
    canEditSavedFilters,
    canDeleteSavedFilters,
    loaded: roleLoaded,
    failed: roleFailed,
  } = useRealProjectRole(activeProject.id)
  // BUG-507: a button dimmed for the role says why on hover (nothing while the role loads; BUG-512 if it failed).
  const roleRead = { loaded: roleLoaded, failed: roleFailed }
  const createCasesBlocked = canCreateCases ? undefined : roleBlockedTitle(roleRead, "Your role can't create test cases.")
  const createRunsBlocked = canCreateRuns ? undefined : roleBlockedTitle(roleRead, "Your role can't create test runs.")
  const { inactiveByName } = useUserDirectory(isRealId(activeProject.id) ? activeProject.id : undefined)
  const canImportCases = canCreateCases
  const { members: projectMembers } = useProjectMemberOptions(isRealId(activeProject.id) ? activeProject.id : undefined)
  const memberNames = projectMembers.map((member) => member.displayName)
  const sessionUserId = useSessionUser()?.id ?? null
  // SN-07 (Q4): Quick create gives the case to its creator, matched by user ID
  // in the member list; null (Unassigned) when they aren't an active member.
  // WI-72: the case carries the member's id; the name is for the list until the next load.
  const quickCreateOwner = useMemo(
    () => (sessionUserId ? projectMembers.find((member) => member.userId === sessionUserId) ?? null : null),
    [projectMembers, sessionUserId],
  )
  const pathname = usePathname()
  const router = useRouter()
  const urlProjectKey = pathname.split('/').filter(Boolean)[0]?.toUpperCase() ?? ''
  const projectMismatch = !!urlProjectKey && urlProjectKey !== activeProject.key.toUpperCase()
  const [openFolders, setOpenFolders] = useState<Set<string>>(new Set(['f-web', 'f-mobile', 'f-viewer']))
  const [selectedFolderId, setSelectedFolderId] = useState<string | '__unfiled__'>('f-rec')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [selectionScope, setSelectionScope] = useState<CaseBulkActionScope | null>(null)
  const [moveCopy, setMoveCopy] = useState<{ subject: MoveCopySubject; mode: 'move' | 'copy' } | null>(null)
  /** WI-136: the Edit fields popup's selection, or null while it is closed. */
  const [bulkEdit, setBulkEdit] = useState<BulkEditSubject | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [importResume, setImportResume] = useState<{ jobId: string; nonce: number } | null>(null)

  const closeImportModal = useCallback(() => {
    setImportOpen(false)
    setImportResume(null)
  }, [])

  const openImportWizard = useCallback(async (jobId?: string) => {
    if (jobId) {
      setImportResume({ jobId, nonce: Date.now() })
      setImportOpen(true)
      return
    }
    if (!canImportCases) return
    try {
      const active = await fetchActiveImportJob()
      if (active?.id) {
        setImportResume({ jobId: active.id, nonce: Date.now() })
      } else {
        setImportResume(null)
      }
      setImportOpen(true)
    } catch {
      setImportResume(null)
      setImportOpen(true)
    }
  }, [canImportCases])

  useEffect(() => {
    if (!importResumeRequest) return
    const requested = importResumeRequest.jobId
    clearImportResume()
    void openImportWizard(requested)
  }, [importResumeRequest, clearImportResume, openImportWizard])
  // ── Area D-bulk (task 07): organisation state ──
  const [orderMode, setOrderMode] = useState<'manual' | 'sorted'>('manual')
  const [sortBy, setSortBy] = useState<'title' | 'priority' | 'updated'>('updated')
  const [sortDir, setSortDir] = useState<1 | -1>(-1)
  const [assignMenuOpen, setAssignMenuOpen] = useState(false)
  const assignMenuRef = useRef<HTMLDivElement>(null)
  const [addToRunMenuOpen, setAddToRunMenuOpen] = useState(false)
  const addToRunMenuRef = useRef<HTMLDivElement>(null)
  const [dragOverCaseId, setDragOverCaseId] = useState<string | null>(null)
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null)
  const dragImageRef = useRef<HTMLDivElement | null>(null)
  // WI-164: a case drag is under way, so the No folder row shows as a drop target even when it holds no cases.
  const [caseDragActive, setCaseDragActive] = useState(false)
  const caseDragLiveRef = useRef(false)

  useEffect(() => {
    if (!assignMenuOpen && !addToRunMenuOpen) return
    function handleClick(e: MouseEvent) {
      if (assignMenuRef.current && !assignMenuRef.current.contains(e.target as Node)) setAssignMenuOpen(false)
      if (addToRunMenuRef.current && !addToRunMenuRef.current.contains(e.target as Node)) setAddToRunMenuOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [assignMenuOpen, addToRunMenuOpen])
  const [detailCaseId, setDetailCaseId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<DetailTab>('details')
  const [detailMaximized, setDetailMaximized] = useState(false)
  const savedDetailWidth = useRef('360px')
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [quickOpen, setQuickOpen] = useState(false)
  // VF-02: quick-create is a single input that submits on Enter — nothing to discard on close.
  const [quickText, setQuickText] = useState('')
  const quickInputRef = useRef<HTMLInputElement>(null)
  const quickCreateQueueRef = useRef<string[]>([])
  const quickCreateDrainingRef = useRef(false)
  const [quickCreatePending, setQuickCreatePending] = useState(0)
  const [quickCreateFailedTitles, setQuickCreateFailedTitles] = useState<string[]>([])
  const [quickCreateQueueFull, setQuickCreateQueueFull] = useState(false)
  const lastCreatedCaseRef = useRef(lastCreatedCase)
  lastCreatedCaseRef.current = lastCreatedCase
  const injectedCreatedCaseIdRef = useRef<string | null>(null)
  // BUG-164: the created case the open-after-create effect has already decided on. It opens at most once per creation.
  const openedCreatedCaseIdRef = useRef<string | null>(null)
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname
  const QUICK_CREATE_QUEUE_CAP = 100
  const newFolderInputRef = useRef<HTMLInputElement>(null)
  const [newFolderDraft, setNewFolderDraft] = useState<{ parentId: string | null } | null>(null)
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null)
  // VF-02: folder rename is a single input that commits on blur/Enter — not registered.
  const [deleteFolderConfirmId, setDeleteFolderConfirmId] = useState<string | null>(null)
  const [deletingFolder, setDeletingFolder] = useState(false)
  const deletingFolderRef = useRef(false)
  const closeDeleteFolderDialog = useCallback(() => {
    if (deletingFolderRef.current) return
    setDeleteFolderConfirmId(null)
  }, [])
  // WI-163 (and BUG-484): the dialog's counts come from the server, and it asks what happens to the cases.
  const [folderRecyclePreview, setFolderRecyclePreview] = useState<
    | { folderId: string; status: 'loading' }
    | { folderId: string; status: 'ready'; data: RealFolderRecyclePreview }
    | { folderId: string; status: 'error'; message: string }
    | null
  >(null)
  const [folderDeleteCases, setFolderDeleteCases] = useState<'keep' | 'delete'>('keep')
  const deleteFolderDialog = useDialog({
    open: !!deleteFolderConfirmId,
    onClose: closeDeleteFolderDialog,
    resizable: true,
  })
  useEffect(() => {
    if (!deleteFolderConfirmId) {
      setFolderRecyclePreview(null)
      return
    }
    const folderId = deleteFolderConfirmId
    let cancelled = false
    setFolderDeleteCases('keep')
    setFolderRecyclePreview({ folderId, status: 'loading' })
    fetchFolderRecyclePreview(activeProject.id, folderId)
      .then((data) => {
        if (!cancelled) setFolderRecyclePreview({ folderId, status: 'ready', data })
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setFolderRecyclePreview({
            folderId,
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [deleteFolderConfirmId, activeProject.id])
  const [deleteCaseConfirm, setDeleteCaseConfirm] = useState<{ caseId: string; affectedRuns: { id: string; runKey: string; name: string }[] } | null>(null)
  const [bulkArchiveConfirmOpen, setBulkArchiveConfirmOpen] = useState(false)
  const [bulkUnarchiveConfirmOpen, setBulkUnarchiveConfirmOpen] = useState(false)
  const [bulkCloneConfirmOpen, setBulkCloneConfirmOpen] = useState(false)
  // WI-12: scoped Assign and Add to run ask first, with the server's count.
  const [assignConfirm, setAssignConfirm] = useState<{ userId: string; displayName: string } | null>(null)
  const [addToRunConfirm, setAddToRunConfirm] = useState<{ runId: string; label: string } | null>(null)
  // BUG-166: the server's count for the open bulk confirmation (one dialog at a time).
  const [bulkPreview, setBulkPreview] = useState<{
    loading: boolean
    result: BulkCasesPreview | null
    error: string | null
  }>({ loading: false, result: null, error: null })
  const bulkPreviewSeqRef = useRef(0)
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = useState(false)
  // BUG-67: deleting a saved filter had no confirmation step at all.
  const [deleteFilterConfirmId, setDeleteFilterConfirmId] = useState<string | null>(null)
  const [renameFilter, setRenameFilter] = useState<{ id: string; name: string } | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [missingRequiredFilter, setMissingRequiredFilter] = useState(false)
  const [filterGroupSet, setFilterGroupSet] = useState<FilterGroupSet>(EMPTY_FILTER_GROUP_SET)
  // VF-02: filter builder is transient by design — saved filters have their own explicit save flow.
  const [droppedFilterFields, setDroppedFilterFields] = useState<string[]>([])
  const [keywordSearch, setKeywordSearch] = useState('')
  const [filterPanelOpen, setFilterPanelOpen] = useState(false)
  const [projectCustomFields, setProjectCustomFields] = useState<AdminCustomField[] | null>(null)
  const [customFieldCatalogReady, setCustomFieldCatalogReady] = useState(false)
  const filterHydratedRef = useRef(false)
  const filterPanelRef = useRef<HTMLDivElement>(null)
  const [pageSize, setPageSize] = useState(25)
  const [currentPage, setCurrentPage] = useState(1)
  const [serverPageIds, setServerPageIds] = useState<string[]>([])
  const [serverHasMore, setServerHasMore] = useState(false)
  const [serverKnownTotal, setServerKnownTotal] = useState<number | null>(null)
  const [archivedKnownTotal, setArchivedKnownTotal] = useState<number | null>(null)
  const [casesPageLoading, setCasesPageLoading] = useState(false)
  const [folderSearch, setFolderSearch] = useState('')
  const [contextMenu, setContextMenu] = useState<{ caseId: string; x: number; y: number } | null>(null)
  const [sparkTooltip, setSparkTooltip] = useState<{
    caseId: string
    barIndex: number
    x: number
    y: number
  } | null>(null)
  const sparkHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const pendingEditRef = useRef<string | null>(null)
  const [createRunMenuOpen, setCreateRunMenuOpen] = useState(false)
  const createRunMenuRef = useRef<HTMLDivElement>(null)
  /** WI-146: the Export menu (current folder or all cases as a CSV that re-imports). */
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const exportMenuRef = useRef<HTMLDivElement>(null)
  // WI-47: the chosen scope of Test Cases' "Create test run" menu; the shared CreateRunModal does the rest.
  const [createRunModal, setCreateRunModal] = useState<{ scope: 'folder' | 'all' } | null>(null)

  useEffect(() => {
    const slug = parseTestCaseKey(pathname)
    if (!slug) return
    const key = slugToCaseKey(slug)
    const match = activeCases.find((c) => c.caseKey === key)
    if (match) {
      setDetailCaseId(match.id)
      return
    }
    let cancelled = false
    void (async () => {
      let offset = 0
      for (;;) {
        const page = await loadCasesPage({ limit: 200, offset, includeArchived: true })
        if (cancelled) return
        const found = page.cases.find((c) => c.caseKey === key)
        if (found) {
          setDetailCaseId(found.id)
          return
        }
        if (!page.hasMore) return
        offset += 200
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadCasesPage, pathname])

  const activeCustomFieldsForFilter = useMemo(() => {
    const source = projectCustomFields ?? adminSettings.customFields
    const hasActivationFlag = source.some((field) => field.active === true || field.active === false)
    return source.filter((field) => {
      if (!field.enabled) return false
      if (hasActivationFlag) return field.active === true
      return activeProject.activeCustomFieldIds.includes(field.id)
    })
  }, [projectCustomFields, adminSettings.customFields, activeProject.activeCustomFieldIds])

  const extraFieldDefs = useMemo(
    () => customFieldsToFilterDefs(activeCustomFieldsForFilter),
    [activeCustomFieldsForFilter],
  )
  const casesFilterFields = useMemo(() => casesFieldRegistry(extraFieldDefs), [extraFieldDefs])
  const knownFilterFieldIds = useMemo(
    () => new Set(casesFilterFields.map((field) => field.id)),
    [casesFilterFields],
  )

  useEffect(() => {
    let cancelled = false
    if (!isRealId(activeProject.id)) {
      setProjectCustomFields(null)
      setCustomFieldCatalogReady(true)
      return
    }
    setCustomFieldCatalogReady(false)
    void fetchProjectCustomFields(activeProject.id)
      .then((fields) => {
        if (!cancelled) setProjectCustomFields(fields)
      })
      .catch(() => {
        if (!cancelled) setProjectCustomFields(null)
      })
      .finally(() => {
        if (!cancelled) setCustomFieldCatalogReady(true)
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id])

  useEffect(() => {
    filterHydratedRef.current = false
  }, [activeProject.id])

  useEffect(() => {
    if (!customFieldCatalogReady || filterHydratedRef.current) return
    if (projectMismatch) return
    const raw = new URLSearchParams(window.location.search).get('filter')
    if (raw) {
      const decoded = decodeFilterGroupSet(raw, knownFilterFieldIds)
      setFilterGroupSet(decoded.groupSet)
      setDroppedFilterFields(decoded.droppedFields)
    }
    filterHydratedRef.current = true
  }, [customFieldCatalogReady, projectMismatch, knownFilterFieldIds])

  useEffect(() => {
    if (!activeProject.key) return
    if (projectMismatch) return
    if (!filterHydratedRef.current) return
    const detail = detailCaseId ? activeCases.find((c) => c.id === detailCaseId) : null
    const path = testCasePath(activeProject.key, detail?.caseKey)
    const encoded = encodeFilterGroupSet(filterGroupSet)
    const target = encoded ? `${path}?filter=${encodeURIComponent(encoded)}` : path
    const current = `${window.location.pathname}${window.location.search}`
    if (target !== current) window.history.replaceState(null, '', target)
  }, [detailCaseId, filterGroupSet]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!filterPanelOpen) return
    function handleClick(e: MouseEvent) {
      if (filterPanelRef.current && !filterPanelRef.current.contains(e.target as Node)) {
        setFilterPanelOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [filterPanelOpen])

  useEffect(() => {
    if (!contextMenu) return
    function handleClick(e: MouseEvent) {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [contextMenu])

  useEffect(() => {
    pendingEditRef.current = null
  }, [detailCaseId])

  // WI-173: set when the landing below fell back to All test cases only because the project's folders hadn't loaded
  // yet (a cold load into a project that wasn't the active one); the effect after it then opens the first top-level
  // folder, as the landing intends, unless a view was picked meanwhile.
  const landingPendingRef = useRef(false)
  useEffect(() => {
    const roots = activeFolders.filter((f) => !f.parentId)
    // WI-173: a project with no folders opens on All test cases (No folder may be empty, and hidden, WI-164).
    const firstFolder = roots[0]?.id ?? ALL_CASES_VIEW
    landingPendingRef.current = !roots[0] && activeProjectDataLoading
    setSelectedFolderId(firstFolder)
    setSelectedIds(new Set())
    setSelectionScope(null)
    // This also runs on mount. The route effect above has already applied
    // /testcases/tc/:caseKey. Clearing the selection here wins that race and
    // leaves the list with nothing open. pathname is read, not depended on:
    // depending on it would reset the folder every time a case is opened.
    if (!parseTestCaseKey(pathname)) setDetailCaseId(null)
    // F2 (large-project-pickers task-07): on a project with many folders the roots start collapsed.
    setOpenFolders(new Set(activeFolders.length > FOLDER_COLLAPSE_THRESHOLD ? [] : roots.map((f) => f.id)))
    setCurrentPage(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pathname is the mount-time deep link, not a reset trigger
  }, [activeProject.id])

  useEffect(() => {
    if (!landingPendingRef.current || activeProjectDataLoading) return
    landingPendingRef.current = false
    const roots = activeFolders.filter((f) => !f.parentId)
    const first = roots[0]
    if (!first) return
    setSelectedFolderId((current) => (current === ALL_CASES_VIEW ? first.id : current))
    setOpenFolders(new Set(activeFolders.length > FOLDER_COLLAPSE_THRESHOLD ? [] : roots.map((f) => f.id)))
  }, [activeProjectDataLoading, activeFolders])

  // BUG-231: the admin page's Open link hands its folder over in sessionStorage (one shot).
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(OPEN_FOLDER_HANDOFF_KEY)
      if (!raw) return
      window.sessionStorage.removeItem(OPEN_FOLDER_HANDOFF_KEY)
      const handoff = JSON.parse(raw) as { folderId?: unknown; projectKey?: unknown }
      if (typeof handoff.folderId === 'string') {
        requestOpenFolder(handoff.folderId, typeof handoff.projectKey === 'string' ? handoff.projectKey : undefined)
      }
    } catch {
      // A malformed handoff is ignored.
    }
  }, [requestOpenFolder])

  // BUG-280: Notifications' Open folder into another org carries the folder in the link (`openFolder=`), since the
  // org switch reloads the page. Asked for once this project is the active one, its data has loaded and any
  // `?org=` is the signed-in org (on an org link's first page the active project is still the old org's, and the
  // same key can exist in both); then the parameter leaves the address, the rest of it kept.
  const { me } = useMe()
  useEffect(() => {
    if (projectMismatch || activeProjectDataLoading) return
    const params = new URLSearchParams(window.location.search)
    const folderId = params.get(OPEN_FOLDER_PARAM)
    if (!folderId) return
    const orgParam = params.get(ORG_PARAM)
    if (orgParam !== null && orgParam !== me?.org?.slug) return
    requestOpenFolder(folderId, activeProject.key)
    params.delete(OPEN_FOLDER_PARAM)
    const query = params.toString()
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`)
  }, [projectMismatch, activeProjectDataLoading, me?.org?.slug, activeProject.key, requestOpenFolder])

  /**
   * BUG-231: a finished copy or move job's Open folder. Runs after the project's default
   * folder selection above, once this project's folders have loaded. A folder newer than the
   * loaded list (the job just made it) gets one reload; a folder that's gone is ignored.
   */
  const openFolderReloadRef = useRef<number | null>(null)
  const [openFolderReloaded, setOpenFolderReloaded] = useState<number | null>(null)
  useEffect(() => {
    const request = openFolderRequest
    if (!request) return
    if (request.projectKey && request.projectKey.toUpperCase() !== activeProject.key.toUpperCase()) return
    if (activeProjectDataLoading) return
    if (activeFolders.some((folder) => folder.id === request.folderId)) {
      clearOpenFolder()
      selectFolder(request.folderId)
      return
    }
    if (openFolderReloadRef.current !== request.nonce) {
      openFolderReloadRef.current = request.nonce
      void refreshActiveProjectCasesAndFolders()
        .catch(() => undefined)
        .finally(() => setOpenFolderReloaded(request.nonce))
      return
    }
    if (openFolderReloaded !== request.nonce) return
    clearOpenFolder()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- selectFolder is a plain function of this render
  }, [openFolderRequest, openFolderReloaded, activeFolders, activeProject.key, activeProjectDataLoading, clearOpenFolder, refreshActiveProjectCasesAndFolders])

  useEffect(() => { setCurrentPage(1) }, [selectedFolderId, statusFilter, missingRequiredFilter, filterGroupSet, keywordSearch, orderMode, sortBy, sortDir])

  useEffect(() => {
    setSelectionScope(null)
  }, [selectedFolderId, statusFilter, missingRequiredFilter, filterGroupSet, keywordSearch])

  // Area K: saved filters (surface 'testcases')
  const savedCaseFilters = useMemo(() => listSavedFilters('testcases'), [listSavedFilters])
  const [saveFilterName, setSaveFilterName] = useState('')
  const filterConditionCount = conditionCount(filterGroupSet)
  const filterIsActive = statusFilter !== 'all' || missingRequiredFilter || filterConditionCount > 0 || !!keywordSearch.trim()

  function handleSaveCurrentFilter() {
    const name = saveFilterName.trim()
    if (!name || !filterIsActive) return
    const firstGroup = filterGroupSet.groups[0]?.conditions ?? []
    saveFilter({
      surface: 'testcases',
      name,
      caseFilter: {
        statusChip: statusFilter,
        conditions: firstGroup.map(({ field, operator, value }) => ({ field, operator, value })),
        groups: filterGroupSet.groups.map((group) => ({
          conditions: group.conditions.map(({ field, operator, value }) => ({ field, operator, value })),
        })),
        keyword: keywordSearch.trim(),
      },
    })
    setSaveFilterName('')
  }

  function applySavedCaseFilter(filterId: string) {
    const saved = savedCaseFilters.find((f) => f.id === filterId)
    if (!saved?.caseFilter) return
    setStatusFilter((saved.caseFilter.statusChip as StatusFilter) || 'all')
    const payload = saved.caseFilter
    if (payload.groups && payload.groups.length > 0) {
      setFilterGroupSet({
        groups: payload.groups.map((group) => ({
          conditions: group.conditions.map((c) => ({
            field: c.field,
            operator: normalizeFilterOperator(c.operator) ?? 'equals',
            value: c.value,
          })),
        })),
      })
    } else {
      setFilterGroupSet(
        wrapFlatConditions(
          payload.conditions.map((c) => ({
            field: c.field,
            operator: normalizeFilterOperator(c.operator) ?? 'contains',
            value: c.value,
          })),
        ),
      )
    }
    setDroppedFilterFields([])
    setKeywordSearch(saved.caseFilter.keyword)
    setDetailCaseId(null)
  }

  // BUG-568: like the Export menu, it closes on an outside click or Escape (focus goes back to its button).
  useEffect(() => {
    if (!createRunMenuOpen) return
    function handleClick(e: MouseEvent) {
      if (createRunMenuRef.current && !createRunMenuRef.current.contains(e.target as Node)) {
        setCreateRunMenuOpen(false)
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      setCreateRunMenuOpen(false)
      createRunMenuRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [createRunMenuOpen])

  // WI-146: the Export menu closes on an outside click or Escape (focus goes back to its button).
  useEffect(() => {
    if (!exportMenuOpen) return
    function handleClick(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) setExportMenuOpen(false)
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      setExportMenuOpen(false)
      exportMenuRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [exportMenuOpen])

  // A project switch closes it, so it never exports the project that was showing before.
  useEffect(() => {
    setExportMenuOpen(false)
  }, [activeProject.id])

  // F2 (large-project-pickers task-07): one index per folder list, so the tree's cost follows the folders
  // on screen instead of filtering every folder for every rendered node.
  const folderIndex = useMemo(() => buildFolderIndex(activeFolders), [activeFolders])
  const rootFolders = useMemo(() => folderIndex.childrenOf(null).filter((f) => !f.parentId), [folderIndex])
  const childFolders = useCallback((parentId: string) => folderIndex.childrenOf(parentId), [folderIndex])

  const visibleFolderIds = useMemo(() => {
    if (!folderSearch.trim()) return null
    const term = folderSearch.toLowerCase()
    const matched = new Set(activeFolders.filter((f) => f.name.toLowerCase().includes(term)).map((f) => f.id))
    for (const id of [...matched]) {
      for (const ancestor of folderIndex.ancestorsOf(id)) matched.add(ancestor.id)
    }
    return matched
  }, [folderSearch, activeFolders, folderIndex])

  const archivedView = selectedFolderId === '__archived__'
  const allCasesView = selectedFolderId === ALL_CASES_VIEW
  const recycleBinView = selectedFolderId === '__recycle_bin__'
  const folderRecycleBinView = selectedFolderId === '__folder_recycle_bin__'
  const anyRecycleBinView = recycleBinView || folderRecycleBinView
  // WI-21: the case recycle bin is paged on the server. Only the visible page and the
  // bin's total are held here, never the whole bin.
  const [caseBinPage, setCaseBinPage] = useState(1)
  const [caseBinPageSize, setCaseBinPageSize] = useState(25)
  const [caseBinRows, setCaseBinRows] = useState<RecycleBinListItem[]>([])
  const [caseBinFilteredTotal, setCaseBinFilteredTotal] = useState(0)
  const [caseBinTotal, setCaseBinTotal] = useState(0)
  const [caseBinResetNonce, setCaseBinResetNonce] = useState(0)
  const [binRestore, setBinRestore] = useState<{ ids: string[]; all: boolean } | null>(null)
  const caseBinQuery = recycleBinView ? keywordSearch.trim() : ''

  useEffect(() => {
    setCaseBinPage(1)
  }, [activeProject.id, caseBinQuery, caseBinPageSize])

  // The sidebar count: the whole bin, whatever the search. recycleBinRows changes after every
  // recycle-bin fetch or row change (delete, restore, purge), so it doubles as the refresh signal.
  useEffect(() => {
    if (!isRealId(activeProject.id)) {
      setCaseBinTotal(0)
      return
    }
    let cancelled = false
    void fetchRealCaseRecycleBinPage(activeProject.id, { page: 1, limit: 1 })
      .then((result) => {
        if (!cancelled) setCaseBinTotal(result.total)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeProject.id, casesMutationEpoch, recycleBinRows])

  useEffect(() => {
    if (!recycleBinView || !isRealId(activeProject.id)) return
    let cancelled = false
    const handle = window.setTimeout(() => {
      void fetchRealCaseRecycleBinPage(activeProject.id, {
        page: caseBinPage,
        limit: caseBinPageSize,
        q: caseBinQuery || undefined,
      })
        .then((result) => {
          if (cancelled) return
          setCaseBinRows(result.rows)
          setCaseBinFilteredTotal(result.total)
        })
        .catch(() => {})
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [recycleBinView, activeProject.id, caseBinPage, caseBinPageSize, caseBinQuery, casesMutationEpoch, recycleBinRows, caseBinResetNonce])
  const folderRecycleBinRows = useMemo(
    () => recycleBinRows.filter((row) => row.entityType === 'folder'),
    [recycleBinRows],
  )
  const archivedCases = useMemo(
    () => activeCases.filter((c) => c.archivedAt && !c.recycledAt),
    [activeCases],
  )
  const archivedCount = archivedKnownTotal ?? archivedCases.length

  // Server paging for both the normal and archived views (Demo Project alone has
  // ~29 archived cases — client-only archived evaluation under-counts once the
  // eager page no longer holds every case).

  useEffect(() => {
    let cancelled = false
    void loadCasesPage({
      limit: 1,
      offset: 0,
      folderId: '__archived__',
      includeArchived: true,
    })
      .then((result) => {
        if (cancelled) return
        setArchivedKnownTotal(result.total ?? result.cases.length)
      })
      .catch(() => {
        /* keep prior / client fallback */
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id, loadCasesPage, activeCases.length, casesMutationEpoch])

  useEffect(() => {
    void fetchRecycleBin(activeProject.id)
  }, [activeProject.id, fetchRecycleBin])

  useEffect(() => {
    const folderReady =
      selectedFolderId === '__unfiled__' ||
      selectedFolderId === '__archived__' ||
      selectedFolderId === ALL_CASES_VIEW ||
      isRealId(selectedFolderId)
    if (!folderReady || anyRecycleBinView) return
    let cancelled = false
    const limit = pageSize
    const offset = (currentPage - 1) * limit
    // WI-173: All test cases sends no folderId, so the server pages the whole project.
    const folderId = selectedFolderId === ALL_CASES_VIEW ? undefined : selectedFolderId
    const conditionsJson = filterConditionCount > 0 ? JSON.stringify(filterGroupSet) : undefined
    const keyword = keywordSearch.trim() || undefined
    const sorted = orderMode === 'sorted'
    const apiSortBy =
      sorted
        ? sortBy === 'updated'
          ? 'updatedAt'
          : sortBy
        : undefined
    const apiSortDir = sorted ? (sortDir === 1 ? 'asc' : 'desc') : undefined
    setCasesPageLoading(true)
    const handle = window.setTimeout(() => {
      void loadCasesPage({
        limit,
        offset,
        folderId,
        includeArchived: archivedView,
        conditions: conditionsJson,
        keyword,
        statusChip: statusFilter,
        missingRequiredFields: missingRequiredFilter,
        sortBy: apiSortBy,
        sortDir: apiSortDir,
      })
        .then((result) => {
          if (cancelled) return
          let ids = result.cases.map((c) => c.id)
          const created = lastCreatedCaseRef.current
          const filterActive = filterConditionCount > 0 || statusFilter !== 'all' || missingRequiredFilter || !!keyword
          if (
            !archivedView &&
            !filterActive &&
            !sorted &&
            created &&
            created.projectId === activeProject.id &&
            createdCaseInFolderView(created.folderId, selectedFolderId, activeFolders)
          ) {
            ids = prependCaseId(ids, created.caseId, pageSize)
          }
          setServerPageIds(ids)
          setServerHasMore(result.hasMore)
          setServerKnownTotal(
            result.total ?? (result.hasMore ? null : offset + result.cases.length),
          )
          if (archivedView) {
            setArchivedKnownTotal(result.total ?? result.cases.length)
          }
          setCasesPageLoading(false)
        })
        .catch(() => {
          if (!cancelled) setCasesPageLoading(false)
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [pageSize, currentPage, selectedFolderId, activeProject.id, loadCasesPage, filterGroupSet, filterConditionCount, keywordSearch, statusFilter, missingRequiredFilter, orderMode, sortBy, sortDir, archivedView, anyRecycleBinView, activeFolders, casesMutationEpoch])

  useEffect(() => {
    if (!lastCreatedCase || lastCreatedCase.projectId !== activeProject.id) return
    if (archivedView || anyRecycleBinView) return
    const createdId = lastCreatedCase.caseId
    if (!createdCaseInFolderView(lastCreatedCase.folderId, selectedFolderId, activeFolders)) return
    const alreadyInjected = injectedCreatedCaseIdRef.current === createdId
    setServerPageIds((ids) => prependCaseId(ids, createdId, pageSize))
    if (!alreadyInjected) {
      injectedCreatedCaseIdRef.current = createdId
      setServerKnownTotal((n) => (n == null ? null : n + 1))
    }
    // A deep-linked case key in the URL wins. After Duplicate, lastCreatedCase
    // stays set to the copy; without this guard, remounting CasesScreen for
    // /testcases/tc/<original> (e.g. a requirement's TC-xxxx link) would steal
    // the detail panel and rewrite the URL to the duplicate.
    // BUG-164: decide once per creation. Closing the panel must not re-run the open.
    if (openedCreatedCaseIdRef.current === createdId) return
    openedCreatedCaseIdRef.current = createdId
    if (parseTestCaseKey(pathnameRef.current)) return
    const shouldOpen =
      lastCreatedCase.creationSource === 'quick_create'
        ? prefs.openPanelAfterQuickCreate
        : prefs.openPanelAfterCreate
    if (shouldOpen) setDetailCaseId(createdId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BUG-164: pathname is read at creation time, not a trigger; closing the panel bares the URL and re-ran this effect, reopening the created case
  }, [lastCreatedCase, activeProject.id, selectedFolderId, activeFolders, pageSize, archivedView, prefs.openPanelAfterCreate, prefs.openPanelAfterQuickCreate, anyRecycleBinView])

  const displayedCases = useMemo(() => {
    // Server paging applies chip / keyword / group-set / column sort on the API.
    // Preserve server order (map ids → cases); do not re-sort the page client-side.
    return serverPageIds
      .map((id) => activeCases.find((c) => c.id === id))
      .filter((c): c is Case => !!c)
  }, [serverPageIds, activeCases])
  const scopedSelection = selectionScope != null
  const allCasesSelected =
    displayedCases.length > 0 &&
    (scopedSelection || displayedCases.every((c) => selectedIds.has(c.id)))

  const pageSizeNum = pageSize
  const totalCases = serverKnownTotal ?? (currentPage - 1) * pageSizeNum + displayedCases.length
  const safePage = currentPage
  const pagedCases = displayedCases

  const detail = detailCaseId ? activeCases.find((c) => c.id === detailCaseId) ?? null : null

  const lastOpenedCaseRef = useRef<string | null>(null)
  useEffect(() => {
    if (!detailCaseId) {
      lastOpenedCaseRef.current = null
      return
    }
    if (lastOpenedCaseRef.current === detailCaseId) return
    lastOpenedCaseRef.current = detailCaseId
    const remembered = prefs.lastCaseDetailTabByCaseId[detailCaseId] ?? prefs.lastCaseDetailTab
    setDetailTab(remembered)
  }, [detailCaseId, prefs.lastCaseDetailTab, prefs.lastCaseDetailTabByCaseId])
  const detailIdx = detailCaseId
    ? displayedCases.findIndex((c) => c.id === detailCaseId)
    : -1

  useEffect(() => {
    // BUG-224: Activity lists the same versions, so it loads them too (cached: one fetch per case).
    if (!detail || (detailTab !== 'history' && detailTab !== 'activity')) return
    let cancelled = false
    setVersionsLoading(true)
    void ensureCaseVersions(detail.id).finally(() => {
      if (!cancelled) setVersionsLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [detail?.id, detailTab, ensureCaseVersions])

  useEffect(() => {
    if (!detail) return
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (detailIdx > 0) setDetailCaseId(displayedCases[detailIdx - 1].id)
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (detailIdx < displayedCases.length - 1) setDetailCaseId(displayedCases[detailIdx + 1].id)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [detail, detailIdx, displayedCases])

  function toggleFolder(id: string) {
    setOpenFolders((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
        folderDescendantIds(activeFolders, id).forEach((descendantId) => next.delete(descendantId))
      } else {
        next.add(id)
      }
      return next
    })
  }

  function selectFolder(id: string) {
    landingPendingRef.current = false
    setSelectedFolderId(id)
    setDetailCaseId(null)
    setSelectedIds(new Set())
    if (id !== '__unfiled__' && id !== ALL_CASES_VIEW) {
      const ancestors = folderAncestorIds(activeFolders, id)
      if (ancestors.length > 0) {
        setOpenFolders((prev) => {
          const next = new Set(prev)
          ancestors.forEach((aid) => next.add(aid))
          return next
        })
      }
    }
  }

  function toggleMaximize() {
    if (!detailMaximized) {
      const w = getComputedStyle(document.documentElement).getPropertyValue('--case-detail-width').trim()
      if (w) savedDetailWidth.current = w
      setDetailMaximized(true)
    } else {
      document.documentElement.style.setProperty('--case-detail-width', savedDetailWidth.current)
      setDetailMaximized(false)
    }
  }

  useEffect(() => {
    if (!detail) setDetailMaximized(false)
  }, [detail])

  useEffect(() => {
    if (quickOpen) quickInputRef.current?.focus()
  }, [quickOpen])

  // New cases from No folder or All test cases (WI-173) go to No folder.
  const targetFolderId = selectedFolderId === '__unfiled__' || selectedFolderId === ALL_CASES_VIEW ? null : selectedFolderId

  const drainQuickCreateQueue = useCallback(() => {
    if (quickCreateDrainingRef.current) return
    if (quickCreateQueueRef.current.length === 0) return
    quickCreateDrainingRef.current = true
    void (async () => {
      try {
        while (quickCreateQueueRef.current.length > 0) {
          const title = quickCreateQueueRef.current[0]!
          const createdId = await addCase(
            {
              title,
              folderId: targetFolderId,
              priority: 'Medium',
              type: 'Functional',
              preconditions: '—',
              steps: [{ id: newId('step'), action: 'Execute test steps', expected: 'Expected result documented', comments: [] }],
              generalComments: [],
              tags: [],
              assignee: quickCreateOwner?.displayName ?? '',
              assigneeId: quickCreateOwner?.userId ?? '',
            },
            // Quick Create spec (Riley, 2026-09-17 / BUG-52): bypass
            // required-custom-field enforcement here specifically -- the
            // panel has no field for custom values. The case is instead
            // blocked from being added to a run until required fields are
            // filled in (enforced server-side in TestRunService).
            { creationSource: 'quick_create' },
          )
          if (!createdId) {
            const remaining = [...quickCreateQueueRef.current]
            quickCreateQueueRef.current = []
            setQuickCreateFailedTitles(remaining)
            setQuickCreatePending(0)
            break
          }
          quickCreateQueueRef.current.shift()
          setQuickCreatePending(quickCreateQueueRef.current.length)
        }
      } finally {
        quickCreateDrainingRef.current = false
        if (quickCreateQueueRef.current.length > 0) {
          drainQuickCreateQueue()
        }
      }
    })()
  }, [addCase, targetFolderId, quickCreateOwner])

  function addQuickCase(title: string) {
    const trimmed = title.trim()
    if (!trimmed) return
    if (quickCreateQueueRef.current.length >= QUICK_CREATE_QUEUE_CAP) {
      setQuickCreateQueueFull(true)
      return
    }
    setQuickCreateQueueFull(false)
    setQuickCreateFailedTitles([])
    quickCreateQueueRef.current.push(trimmed)
    setQuickCreatePending(quickCreateQueueRef.current.length)
    setQuickText('')
    requestAnimationFrame(() => quickInputRef.current?.focus())
    drainQuickCreateQueue()
  }

  function requeueFailedQuickCreates() {
    if (quickCreateFailedTitles.length === 0) return
    const remainingCap = QUICK_CREATE_QUEUE_CAP - quickCreateQueueRef.current.length
    const toRequeue = quickCreateFailedTitles.slice(0, remainingCap)
    const leftover = quickCreateFailedTitles.slice(remainingCap)
    quickCreateQueueRef.current.push(...toRequeue)
    setQuickCreatePending(quickCreateQueueRef.current.length)
    setQuickCreateFailedTitles(leftover)
    setQuickCreateQueueFull(leftover.length > 0)
    drainQuickCreateQueue()
  }

  const newFolderDraftParentId = newFolderDraft?.parentId ?? null

  useEffect(() => {
    if (!newFolderDraft) return
    if (newFolderDraft.parentId) {
      const ancestors = folderAncestorIds(activeFolders, newFolderDraft.parentId)
      setOpenFolders((prev) => {
        const next = new Set(prev)
        next.add(newFolderDraft.parentId!)
        ancestors.forEach((aid) => next.add(aid))
        return next
      })
    }
    requestAnimationFrame(() => {
      const el = newFolderInputRef.current
      if (el) {
        el.focus()
        el.select()
      }
    })
  }, [newFolderDraft, activeFolders])

  function startCreateFolder() {
    if (!canCreateCases) return
    const parentId = selectedFolderId === '__unfiled__' || selectedFolderId === ALL_CASES_VIEW ? null : selectedFolderId
    setNewFolderDraft({ parentId })
  }

  function commitNewFolder(name: string) {
    if (!newFolderDraft) return
    const trimmed = name.trim()
    if (!trimmed) {
      setNewFolderDraft(null)
      return
    }
    const parentId = newFolderDraft.parentId
    void addFolder(trimmed, parentId).then((id) => {
      if (id) selectFolder(id)
    })
    setNewFolderDraft(null)
    if (parentId) {
      const ancestors = folderAncestorIds(activeFolders, parentId)
      setOpenFolders((prev) => {
        const next = new Set(prev)
        next.add(parentId)
        ancestors.forEach((aid) => next.add(aid))
        return next
      })
    }
  }

  function cancelNewFolder() {
    setNewFolderDraft(null)
  }

  function commitFolderRename(folderId: string, name: string) {
    const trimmed = name.trim()
    setEditingFolderId(null)
    if (!trimmed) return
    const existing = activeFolders.find((folder) => folder.id === folderId)
    if (!existing || existing.name === trimmed) return
    void updateFolder(folderId, { name: trimmed })
  }

  function requestFolderDelete(folderId: string) {
    setDeleteFolderConfirmId(folderId)
  }

  const countByFolderId = useMemo(() => {
    if (folderCountProjectId === activeProject.id) return folderCaseCounts
    const direct = new Map<string, number>()
    for (const testCase of activeCases) {
      if (testCase.archivedAt) continue
      const key = testCase.folderId ?? '__unfiled__'
      direct.set(key, (direct.get(key) ?? 0) + 1)
    }
    const totals = new Map<string, number>(direct)
    for (const folder of activeFolders) {
      if (!totals.has(folder.id)) totals.set(folder.id, 0)
    }
    for (const folder of activeFolders) {
      const mine = direct.get(folder.id) ?? 0
      if (mine === 0) continue
      for (const ancestor of folderIndex.ancestorsOf(folder.id)) totals.set(ancestor.id, (totals.get(ancestor.id) ?? 0) + mine)
    }
    return totals
  }, [activeCases, activeFolders, activeProject.id, folderCaseCounts, folderCountProjectId, folderIndex])

  const projectTotalCount =
    folderCountProjectId === activeProject.id
      ? projectCaseCount
      : activeCases.filter((testCase) => !testCase.archivedAt).length

  const folderScopeCount = (() => {
    if (selectedFolderId === '__archived__') return archivedCount
    if (selectedFolderId === ALL_CASES_VIEW) return projectTotalCount
    return countByFolderId.get(selectedFolderId) ?? 0
  })()

  const unfiledCount = countByFolderId.get('__unfiled__') ?? 0
  // WI-164: the No folder row leaves the tree when it holds no cases. It waits for the server's counts (the loaded-case
  // fallback would flash it), and stays while it is the open view or a case drag needs it as a drop target.
  const showNoFolderRow =
    (folderCountProjectId === activeProject.id && unfiledCount > 0) ||
    selectedFolderId === '__unfiled__' ||
    caseDragActive

  const folderBulkScope: CaseBulkScope | null =
    selectedFolderId === '__unfiled__'
      ? { folderId: '__unfiled__' }
      : isRealId(selectedFolderId)
        ? { folderId: selectedFolderId }
        : null
  const scopedCount =
    selectionScope === 'project'
      ? projectTotalCount
      : isArchivedBulkScope(selectionScope)
        ? archivedCount
        : selectionScope && typeof selectionScope === 'object'
          ? folderScopeCount
          : selectedIds.size
  /** The selection's scope for actions that take only library scopes (not the Archive scope). */
  const libraryScope: CaseBulkScope | undefined = isLibraryBulkScope(selectionScope) ? selectionScope : undefined
  const pageSelectCount = displayedCases.length
  // Scopes are unfiltered, so no Select all offer while a keyword or filter narrows the list.
  const canOfferFolderScope =
    !archivedView &&
    !anyRecycleBinView &&
    !filterIsActive &&
    folderBulkScope != null &&
    folderScopeCount > pageSelectCount
  // WI-173: All test cases is the project, so its offer compares against the page, not a folder.
  const canOfferProjectScope =
    !archivedView &&
    !anyRecycleBinView &&
    !filterIsActive &&
    projectTotalCount > (allCasesView ? pageSelectCount : folderScopeCount)
  const canOfferArchivedScope = archivedView && !filterIsActive && archivedCount > pageSelectCount
  const showScopeBanner =
    !anyRecycleBinView &&
    allCasesSelected &&
    (canOfferFolderScope || canOfferProjectScope || canOfferArchivedScope || scopedSelection)

  function selectionBulkBody(): Pick<BulkCasesBody, 'caseIds' | 'scope'> {
    return selectionScope ? { scope: selectionScope } : { caseIds: [...selectedIds].filter(isRealId) }
  }

  /** Loads the server's count for a bulk confirmation; stale answers are dropped. */
  function requestBulkPreview(
    action: BulkCaseAction,
    bodyOverride?: Pick<BulkCasesBody, 'caseIds' | 'scope'>,
    extra?: Pick<BulkCasesBody, 'assignedTo'>,
  ) {
    const body = bodyOverride ?? selectionBulkBody()
    requestPreview(body, () => previewBulkCases(activeProject.id, { action, ...body, ...extra }))
  }

  function requestPreview(body: Pick<BulkCasesBody, 'caseIds' | 'scope'>, fetchPreview: () => Promise<BulkCasesPreview>) {
    const seq = ++bulkPreviewSeqRef.current
    if (!isRealId(activeProject.id) || (!body.scope && (body.caseIds?.length ?? 0) === 0)) {
      setBulkPreview({ loading: false, result: { count: selectedIds.size, skipped: [] }, error: null })
      return
    }
    setBulkPreview({ loading: true, result: null, error: null })
    fetchPreview()
      .then((result) => {
        if (seq === bulkPreviewSeqRef.current) setBulkPreview({ loading: false, result, error: null })
      })
      .catch((err: unknown) => {
        if (seq !== bulkPreviewSeqRef.current) return
        setBulkPreview({
          loading: false,
          result: null,
          error: err instanceof Error ? err.message : 'The server did not answer.',
        })
      })
  }

  /** The confirmation's number: the server's once it arrives, the client's with "…" until then. */
  const bulkPreviewCountLabel = bulkPreview.result
    ? casesNoun(bulkPreview.result.count)
    : `${casesNoun(scopedCount)}…`
  const bulkPreviewBlocked = bulkPreview.loading || !!bulkPreview.error || !bulkPreview.result
  const bulkPreviewSkipLines = (bulkPreview.result?.skipped ?? [])
    .filter((skip) => skip.count > 0)
    .map((skip) => `${formatCount(skip.count)} ${skipReasonText(skip.reason, skip.count)} and will be left alone${skip.sampleCaseRefs.length > 0 ? ` (${skip.sampleCaseRefs.join(', ')}${skip.count > skip.sampleCaseRefs.length ? ', …' : ''})` : ''}.`)
  const bulkDeleteMessage = (() => {
    const result = bulkPreview.result
    if (!result) {
      return (
        <>
          Delete {bulkPreviewCountLabel}? They move to the case recycle bin, where they can be restored.
          {bulkPreview.error ? (
            <div style={{ marginTop: 8, color: 'var(--fail)' }}>
              Couldn&apos;t get the count from the server: {bulkPreview.error}
            </div>
          ) : null}
        </>
      )
    }
    const kept = result.skipped.find((skip) => skip.reason === 'has_run_results')
    const already = skippedCount(result, 'already_recycled')
    const keptCount = kept?.count ?? 0
    const total = result.count + keptCount + already
    if (result.count === 0) {
      return (
        <>
          None of these {casesNoun(total)} can be deleted:{' '}
          {keptCount > 0
            ? `${keptCount === total ? (total === 1 ? 'it has' : 'they all have') : `${formatCount(keptCount)} have`} run results, and cases with run results are kept.`
            : 'they are already in the case recycle bin.'}
        </>
      )
    }
    const sample = kept && kept.sampleCaseRefs.length > 0
      ? ` (${kept.sampleCaseRefs.join(', ')}${keptCount > kept.sampleCaseRefs.length ? ', …' : ''})`
      : ''
    return (
      <>
        {keptCount > 0 ? (
          <>
            Delete {casesNoun(total)}? {formatCount(keptCount)} {keptCount === 1 ? 'has' : 'have'} run results and
            will be kept{sample}. The other {formatCount(result.count)} move to the case recycle bin, where
            they can be restored.
          </>
        ) : (
          <>Delete {casesNoun(result.count)}? They move to the case recycle bin, where they can be restored.</>
        )}
        {already > 0 ? (
          <div style={{ marginTop: 8 }}>
            {formatCount(already)} {skipReasonText('already_recycled', already)}.
          </div>
        ) : null}
      </>
    )
  })()
  const bulkPreviewNotice = bulkPreview.error ? (
    <div style={{ marginTop: 8, color: 'var(--fail)' }}>
      Couldn&apos;t get the count from the server: {bulkPreview.error}
    </div>
  ) : bulkPreviewSkipLines.length > 0 ? (
    <div style={{ marginTop: 8 }}>
      {bulkPreviewSkipLines.join(' ')}
    </div>
  ) : null

  /** Bulk jobs show under the bell's Background Jobs tab; the server writes the finished notification. */
  function trackBulkJob(_label: string) {
    let started = false
    return (job: BulkJobView) => {
      if (job.status === 'succeeded' || job.status === 'failed') {
        refreshJobs()
        refreshNotifications({ settle: true })
      } else if (!started) {
        started = true
        refreshJobs()
      }
    }
  }

  function clearSelection() {
    setSelectedIds(new Set())
    setSelectionScope(null)
  }

  // ── Area D-bulk (task 07): drag-and-drop + bulk action helpers ──

  const dragIdsFor = useCallback(
    (caseId: string): string[] => (selectedIds.has(caseId) ? [...selectedIds] : [caseId]),
    [selectedIds],
  )

  const startCaseDrag = useCallback(
    (e: React.DragEvent, caseId: string) => {
      const ids = dragIdsFor(caseId)
      e.dataTransfer.setData('application/x-testlane-cases', JSON.stringify(ids))
      e.dataTransfer.effectAllowed = 'move'
      // Count badge as a custom drag image for multi-select drags.
      const badge = document.createElement('div')
      badge.textContent = ids.length === 1 ? '1 case' : `${ids.length} cases`
      badge.style.cssText =
        'position:fixed;top:-100px;left:-100px;background:#1565C0;color:#fff;font-size:11px;font-weight:600;padding:3px 9px;border-radius:10px;font-family:system-ui'
      document.body.appendChild(badge)
      dragImageRef.current = badge
      e.dataTransfer.setDragImage(badge, 12, 12)
      // Changing the DOM inside dragstart can cancel the drag in Chrome, so the No folder row appears a frame later.
      caseDragLiveRef.current = true
      requestAnimationFrame(() => {
        if (caseDragLiveRef.current) setCaseDragActive(true)
      })
    },
    [dragIdsFor],
  )

  const endCaseDrag = useCallback(() => {
    dragImageRef.current?.remove()
    dragImageRef.current = null
    setDragOverCaseId(null)
    setDragOverFolderId(null)
    caseDragLiveRef.current = false
    setCaseDragActive(false)
  }, [])

  // A drop can move the dragged row out of the list, and then its own dragend never reaches React:
  // clear the flag from the document too, on every way a drag ends (drop anywhere, Escape, drop outside).
  // Capture phase, so a drop handler's stopPropagation can't hide it; deferred, so the No folder row is still
  // mounted when React delivers the drop to it.
  useEffect(() => {
    if (!caseDragActive) return
    const clear = () => {
      caseDragLiveRef.current = false
      window.setTimeout(() => {
        dragImageRef.current?.remove()
        dragImageRef.current = null
        setCaseDragActive(false)
      }, 0)
    }
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', clear, true)
    return () => {
      document.removeEventListener('dragend', clear, true)
      document.removeEventListener('drop', clear, true)
    }
  }, [caseDragActive])

  const readDraggedCaseIds = (e: React.DragEvent): string[] | null => {
    const raw = e.dataTransfer.getData('application/x-testlane-cases')
    if (!raw) return null
    try {
      const ids = JSON.parse(raw) as string[]
      return Array.isArray(ids) && ids.length > 0 ? ids : null
    } catch {
      return null
    }
  }

  const handleDropOnRow = useCallback(
    (e: React.DragEvent, targetCase: Case) => {
      e.preventDefault()
      e.stopPropagation()
      const ids = readDraggedCaseIds(e)
      setDragOverCaseId(null)
      if (!ids || ids.includes(targetCase.id)) return
      // row → row = reorder (insert before target, adopting the target row's folder)
      reorderCases(ids, targetCase.folderId ?? null, targetCase.id)
      setSelectedIds(new Set())
    },
    [reorderCases],
  )

  const handleDropOnFolder = useCallback(
    (e: React.DragEvent, folderId: string | null) => {
      e.preventDefault()
      e.stopPropagation()
      setDragOverFolderId(null)
      const caseIds = readDraggedCaseIds(e)
      if (caseIds) {
        // row → folder = move (real folder PATCH via moveCases)
        moveCases(caseIds, folderId)
        setSelectedIds(new Set())
      }
    },
    [moveCases],
  )

  function bulkAddToRun(runId: string, label: string) {
    setAddToRunMenuOpen(false)
    if (libraryScope) {
      // A scope asks first, with the server's count (cases already in the run are skipped).
      setAddToRunConfirm({ runId, label })
      requestPreview({ scope: libraryScope }, () => previewAddCasesToRun(activeProject.id, { runId, scope: libraryScope }))
      return
    }
    // Picked rows run at once, as before; the selection clears only on success.
    void addCasesToRun(runId, [...selectedIds], undefined, undefined, label).then((ok) => {
      if (ok) clearSelection()
    })
  }

  function confirmBulkAddToRun() {
    const target = addToRunConfirm
    setAddToRunConfirm(null)
    if (!target || !libraryScope) return
    void addCasesToRun(target.runId, [], libraryScope, trackBulkJob('Adding cases to the run'), target.label).then((ok) => {
      if (ok) clearSelection()
    })
  }

  /** WI-21: the case bin's bulk Restore (page or the whole bin) asks first, with the server's count. */
  function requestBinRestore(selection: { ids: string[]; all: boolean }) {
    setBinRestore(selection)
    requestBulkPreview(
      'restore_recycled',
      selection.all ? { scope: { recycleBin: true } } : { caseIds: selection.ids.filter(isRealId) },
    )
  }

  function confirmBinRestore() {
    const selection = binRestore
    setBinRestore(null)
    if (!selection) return
    const large = selection.all || selection.ids.length >= 1000
    void restoreRecycledCases(
      selection.all ? [] : selection.ids,
      selection.all ? { recycleBin: true } : undefined,
      large ? trackBulkJob('Restoring test cases') : undefined,
    ).then((ok) => {
      // Clear the bin's selection and reload its page and counts.
      if (ok) setCaseBinResetNonce((n) => n + 1)
    })
  }

  function bulkClone() {
    requestBulkPreview('copy')
    setBulkCloneConfirmOpen(true)
  }

  function confirmBulkClone() {
    setBulkCloneConfirmOpen(false)
    // BUG-165: one server copy for picked rows and scopes; each copy stays in its case's folder.
    void copyCasesServer(
      { caseIds: [...selectedIds], scope: libraryScope, preset: 'clone' },
      libraryScope ? trackBulkJob('Cloning test cases') : undefined,
    ).then((ok) => {
      if (ok) clearSelection()
    })
  }

  function bulkAssign(assignee: { userId: string; displayName: string }) {
    setAssignMenuOpen(false)
    if (libraryScope) {
      // WI-12: a scope asks first, with the server's count.
      setAssignConfirm(assignee)
      requestBulkPreview('assign', undefined, { assignedTo: assignee.userId })
      return
    }
    // Picked rows run at once, as before. The selection clears only once the server confirms.
    void assignCases([...selectedIds], assignee).then((ok) => {
      if (ok) clearSelection()
    })
  }

  function confirmBulkAssign() {
    const assignee = assignConfirm
    setAssignConfirm(null)
    if (!assignee || !libraryScope) return
    void assignCases([...selectedIds], assignee, libraryScope, trackBulkJob('Assigning test cases')).then((ok) => {
      if (ok) clearSelection()
    })
  }

  function bulkArchive() {
    requestBulkPreview('archive')
    setBulkArchiveConfirmOpen(true)
  }

  function confirmBulkArchive() {
    setBulkArchiveConfirmOpen(false)
    void archiveCases(
      [...selectedIds],
      libraryScope,
      libraryScope ? trackBulkJob('Archiving test cases') : undefined,
    ).then((ok) => {
      if (ok) clearSelection()
    })
  }

  function bulkUnarchive() {
    requestBulkPreview('unarchive')
    setBulkUnarchiveConfirmOpen(true)
  }

  function confirmBulkUnarchive() {
    setBulkUnarchiveConfirmOpen(false)
    void unarchiveCases(
      [...selectedIds],
      selectionScope ?? undefined,
      selectionScope ? trackBulkJob('Unarchiving test cases') : undefined,
    ).then((ok) => {
      if (ok) clearSelection()
    })
  }

  function bulkDelete() {
    requestBulkPreview('recycle')
    setBulkDeleteConfirmOpen(true)
  }

  function confirmBulkDelete() {
    setBulkDeleteConfirmOpen(false)
    const openCaseId = detailCaseId
    const openCaseSelected = !!openCaseId && (!!libraryScope || selectedIds.has(openCaseId))
    // One server call for picked rows and scopes alike; cases with run results are kept.
    void recycleCases(
      [...selectedIds],
      libraryScope,
      libraryScope ? trackBulkJob('Deleting test cases') : undefined,
    ).then(async (ok) => {
      if (!ok) return
      clearSelection()
      if (!openCaseId || !openCaseSelected || !isRealId(activeProject.id)) return
      // Close the Case Panel only if its case really went to the recycle bin (it may have been kept).
      const current = await fetchRealCase(activeProject.id, openCaseId).catch(() => null)
      if (!current || current.recycledAt) setDetailCaseId((id) => (id === openCaseId ? null : id))
    })
  }

  // VF-19 — runs holding a real recorded result for this case. Mirrors the
  // server's findRunsWithRecordedResults(); the server is the authority.
  // Current status covers case- and step-level results the client has synced;
  // a 'result' executionLog entry covers a case that was executed and later
  // Cleared back to Not run (the server's run_case_events check).
  function runsWithResultsFor(caseId: string) {
    return activeRuns.filter((r) => {
      const exec = r.executions[caseId]
      if (exec && exec.status !== 'Not run') return true
      return (r.executionLog ?? []).some(
        (entry) => entry.caseId === caseId && entry.event !== 'created',
      )
    })
  }

  // Any open (unsealed) run can accept added cases now that addCasesToRun() has a real-run path
  // (FreshProvider.tsx addCasesToRun -> addRealCasesToRun). Previously restricted to local/temp
  // runs only (RUNS-14) before that server path existed.
  const openUnsealedRuns = useMemo(
    () => activeRuns.filter((r) => !r.sealed),
    [activeRuns],
  )

  const selectedFolderTitle = selectedFolderId === ALL_CASES_VIEW
    ? 'All test cases'
    : selectedFolderId === '__unfiled__'
    ? 'No folder'
    : selectedFolderId === '__archived__'
    ? 'Archived'
    : selectedFolderId === '__recycle_bin__'
    ? 'Recycle Bin'
    : selectedFolderId === '__folder_recycle_bin__'
    ? 'Folder Recycle Bin'
    : (activeFolders.find((f) => f.id === selectedFolderId)?.name ?? 'Folder')

  // WI-146: the folder the Export menu's first item exports (a real folder or No folder); none for All test cases.
  const exportFolderId: string | null =
    selectedFolderId === '__unfiled__' ? '__unfiled__' : isRealId(selectedFolderId) ? selectedFolderId : null

  /**
   * WI-146: download the cases CSV. A temporary `<a download>` to the route, so the browser streams the file to disk
   * (no fetch into a Blob: a large project's file would sit in the tab's memory) and the page stays put.
   */
  function exportCasesCsv(scope: 'folder' | 'all') {
    setExportMenuOpen(false)
    if (projectMismatch || !isRealId(activeProject.id)) return
    const count = scope === 'folder' ? folderScopeCount : projectTotalCount
    if (count === 0) return
    const query = scope === 'folder' && exportFolderId ? `?folderId=${encodeURIComponent(exportFolderId)}` : ''
    const link = document.createElement('a')
    link.href = `/api/projects/${encodeURIComponent(activeProject.id)}/cases/export${query}`
    link.download = ''
    link.rel = 'noopener'
    document.body.appendChild(link)
    link.click()
    link.remove()
    notifyInfo(
      `Exporting ${count.toLocaleString('en-US')} test case${count === 1 ? '' : 's'}. Your download will start in a moment.`,
    )
  }

  function openCreateRunModal(scope: 'folder' | 'all') {
    setCreateRunMenuOpen(false)
    if (!canCreateRuns) return
    setCreateRunModal({ scope })
  }

  // WI-47: the source the shared modal shows and snapshots. A folder with 0 cases, or an empty project, can't submit.
  const createRunCaseSource: CreateRunCaseSource | undefined = !createRunModal
    ? undefined
    : createRunModal.scope === 'all'
      ? { kind: 'all', count: projectTotalCount }
      : {
          kind: 'folder',
          folderId: selectedFolderId === '__unfiled__' ? null : selectedFolderId,
          count: folderScopeCount,
          label: folderLabel(activeFolders, selectedFolderId === '__unfiled__' ? null : selectedFolderId),
        }

  // BUG-02: remount the whole Cases subtree on project change so piecemeal
  // local-state resets don't paint an intermediate flicker frame.
  return (
    <div className="view" key={activeProject.id}>
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'cases', 'Test cases', detail?.caseKey)}
      />
      <div className={`tc-lay${detailMaximized ? ' dp-maximized' : ''}`}>
        <div className="suite-tree">
          <div className="st-hd">
            <i className="ti ti-folder" style={{ fontSize: 17, color: 'var(--text3)' }} />
            <span className="st-ttl">Folders</span>
            <button
              type="button"
              className="st-iconbtn"
              onClick={startCreateFolder}
              title={(canCreateCases ? undefined : roleBlockedTitle(roleRead, "Your role can't add folders in this project.")) ?? 'Add folder'}
              aria-label="Add folder"
              aria-disabled={!canCreateCases}
              style={!canCreateCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
            >
              <i className="ti ti-plus" style={{ fontSize: 16 }} />
            </button>
          </div>
          <div className="st-filter-wrap">
            <input
              type="text"
              placeholder="Filter folders…"
              value={folderSearch}
              onChange={(e) => setFolderSearch(e.target.value)}
            />
          </div>
          <div className="st-body">
            {/* WI-173: every live case in the project, paged on the server. Not a drop target. */}
            <div
              className={`st-sec${allCasesView ? ' on' : ''}`}
              style={{ marginBottom: 4 }}
              onClick={() => selectFolder(ALL_CASES_VIEW)}
            >
              <span className="st-tog" style={{ visibility: 'hidden' }}>▶</span>
              <i className="ti ti-stack st-folder-icon" />
              All test cases
              <span className="st-ct">{projectTotalCount}</span>
            </div>
            {showNoFolderRow ? (
            <div
              className={`st-sec${selectedFolderId === '__unfiled__' ? ' on' : ''}${dragOverFolderId === '__unfiled__' ? ' drag-over-folder' : ''}`}
              style={{ marginBottom: 4 }}
              onClick={() => selectFolder('__unfiled__')}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('application/x-testlane-cases')) {
                  e.preventDefault()
                  setDragOverFolderId('__unfiled__')
                }
              }}
              onDrop={(e) => handleDropOnFolder(e, null)}
            >
              <span className="st-tog" style={{ visibility: 'hidden' }}>▶</span>
              <i className="ti ti-folder-off st-folder-icon" />
              No folder
              <span className="st-ct">{unfiledCount}</span>
            </div>
            ) : null}
            {rootFolders.map((folder) => (
              <FolderTreeNode
                key={folder.id}
                folder={folder}
                depth={0}
                cases={activeCases}
                folders={activeFolders}
                countByFolderId={countByFolderId}
                childFolders={childFolders}
                openFolders={openFolders}
                selectedFolderId={selectedFolderId}
                newFolderDraftParentId={newFolderDraftParentId}
                newFolderInputRef={newFolderInputRef}
                visibleFolderIds={visibleFolderIds}
                onToggleFolder={toggleFolder}
                onSelectFolder={selectFolder}
                onCommitNewFolder={commitNewFolder}
                onCancelNewFolder={cancelNewFolder}
                editingFolderId={editingFolderId}
                onBeginRename={setEditingFolderId}
                onCommitRename={commitFolderRename}
                onDeleteFolder={requestFolderDelete}
                onOrganiseFolder={(folderId) =>
                  setMoveCopy({ subject: { kind: 'folder', folderId }, mode: 'move' })
                }
                canEditFolders={canEditCases}
                canDeleteFolders={canDeleteCases}
                dragOverFolderId={dragOverFolderId}
                onFolderDragOver={(e, folderId) => {
                  if (e.dataTransfer.types.includes('application/x-testlane-cases')) {
                    e.preventDefault()
                    setDragOverFolderId(folderId)
                  }
                }}
                onFolderDrop={(e, folderId) => handleDropOnFolder(e, folderId)}
              />
            ))}
            {newFolderDraft && newFolderDraftParentId === null ? (
              <NewFolderInput
                inputRef={newFolderInputRef}
                onCommit={commitNewFolder}
                onCancel={cancelNewFolder}
              />
            ) : null}
            {archivedCount > 0 || archivedView ? (
              <div
                className={`st-sec${archivedView ? ' on' : ''}`}
                style={{ marginTop: 8, borderTop: '1px solid var(--border)', paddingTop: 8 }}
                onClick={() => selectFolder('__archived__')}
              >
                <i className="ti ti-archive" style={{ fontSize: 11, marginRight: 3, color: 'var(--text3)' }} />
                Archived
                <span className="st-ct" style={{ marginLeft: 'auto' }}>{archivedCount}</span>
              </div>
            ) : null}
            {caseBinTotal > 0 || recycleBinView ? (
              <div
                className={`st-sec${recycleBinView ? ' on' : ''}`}
                style={{ marginTop: 4 }}
                onClick={() => selectFolder('__recycle_bin__')}
              >
                <i className="ti ti-trash" style={{ fontSize: 11, marginRight: 3, color: 'var(--text3)' }} />
                Recycle Bin
                <span className="st-ct" style={{ marginLeft: 'auto' }}>{caseBinTotal}</span>
              </div>
            ) : null}
            {folderRecycleBinRows.length > 0 || folderRecycleBinView ? (
              <div
                className={`st-sec${folderRecycleBinView ? ' on' : ''}`}
                style={{ marginTop: 4 }}
                onClick={() => selectFolder('__folder_recycle_bin__')}
              >
                <i className="ti ti-folder-off" style={{ fontSize: 11, marginRight: 3, color: 'var(--text3)' }} />
                Folder Recycle Bin
                <span className="st-ct" style={{ marginLeft: 'auto' }}>{folderRecycleBinRows.length}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="resizer-v" data-resize="suite-tree" data-min="200" data-max="360" />

        <div className="tc-main">
          <div className="tc-toolbar">
            <h3 className="tc-toolbar-title">{selectedFolderTitle}</h3>
            <div className="tc-toolbar-actions">
              {!archivedView && !anyRecycleBinView ? (
                <>
              <div style={{ position: 'relative' }} ref={createRunMenuRef}>
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  disabled={projectTotalCount === 0}
                  title={createRunsBlocked ?? (projectTotalCount === 0 ? 'Add test cases before creating a run' : undefined)}
                  onClick={() => {
                    if (canCreateRuns) setCreateRunMenuOpen((v) => !v)
                  }}
                  aria-disabled={!canCreateRuns}
                  style={!canCreateRuns ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                >
                  <i className="ti ti-player-play" style={{ fontSize: 12 }} /> Create test run
                  <i className="ti ti-chevron-down" style={{ fontSize: 10, marginLeft: 2 }} />
                </button>
                {createRunMenuOpen ? (
                  <div
                    style={{
                      position: 'absolute',
                      top: '100%',
                      right: 0,
                      marginTop: 4,
                      background: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      boxShadow: '0 4px 16px rgba(0,0,0,.18)',
                      zIndex: 200,
                      minWidth: 220,
                      padding: 4,
                    }}
                  >
                    {allCasesView ? null : (
                      <button
                        type="button"
                        className="ctx-item"
                        onClick={() => openCreateRunModal('folder')}
                      >
                        <i className="ti ti-folder" /> Cases in current folder ({folderScopeCount})
                      </button>
                    )}
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => openCreateRunModal('all')}
                    >
                      <i className="ti ti-stack" /> All project cases ({projectTotalCount})
                    </button>
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                className="btn btn-neutral btn-sm"
                aria-disabled={!canImportCases}
                title={canImportCases ? undefined : roleBlockedTitle(roleRead, "Your role can't import test cases.")}
                style={!canImportCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                onClick={() => {
                  if (canImportCases) void openImportWizard()
                }}
              >
                <i className="ti ti-upload" style={{ fontSize: 12 }} /> Import
              </button>
              <div style={{ position: 'relative' }} ref={exportMenuRef}>
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  aria-haspopup="menu"
                  aria-expanded={exportMenuOpen}
                  onClick={() => setExportMenuOpen((v) => !v)}
                >
                  <i className="ti ti-download" style={{ fontSize: 12 }} /> Export
                  <i className="ti ti-chevron-down" style={{ fontSize: 10, marginLeft: 2 }} />
                </button>
                {exportMenuOpen ? (
                  <div
                    role="menu"
                    aria-label="Export test cases"
                    style={{
                      position: 'absolute',
                      top: '100%',
                      right: 0,
                      marginTop: 4,
                      background: 'var(--surface)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      boxShadow: '0 4px 16px rgba(0,0,0,.18)',
                      zIndex: 200,
                      minWidth: 220,
                      padding: 4,
                    }}
                  >
                    {exportFolderId ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="ctx-item"
                        disabled={folderScopeCount === 0}
                        title={folderScopeCount === 0 ? 'This folder has no test cases to export.' : undefined}
                        style={folderScopeCount === 0 ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                        onClick={() => exportCasesCsv('folder')}
                      >
                        <i className="ti ti-folder" /> Cases in current folder ({folderScopeCount})
                      </button>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      className="ctx-item"
                      disabled={projectTotalCount === 0}
                      title={projectTotalCount === 0 ? 'This project has no test cases to export.' : undefined}
                      style={projectTotalCount === 0 ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                      onClick={() => exportCasesCsv('all')}
                    >
                      <i className="ti ti-stack" /> All project cases ({projectTotalCount})
                    </button>
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-disabled={!canCreateCases}
                title={createCasesBlocked}
                style={!canCreateCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                onClick={() => {
                  if (canCreateCases) setQuickOpen((v) => !v)
                }}
              >
                <i className="ti ti-bolt" style={{ fontSize: 12 }} /> Quick create
              </button>
              <button
                type="button"
                className="btn btn-p btn-sm"
                aria-disabled={!canCreateCases}
                title={createCasesBlocked}
                style={!canCreateCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                onClick={() => {
                  if (canCreateCases) openCreateCase(targetFolderId)
                }}
              >
                <i className="ti ti-plus" style={{ fontSize: 12 }} /> New case
              </button>
                </>
              ) : null}
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text2)' }}>
                <input
                  type="checkbox"
                  checked={prefs.openPanelAfterCreate}
                  onChange={(e) => updateUiPrefs({ openPanelAfterCreate: e.target.checked })}
                />
                Open panel after create
              </label>
              <select
                className="inp"
                style={{ fontSize: 11, padding: '2px 6px' }}
                value={prefs.tableRowDensity}
                aria-label="Table row height"
                onChange={(e) =>
                  updateUiPrefs({ tableRowDensity: e.target.value as 'compact' | 'regular' | 'tall' })
                }
              >
                <option value="compact">Compact rows</option>
                <option value="regular">Regular rows</option>
                <option value="tall">Tall rows</option>
              </select>
              {!detail && selectedIds.size === 1 ? (
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  onClick={() => setDetailCaseId(Array.from(selectedIds)[0])}
                >
                  <i className="ti ti-layout-sidebar-right" style={{ fontSize: 12 }} /> Details
                </button>
              ) : null}
            </div>
          </div>
          <div className="tc-bar">
            {STATUS_CHIPS.map(({ label, value }) => (
              <button
                key={label}
                type="button"
                className={`chip${statusFilter === value ? ' on' : ''}`}
                aria-pressed={statusFilter === value}
                onClick={() => { setStatusFilter(value); setDetailCaseId(null) }}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              className={`chip${missingRequiredFilter ? ' on' : ''}`}
              aria-pressed={missingRequiredFilter}
              onClick={() => {
                setMissingRequiredFilter((current) => !current)
                setDetailCaseId(null)
              }}
            >
              Missing required fields
            </button>

            <div style={{ width: 1, height: 14, background: 'var(--border)', margin: '0 2px' }} />

            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className={`chip${filterConditionCount > 0 ? ' on' : ''}`}
                onClick={() => setFilterPanelOpen((v) => !v)}
              >
                <i className="ti ti-filter" style={{ fontSize: 11 }} /> Filter
                {filterConditionCount > 0 ? (
                  <span style={{
                    marginLeft: 4,
                    background: 'var(--accent)',
                    color: 'var(--on-accent)',
                    borderRadius: 8,
                    padding: '0 5px',
                    fontSize: 10,
                    fontWeight: 700,
                  }}>
                    {filterConditionCount}
                  </span>
                ) : null}
              </button>

              {filterPanelOpen ? (
                <div
                  ref={filterPanelRef}
                  style={{
                    position: 'absolute',
                    top: '100%',
                    left: 0,
                    zIndex: 200,
                    marginTop: 4,
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    boxShadow: '0 4px 16px rgba(0,0,0,.18)',
                    padding: 10,
                    minWidth: 520,
                    maxWidth: 640,
                  }}
                >
                  {droppedFilterFields.length > 0 ? (
                    <div className="cb-unknown" role="status">
                      Unknown filter field{droppedFilterFields.length === 1 ? '' : 's'} dropped:{' '}
                      {droppedFilterFields.join(', ')}. The rest of the filter still applies.
                    </div>
                  ) : null}
                  <ConditionBuilder
                    groups
                    fields={casesFilterFields}
                    groupSet={filterGroupSet}
                    onChange={(next) => {
                      setFilterGroupSet(next)
                      setDroppedFilterFields([])
                      setDetailCaseId(null)
                    }}
                    defaultFieldId="title"
                    datalistPrefix="cases-filter"
                    getValueChoices={(field) =>
                      caseFilterValueChoices(field, activeCases, memberNames, activeCustomFieldsForFilter)
                    }
                  />
                  {filterConditionCount > 0 ? (
                    <button
                      type="button"
                      style={{ background: 'none', border: 'none', color: 'var(--text3)', fontSize: 11, cursor: 'pointer', textAlign: 'left', padding: 0, marginTop: 6 }}
                      onClick={() => {
                        setFilterGroupSet(EMPTY_FILTER_GROUP_SET)
                        setDroppedFilterFields([])
                      }}
                    >
                      Clear all
                    </button>
                  ) : null}

                  {/* Area K: saved filters */}
                  <div className="sf-sec">
                    <div className="sf-lbl">Saved filters (this project)</div>
                    {savedCaseFilters.length === 0 ? (
                      <div className="sf-empty">No saved filters yet.</div>
                    ) : (
                      savedCaseFilters.map((f) => (
                        <div key={f.id} className="sf-row">
                          <button type="button" className="sf-name" title="Apply this filter" onClick={() => applySavedCaseFilter(f.id)}>
                            <i className="ti ti-filter" style={{ fontSize: 10 }} /> {f.name}
                          </button>
                          {/* BUG-316: Rename and Delete follow the saved-filter keys; applying stays for everyone. */}
                          {canEditSavedFilters ? (
                            <button
                              type="button"
                              className="sf-ic"
                              title="Rename"
                              onClick={() => setRenameFilter({ id: f.id, name: f.name })}
                            >
                              <i className="ti ti-pencil" style={{ fontSize: 10 }} />
                            </button>
                          ) : null}
                          {canDeleteSavedFilters ? (
                            <button type="button" className="sf-ic" title="Delete" onClick={() => setDeleteFilterConfirmId(f.id)}>
                              <i className="ti ti-trash" style={{ fontSize: 10 }} />
                            </button>
                          ) : null}
                        </div>
                      ))
                    )}
                    {canCreateSavedFilters ? (
                      <div className="sf-save-row">
                        <input
                          type="text"
                          placeholder={filterIsActive ? 'Name this filter…' : 'Set a filter first…'}
                          disabled={!filterIsActive}
                          value={saveFilterName}
                          onChange={(e) => setSaveFilterName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleSaveCurrentFilter()
                          }}
                          style={{ fontSize: 11.5, flex: 1 }}
                        />
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: 11, padding: '2px 8px' }}
                          disabled={!filterIsActive || !saveFilterName.trim()}
                          onClick={handleSaveCurrentFilter}
                        >
                          <i className="ti ti-device-floppy" style={{ fontSize: 11 }} /> Save current filter
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="tc-search-wrap">
              <i className="ti ti-search tc-search-icon" />
              <input
                type="text"
                className="tc-search-input"
                placeholder="Search cases…"
                value={keywordSearch}
                onChange={(e) => setKeywordSearch(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }} title="Manual order persists per project; column sort is a temporary view">
              <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>Order:</span>
              <button type="button" className={`chip${orderMode === 'manual' ? ' on' : ''}`} aria-pressed={orderMode === 'manual'} onClick={() => setOrderMode('manual')}>Manual ⇅</button>
              <button type="button" className={`chip${orderMode === 'sorted' ? ' on' : ''}`} aria-pressed={orderMode === 'sorted'} onClick={() => setOrderMode('sorted')}>By column sort</button>
            </div>
            <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text3)', fontFamily: 'var(--mono)', flexShrink: 0 }}>
              {recycleBinView
                ? `${caseBinTotal} recycled`
                : folderRecycleBinView
                  ? `${folderRecycleBinRows.length} recycled`
                  : `${displayedCases.length} cases`}
            </span>
          </div>

          <div className={`bulk${(selectedIds.size > 0 || scopedSelection) && !anyRecycleBinView ? ' on' : ''}`}>
            <span className="bulk-n">{scopedCount} selected</span>
            {archivedView ? (
              canEditCases ? (
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  onClick={bulkUnarchive}
                >
                  <i className="ti ti-archive-off" style={{ fontSize: 12 }} /> Unarchive
                </button>
              ) : null
            ) : (
              <>
                {canCreateRuns ? (
                <div style={{ position: 'relative' }} ref={addToRunMenuRef}>
                  <button
                    type="button"
                    className="btn btn-neutral btn-sm"
                    disabled={openUnsealedRuns.length === 0}
                    title={
                      openUnsealedRuns.length === 0
                        ? 'No active runs in this project'
                        : undefined
                    }
                    onClick={() => setAddToRunMenuOpen((v) => !v)}
                  >
                    <i className="ti ti-player-play" style={{ fontSize: 12 }} /> Add to run
                  </button>
                  {addToRunMenuOpen ? (
                    <div className="ctx-menu" style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, zIndex: 300, width: 240 }}>
                      {openUnsealedRuns.map((r) => (
                        <button key={r.id} type="button" className="ctx-item" onClick={() => bulkAddToRun(r.id, `${r.runKey} — ${r.name}`)}>
                          <i className="ti ti-player-play" /> {r.runKey} — {r.name}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                ) : null}
                {canCreateCases ? (
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  onClick={bulkClone}
                >
                  <i className="ti ti-copy" style={{ fontSize: 12 }} /> Clone
                </button>
                ) : null}
                {canEditCases ? (
                <>
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  onClick={() =>
                    setMoveCopy({
                      subject: {
                        kind: 'cases',
                        caseIds: [...selectedIds],
                        ...(libraryScope
                          ? { scope: libraryScope, count: scopedCount }
                          : {}),
                      },
                      mode: 'move',
                    })
                  }
                >
                  <i className="ti ti-folder-symlink" style={{ fontSize: 12 }} /> Move
                </button>
                <div style={{ position: 'relative' }} ref={assignMenuRef}>
                  <button type="button" className="btn btn-neutral btn-sm" onClick={() => setAssignMenuOpen((v) => !v)}>
                    <i className="ti ti-user" style={{ fontSize: 12 }} /> Assign
                  </button>
                  {assignMenuOpen ? (
                    <div className="ctx-menu" style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, zIndex: 300, width: 180 }}>
                      {projectMembers.map((member) => (
                        <button key={member.userId} type="button" className="ctx-item" onClick={() => bulkAssign({ userId: member.userId, displayName: member.displayName })}>
                          <i className="ti ti-user" /> {member.displayName}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  onClick={() =>
                    setBulkEdit({
                      caseIds: [...selectedIds],
                      ...(libraryScope ? { scope: libraryScope } : {}),
                      count: libraryScope ? scopedCount : [...selectedIds].filter(isRealId).length,
                    })
                  }
                >
                  <i className="ti ti-pencil" style={{ fontSize: 12 }} /> Edit fields
                </button>
                <button
                  type="button"
                  className="btn btn-warn btn-sm"
                  onClick={bulkArchive}
                >
                  <i className="ti ti-archive" style={{ fontSize: 12 }} /> Archive
                </button>
                </>
                ) : null}
                {canDeleteCases ? (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={bulkDelete}
                >
                  <i className="ti ti-trash" style={{ fontSize: 12 }} /> Delete
                </button>
                ) : null}
              </>
            )}
            <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={clearSelection}>
              <i className="ti ti-x" style={{ fontSize: 12 }} /> Clear
            </button>
          </div>
          {showScopeBanner ? (
            <div className="bulk-scope-banner">
              {scopedSelection ? (
                <>
                  {isArchivedBulkScope(selectionScope)
                    ? `All ${scopedCount} archived cases selected`
                    : `All ${scopedCount} selected (non-archived)`}.{' '}
                  <button type="button" className="linkish" onClick={clearSelection}>
                    Clear selection
                  </button>
                </>
              ) : (
                <>
                  All {pageSelectCount} on this page are selected.
                  {canOfferArchivedScope ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="linkish"
                        onClick={() => setSelectionScope({ archived: true })}
                      >
                        Select all {archivedCount} archived cases
                      </button>
                      .
                    </>
                  ) : null}
                  {canOfferFolderScope && folderBulkScope ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="linkish"
                        onClick={() => setSelectionScope(folderBulkScope)}
                      >
                        Select all {folderScopeCount} in {selectedFolderTitle}
                      </button>
                      .
                    </>
                  ) : null}
                  {canOfferProjectScope ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="linkish"
                        onClick={() => setSelectionScope('project')}
                      >
                        Select all {projectTotalCount} in this project
                      </button>
                      .
                    </>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          <div className={`quick-box${quickOpen ? ' on' : ''}`}>
            <input
              ref={quickInputRef}
              className="quick-input"
              type="text"
              placeholder="Type a title and press Enter to add…"
              value={quickText}
              onChange={(e) => setQuickText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addQuickCase(quickText)
                }
                if (e.key === 'Escape') setQuickOpen(false)
              }}
            />
            {quickCreatePending > 0 ? (
              <span style={{ fontSize: 12, color: 'var(--text2)', whiteSpace: 'nowrap' }}>
                Creating {quickCreatePending}…
              </span>
            ) : null}
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text2)', whiteSpace: 'nowrap' }}>
              <input
                type="checkbox"
                checked={prefs.openPanelAfterQuickCreate}
                onChange={(e) => updateUiPrefs({ openPanelAfterQuickCreate: e.target.checked })}
              />
              Open panel after quick create
            </label>
            <button type="button" className="btn" onClick={() => setQuickOpen(false)}>Close</button>
          </div>
          {quickCreateQueueFull ? (
            <div style={{ fontSize: 12, color: 'var(--fail)', padding: '4px 8px' }}>
              Quick-create queue is full ({QUICK_CREATE_QUEUE_CAP}). Wait for creates to finish before adding more.
            </div>
          ) : null}
          {quickCreateFailedTitles.length > 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text2)', padding: '6px 8px', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <div style={{ flex: 1 }}>
                {quickCreateFailedTitles.length} title{quickCreateFailedTitles.length === 1 ? '' : 's'} not created:{' '}
                {quickCreateFailedTitles.join(' · ')}
              </div>
              <button type="button" className="btn" onClick={requeueFailedQuickCreates}>
                Re-queue remaining
              </button>
            </div>
          ) : null}

          <div className="tc-wrap">
            {recycleBinView ? (
              <RecycleBinView
                rows={caseBinRows}
                kind="case"
                canPurge={canPurgeCases}
                canRestore={canEditCases}
                resetKey={`${selectedFolderId}:${statusFilter}:${keywordSearch}:${missingRequiredFilter}:${JSON.stringify(filterGroupSet)}:${caseBinPage}:${caseBinPageSize}:${caseBinResetNonce}`}
                nameColumn="Case"
                emptyCopy={caseBinQuery ? 'No recycled case matches this search.' : 'Deleted cases appear here and can be restored.'}
                restoreEnabledTitle="Restore this case to its original folder. An archived case returns to Archived."
                // Select all covers the whole bin, so it isn't offered while a search narrows the list.
                totalCount={caseBinQuery ? undefined : caseBinFilteredTotal}
                scopeLabel="in the case recycle bin"
                onBulkRestore={requestBinRestore}
                // A purge reloads the bin's page and count, as restore does.
                onAfterChange={() => setCaseBinResetNonce((n) => n + 1)}
              />
            ) : null}
            {recycleBinView && caseBinFilteredTotal > 0 ? (
              <ListPager
                page={caseBinPage}
                pageSize={caseBinPageSize}
                rowCount={Math.max(0, Math.min(caseBinPageSize, caseBinFilteredTotal - (caseBinPage - 1) * caseBinPageSize))}
                total={caseBinFilteredTotal}
                hasNext={caseBinPage * caseBinPageSize < caseBinFilteredTotal}
                onPage={setCaseBinPage}
                onPageSize={setCaseBinPageSize}
              />
            ) : null}
            {recycleBinView ? null : folderRecycleBinView ? (
              <RecycleBinView
                rows={folderRecycleBinRows}
                kind="folder"
                canPurge={canPurgeCases}
                canRestore={canEditCases}
                resetKey={`${selectedFolderId}:${statusFilter}:${keywordSearch}:${missingRequiredFilter}:${JSON.stringify(filterGroupSet)}`}
                nameColumn="Folder"
                emptyIcon="ti-folder-off"
                emptyTitle="Folder Recycle Bin is empty"
                emptyCopy="Deleted folders appear here and can be restored."
                restoreEnabledTitle="Restore this folder and its subfolders."
                restoreTitleFor={(row) => {
                  // WI-163: restoring a folder brings back the cases deleted with it.
                  const n = row.recycledCaseCount ?? 0
                  return n > 0
                    ? `Restore this folder, its subfolders and the ${formatCount(n)} test case${n === 1 ? '' : 's'} deleted with it.`
                    : 'Restore this folder and its subfolders.'
                }}
                renderDetail={(row) => {
                  const detail = folderRecycleDetail(row)
                  return detail ? (
                    <div style={{ fontSize: 11, color: 'var(--text2)', marginTop: 2 }}>{detail}</div>
                  ) : null
                }}
              />
            ) : displayedCases.length > 0 ? (
              <table className="tbl">
                <thead>
                  <tr>
                    {orderMode === 'manual' && !archivedView ? <th style={{ width: 20 }} /> : null}
                    <th style={{ width: 28 }}><input type="checkbox" aria-label="Select all cases on this page" checked={allCasesSelected} onChange={(e) => {
                      if (e.target.checked) {
                        setSelectionScope(null)
                        setSelectedIds(new Set(displayedCases.map((c) => c.id)))
                      } else {
                        clearSelection()
                      }
                    }} /></th>
                    <th style={{ width: 68 }}>ID</th>
                    <th
                      className={orderMode === 'sorted' ? 'th-sortable' : undefined}
                      onClick={orderMode === 'sorted' ? () => { setSortBy('title'); setSortDir((d) => (sortBy === 'title' ? (d === 1 ? -1 : 1) : 1)) } : undefined}
                    >
                      Title{orderMode === 'sorted' && sortBy === 'title' ? (sortDir === 1 ? ' ▲' : ' ▼') : ''}
                    </th>
                    <th
                      style={{ width: 72 }}
                      className={orderMode === 'sorted' ? 'th-sortable' : undefined}
                      onClick={orderMode === 'sorted' ? () => { setSortBy('priority'); setSortDir((d) => (sortBy === 'priority' ? (d === 1 ? -1 : 1) : 1)) } : undefined}
                    >
                      Priority{orderMode === 'sorted' && sortBy === 'priority' ? (sortDir === 1 ? ' ▲' : ' ▼') : ''}
                    </th>
                    <th style={{ width: 100 }}>Folder</th>
                    <th style={{ width: 88 }}>Type</th>
                    <th style={{ width: 120 }}>Last results</th>
                    <th style={{ width: 100 }}>Assigned</th>
                    <th style={{ width: 50, textAlign: 'center' }}>Steps</th>
                    <th
                      style={{ width: 70 }}
                      className={orderMode === 'sorted' ? 'th-sortable' : undefined}
                      onClick={orderMode === 'sorted' ? () => { setSortBy('updated'); setSortDir((d) => (sortBy === 'updated' ? (d === 1 ? -1 : 1) : -1)) } : undefined}
                    >
                      Updated{orderMode === 'sorted' && sortBy === 'updated' ? (sortDir === 1 ? ' ▲' : ' ▼') : ''}
                    </th>
                    <th style={{ width: 28 }} />
                  </tr>
                </thead>
                <tbody>
                  {pagedCases.map((c) => {
                    return (
                      <tr
                        key={c.id}
                        tabIndex={0}
                        className={`${detailCaseId === c.id ? 'sel' : ''}${dragOverCaseId === c.id ? ' drag-insert' : ''}`}
                        onClick={() => setDetailCaseId(c.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setDetailCaseId(c.id)
                          }
                        }}
                        onDragOver={
                          orderMode === 'manual' && !archivedView
                            ? (e) => {
                                if (e.dataTransfer.types.includes('application/x-testlane-cases')) {
                                  e.preventDefault()
                                  setDragOverCaseId(c.id)
                                }
                              }
                            : undefined
                        }
                        onDragLeave={orderMode === 'manual' ? () => setDragOverCaseId((prev) => (prev === c.id ? null : prev)) : undefined}
                        onDrop={orderMode === 'manual' && !archivedView ? (e) => handleDropOnRow(e, c) : undefined}
                      >
                        {orderMode === 'manual' && !archivedView ? (
                          <td onClick={(e) => e.stopPropagation()} style={{ width: 20, cursor: canEditCases ? 'grab' : undefined }}>
                            {canEditCases ? (
                              <span
                                className="drag-handle"
                                title="Drag to reorder or move to a folder"
                                draggable
                                onDragStart={(e) => startCaseDrag(e, c.id)}
                                onDragEnd={endCaseDrag}
                              >
                                ⋮⋮
                              </span>
                            ) : null}
                          </td>
                        ) : null}
                        <td onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${c.caseKey ?? c.id}: ${c.title}`}
                            checked={scopedSelection || selectedIds.has(c.id)}
                            onChange={() => {
                              if (scopedSelection) {
                                setSelectionScope(null)
                                setSelectedIds(new Set(displayedCases.map((row) => row.id).filter((id) => id !== c.id)))
                                return
                              }
                              setSelectedIds((prev) => {
                                const next = new Set(prev)
                                if (next.has(c.id)) next.delete(c.id)
                                else next.add(c.id)
                                return next
                              })
                            }}
                          />
                        </td>
                        <td className="tmono" style={{ color: 'var(--accent)', fontWeight: 500 }}>{c.caseKey ?? c.id}</td>
                        <td className="title-cell" style={{ maxWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</td>
                        <td><span className={`pri ${PRI_MAP[PRIORITY_TO_LEGACY[c.priority]]}`}>{c.priority}</span></td>
                        <td style={{ color: 'var(--accent)', fontSize: 11.5, fontWeight: 500 }}>{folderLabel(activeFolders, c.folderId)}</td>
                        <td style={{ color: 'var(--text2)' }}>{c.type}</td>
                        <td>
                          {(() => {
                            const last = c.lastResult
                              ? LEGACY_TO_EXEC[c.lastResult]
                              : caseLastStatus(activeRuns, c.id)
                            const recent = caseRecentStatuses(activeRuns, c.id, 5)
                            return (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                <span style={{
                                  display: 'inline-block',
                                  width: 8,
                                  height: 8,
                                  borderRadius: '50%',
                                  background: EXEC_COLOR[last],
                                  flexShrink: 0,
                                }} title={last} />
                                <div style={{ display: 'flex', gap: 2, alignItems: 'flex-end' }}>
                                  {Array.from({ length: 5 }).map((_, i) => {
                                    const s = recent[i]
                                    return (
                                      <div
                                        key={i}
                                        title={s ?? 'No data'}
                                        style={{
                                          width: 4,
                                          height: s ? 10 : 4,
                                          borderRadius: 1,
                                          background: s ? EXEC_COLOR[s] : 'var(--border)',
                                          opacity: s ? 1 : 0.4,
                                          outline: sparkTooltip?.caseId === c.id && sparkTooltip?.barIndex === i ? '1.5px solid var(--text1)' : 'none',
                                        }}
                                        onMouseEnter={s ? (e) => {
                                          if (sparkHideTimer.current) clearTimeout(sparkHideTimer.current)
                                          const rect = e.currentTarget.getBoundingClientRect()
                                          setSparkTooltip({ caseId: c.id, barIndex: i, x: rect.left, y: rect.bottom + 6 })
                                        } : undefined}
                                        onMouseLeave={s ? () => {
                                          sparkHideTimer.current = setTimeout(() => setSparkTooltip(null), 400)
                                        } : undefined}
                                      />
                                    )
                                  })}
                                </div>
                              </div>
                            )
                          })()}
                        </td>
                        <td style={{ color: 'var(--text2)' }}>
                          <UserNameDisplay
                            name={displayAssigneeName(c.assignee)}
                            inactive={!!c.assignee && inactiveByName.has(c.assignee)}
                          />
                        </td>
                        <td style={{ textAlign: 'center', fontFamily: 'var(--mono)', color: 'var(--text3)' }}>{c.steps.length}</td>
                        <td style={{ color: 'var(--text3)' }}>{formatRelativeTime(c.updatedAt)}</td>
                        <td
                          style={{ width: 28, textAlign: 'center' }}
                          className="row-actions-cell"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="row-ctx-btn"
                            title="More options"
                            onClick={(e) => {
                              e.stopPropagation()
                              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                              setContextMenu(contextMenu?.caseId === c.id ? null : { caseId: c.id, x: rect.right, y: rect.bottom + 4 })
                            }}
                          >
                            <i className="ti ti-dots" style={{ fontSize: 13 }} />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            ) : activeProjectDataLoading || casesPageLoading ? (
              <ScreenLoading label="Loading test cases…" />
            ) : (
              <div className="empty-state on">
                <div className="empty-card">
                  <i className="ti ti-folder-open" />
                  <div className="empty-title">{archivedView ? 'No archived test cases' : 'No test cases in this folder'}</div>
                  <div className="empty-copy">
                    {archivedView
                      ? 'Archived cases appear here until you unarchive them.'
                      : 'Create a new case or quick add several titles to the selected folder.'}
                  </div>
                  {!archivedView ? (
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'center', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-p"
                      aria-disabled={!canCreateCases}
                      title={createCasesBlocked}
                      style={!canCreateCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                      onClick={() => {
                        if (canCreateCases) openCreateCase(targetFolderId)
                      }}
                    >
                      <i className="ti ti-plus" style={{ fontSize: 12 }} /> Create test case
                    </button>
                    <button
                      type="button"
                      className="btn"
                      aria-disabled={!canCreateCases}
                      title={createCasesBlocked}
                      style={!canCreateCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                      onClick={() => {
                        if (canCreateCases) setQuickOpen(true)
                      }}
                    >
                      <i className="ti ti-bolt" style={{ fontSize: 12 }} /> Quick create
                    </button>
                  </div>
                  ) : null}
                </div>
              </div>
            )}
          </div>
          {!anyRecycleBinView && (totalCases > 0 || serverHasMore) ? (
            <ListPager
              page={safePage}
              pageSize={pageSizeNum}
              rowCount={displayedCases.length}
              total={serverKnownTotal}
              hasNext={serverHasMore}
              onPage={setCurrentPage}
              onPageSize={(size) => {
                setPageSize(size)
                setCurrentPage(1)
              }}
            />
          ) : null}
        </div>

        <div className="resizer-v detail-resizer" data-resize="case-detail" data-min="540" data-max="720" />
        <div className={`dp${detail ? ' open' : ''}${detailMaximized ? ' maximized' : ''}`}>
          {detail ? (
            <CaseDetail
              caseData={detail}
              projectId={activeProject.id}
              projectKey={activeProject.key}
              folders={activeFolders}
              activeRuns={activeRuns}
              addableRuns={openUnsealedRuns}
              tab={detailTab}
              onTab={(tab) => {
                setDetailTab(tab)
                rememberCaseTab(detail.id, tab)
              }}
              onClose={() => setDetailCaseId(null)}
              onSave={replaceCase}
              onJiraRequirementLinked={(caseId, requirementId, requirement) => {
                if (requirement) ingestRequirement(requirement)
                linkRequirementToCase(caseId, requirementId)
              }}
              onUnlinkRequirement={(requirementId) => unlinkRequirementFromCase(detail.id, requirementId)}
              onLinkDefect={(defectId) => linkDefectToCase(detail.id, defectId)}
              onUnlinkDefect={(defectId) => unlinkDefectFromCase(detail.id, defectId)}
              onRefreshRequirements={() => {
                void loadRequirementsPage({ limit: 200, offset: 0 })
              }}
              searchDefects={async (query) => {
                if (activeProject.source !== 'real') {
                  const q = query.trim().toLowerCase()
                  const linked = new Set(detail.defectIds ?? [])
                  const defects = Object.values(state.defectsById ?? {}).filter(
                    (d) =>
                      d.projectId === activeProject.id &&
                      !linked.has(d.id) &&
                      (!q ||
                        d.defectKey.toLowerCase().includes(q) ||
                        d.title.toLowerCase().includes(q)),
                  )
                  return { defects, hasMore: false }
                }
                // BUG-370: the server searches every defect in the project (first 50), not a loaded page.
                const q = query.trim()
                const page = await fetchRealDefectsPage(activeProject.id, {
                  limit: DEFECT_PICKER_PAGE_SIZE,
                  offset: 0,
                  ...(q ? { q } : {}),
                })
                const linked = new Set(detail.defectIds ?? [])
                const defects = page.defects.map(realDefectToLocal).filter((d) => !linked.has(d.id))
                for (const d of defects) ingestDefect(d)
                return { defects, hasMore: page.hasMore }
              }}
              requirementCoverageById={requirementCoverageById}
              versions={getCaseVersions(detail.id)}
              versionsLoading={versionsLoading}
              onRestoreVersion={(versionId) => restoreCaseVersion(detail.id, versionId)}
              getDefect={getDefect}
              getRequirement={getRequirement}
              maximized={detailMaximized}
              onToggleMaximize={toggleMaximize}
              activeCustomFieldIds={activeProject.activeCustomFieldIds}
              allCustomFields={adminSettings.customFields}
              startEditOnMount={pendingEditRef.current === detailCaseId}
              canEdit={canEditCases}
              editBlockedTitle={canEditCases ? undefined : roleBlockedTitle(roleRead, "Your role can't edit test cases.")}
              canEditDefectLinks={canEditDefects}
              canEditRequirementLinks={canEditRequirements}
              canAddAttachments={canAddAttachments}
              caseIndex={detailIdx}
              totalCases={displayedCases.length}
              onPrevCase={() => {
                if (detailIdx > 0) setDetailCaseId(displayedCases[detailIdx - 1].id)
              }}
              onNextCase={() => {
                if (detailIdx < displayedCases.length - 1)
                  setDetailCaseId(displayedCases[detailIdx + 1].id)
              }}
              onAddToRun={(runId) => addCasesToRun(runId, [detail.id])}
              canAddToRun={canCreateRuns}
            />
          ) : null}
        </div>
      </div>
      {contextMenu ? (() => {
        const menuCase = activeCases.find((c) => c.id === contextMenu.caseId)
        if (!menuCase) return null
        const protectingRuns = runsWithResultsFor(menuCase.id)
        return (
          <div
            ref={contextMenuRef}
            className="ctx-menu"
            style={{ position: 'fixed', top: contextMenu.y, left: contextMenu.x - 160, zIndex: 1000, width: 160 }}
          >
            {/* BUG-268: each item needs the key its server route checks; Open folder only navigates. */}
            {canCreateCases ? (
            <button type="button" className="ctx-item" onClick={() => {
              const {
                id: _id,
                updatedAt: _updatedAt,
                createdAt: _createdAt,
                projectId: _projectId,
                caseKey: _caseKey,
                position: _position,
                requirementIds: _requirementIds,
                ...copyData
              } = menuCase
              // Duplicate inherits the source case's custom field values as-is
              // (including any that are missing for a required field): the
              // source case was itself allowed to sit in the project in that
              // state, so its copy must not be rejected by the required-field
              // check with no field editor open to fix it (BUG-52 / Quick
              // Create spec, Riley 2026-09-17 -- same bypass, same reasoning).
              void addCase(copyData, { creationSource: 'duplicate' }).then((copyId) => {
                if (copyId) setDetailCaseId(copyId)
              })
              setContextMenu(null)
            }}>
              <i className="ti ti-copy" /> Duplicate
            </button>
            ) : null}
            {canEditCases ? (
            <button type="button" className="ctx-item" onClick={() => {
              setDetailCaseId(menuCase.id)
              setDetailTab('details')
              pendingEditRef.current = menuCase.id
              setContextMenu(null)
            }}>
              <i className="ti ti-edit" /> Edit
            </button>
            ) : null}
            {canCreateCases || canEditCases ? <div className="ctx-sep" /> : null}
            {canCreateCases ? (
            <button type="button" className="ctx-item" onClick={() => {
              setMoveCopy({ subject: { kind: 'cases', caseIds: [menuCase.id] }, mode: 'copy' })
              setContextMenu(null)
            }}>
              <i className="ti ti-copy-plus" /> Copy to…
            </button>
            ) : null}
            {canEditCases ? (
            <button type="button" className="ctx-item" onClick={() => {
              setMoveCopy({ subject: { kind: 'cases', caseIds: [menuCase.id] }, mode: 'move' })
              setContextMenu(null)
            }}>
              <i className="ti ti-arrows-move" /> Move to…
            </button>
            ) : null}
            {!canEditCases ? null : menuCase.archivedAt ? (
              <button type="button" className="ctx-item" onClick={() => {
                unarchiveCases([menuCase.id])
                setContextMenu(null)
              }}>
                <i className="ti ti-archive-off" /> Unarchive
              </button>
            ) : (
              <button type="button" className="ctx-item" onClick={() => {
                archiveCases([menuCase.id])
                setContextMenu(null)
              }}>
                <i className="ti ti-archive" /> Archive
              </button>
            )}
            <button type="button" className="ctx-item" onClick={() => {
              if (menuCase.folderId) selectFolder(menuCase.folderId)
              setContextMenu(null)
            }}>
              <i className="ti ti-folder" /> Open folder
            </button>
            {canDeleteCases ? (
            <>
            <div className="ctx-sep" />
            <button
              type="button"
              className="ctx-item ctx-item-danger"
              disabled={protectingRuns.length > 0}
              title={
                protectingRuns.length > 0
                  ? `Cannot delete — ${protectingRuns.map((r) => r.runKey).join(', ')} has recorded results. Use Move to… instead.`
                  : undefined
              }
              onClick={() => {
                if (protectingRuns.length > 0) return
                const affectedRuns = activeRuns
                  .filter((r) => !r.sealed && r.caseOrder.includes(menuCase.id))
                  .map((r) => ({ id: r.id, runKey: r.runKey, name: r.name }))
                setDeleteCaseConfirm({ caseId: menuCase.id, affectedRuns })
                setContextMenu(null)
              }}
            >
              <i className="ti ti-trash" /> Delete
            </button>
            </>
            ) : null}
          </div>
        )
      })() : null}
      <MoveCopyDialog
        open={!!moveCopy}
        subject={moveCopy?.subject ?? null}
        initialMode={moveCopy?.mode}
        onClose={() => setMoveCopy(null)}
        onDone={clearSelection}
      />
      <BulkEditFieldsDialog
        open={!!bulkEdit}
        subject={bulkEdit}
        fields={activeCustomFieldsForFilter}
        onClose={() => setBulkEdit(null)}
        onDone={clearSelection}
      />
      <ImportCasesModal
        open={importOpen}
        onClose={closeImportModal}
        canImport={canImportCases}
        resumeJobId={importResume?.jobId ?? null}
        resumeNonce={importResume?.nonce ?? 0}
      />
      {sparkTooltip ? (() => {
        const lr = caseBarRun(activeRuns, sparkTooltip.caseId, sparkTooltip.barIndex)
        if (!lr) return null
        const tooltipCase = activeCases.find((caseItem) => caseItem.id === sparkTooltip.caseId)
        const target = tooltipCase?.caseKey
          ? testRunCasePath(activeProject.key, lr.run.runKey, tooltipCase.caseKey)
          : testRunPath(activeProject.key, lr.run.runKey)
        return (
          <div
            style={{
              position: 'fixed',
              top: sparkTooltip.y,
              left: sparkTooltip.x,
              zIndex: 300,
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              boxShadow: '0 4px 16px rgba(0,0,0,.18)',
              padding: '8px 10px',
              fontSize: 11.5,
              minWidth: 190,
              pointerEvents: 'auto',
            }}
            onMouseEnter={() => {
              if (sparkHideTimer.current) clearTimeout(sparkHideTimer.current)
            }}
            onMouseLeave={() => {
              sparkHideTimer.current = setTimeout(() => setSparkTooltip(null), 400)
            }}
          >
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: 'var(--text3)', fontSize: 11 }}>Go to execution: </span>
              <a
                href={target}
                onClick={(e) => { e.preventDefault(); router.push(target) }}
                style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 11, textDecoration: 'none' }}
              >
                {lr.run.runKey}
              </a>
            </div>
            <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 3 }}>
              <span style={{ color: 'var(--text3)', minWidth: 84 }}>Test run:</span>
              <span style={{ color: 'var(--text)', fontWeight: 500 }}>{lr.run.name}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 3 }}>
              <span style={{ color: 'var(--text3)', minWidth: 84 }}>Overall result:</span>
              <span style={{ color: EXEC_COLOR[lr.execution.status], fontWeight: 600 }}>{lr.execution.status}</span>
            </div>
            {lr.execution.testedAt ? (
              <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 3 }}>
                <span style={{ color: 'var(--text3)', minWidth: 84 }}>Tested at:</span>
                <span style={{ color: 'var(--text2)' }}>{formatRelativeTime(lr.execution.testedAt)}</span>
              </div>
            ) : null}
            {lr.execution.testedBy ? (
              <div style={{ display: 'flex', gap: 6, fontSize: 11 }}>
                <span style={{ color: 'var(--text3)', minWidth: 84 }}>Tested by:</span>
                <span style={{ color: 'var(--text2)' }}>{displayAssigneeName(lr.execution.testedBy)}</span>
              </div>
            ) : null}
          </div>
        )
      })() : null}
      <CreateRunModal
        open={!!createRunModal}
        onClose={() => setCreateRunModal(null)}
        caseSource={createRunCaseSource}
        guardId="create-run-modal-cases"
      />
      {deleteFolderConfirmId ? (() => {
        const folder = activeFolders.find((item) => item.id === deleteFolderConfirmId)
        if (!folder) return null
        // Names from the tree; every count from the server (WI-163, BUG-484): the browser holds only the pages it loaded.
        const descendantFolderIds = folderDescendantIds(activeFolders, folder.id)
        const subfolderNames = descendantFolderIds
          .map((id) => activeFolders.find((item) => item.id === id)?.name)
          .filter((name): name is string => Boolean(name))
          .sort((a, b) => a.localeCompare(b))
        const preview = folderRecyclePreview && folderRecyclePreview.folderId === folder.id ? folderRecyclePreview : null
        const counts = preview?.status === 'ready' ? preview.data : null
        const subfolderCount = counts ? counts.subfolderCount : descendantFolderIds.length
        const caseCount = counts?.caseCount ?? 0
        const deletableCount = counts ? counts.caseCount - counts.withResultsCount : 0
        const deleteCases = folderDeleteCases === 'delete' && caseCount > 0
        const noun = (n: number) => `${formatCount(n)} test case${n === 1 ? '' : 's'}`
        const confirmLabel = deleteCases && deletableCount > 0 ? `Delete folder and ${noun(deletableCount)}` : 'Delete folder'
        return (
          <div className="modal-backdrop" {...deleteFolderDialog.getBackdropProps()}>
            <div className="create-dialog" style={deleteFolderDialog.dialogStyle} {...deleteFolderDialog.getDialogProps()}>
              <div className="shortcuts-hd" {...deleteFolderDialog.getHeaderDragProps()}>
                <div id={deleteFolderDialog.titleId} className="shortcuts-title">Delete “{folder.name}”?</div>
                <div className="dialog-window-actions">
                  <button type="button" className="btn" onClick={deleteFolderDialog.toggleMaximize} disabled={deletingFolder} aria-label={deleteFolderDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
                    <i className={`ti ${deleteFolderDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
                  </button>
                  <button type="button" className="btn" onClick={closeDeleteFolderDialog} disabled={deletingFolder} aria-label="Close">
                    <i className="ti ti-x" aria-hidden />
                  </button>
                </div>
              </div>
              <div className="create-body" data-testid="folder-delete-body">
                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text2)' }}>
                  {subfolderCount > 0 ? (
                    <>
                      “{folder.name}” contains {subfolderCount} subfolder{subfolderCount === 1 ? '' : 's'}
                      {subfolderCount <= 5 && subfolderNames.length > 0 ? ` (${subfolderNames.join(', ')})` : ''}. The folder and
                      its subfolders will move to the Recycle Bin, where they can be restored.
                    </>
                  ) : (
                    <>This folder will move to the Recycle Bin, where it can be restored.</>
                  )}
                </p>
                {!preview || preview.status === 'loading' ? (
                  <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text3)' }} role="status">Counting…</p>
                ) : preview.status === 'error' ? (
                  <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--fail)' }} role="alert">
                    Couldn&apos;t count this folder&apos;s test cases: {preview.message}
                  </p>
                ) : caseCount === 0 ? (
                  <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text2)' }}>
                    {subfolderCount > 0 ? 'They hold no test cases.' : 'It holds no test cases.'}
                  </p>
                ) : (
                  <>
                    <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text2)' }}>
                      This folder holds {noun(caseCount)}
                      {counts && counts.archivedCount > 0 ? ` (${formatCount(counts.archivedCount)} archived)` : ''}.
                    </p>
                    <div role="radiogroup" aria-label="What happens to the test cases" style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                      <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12.5, cursor: 'pointer' }}>
                        <input
                          type="radio"
                          name="folder-delete-cases"
                          value="keep"
                          checked={folderDeleteCases === 'keep'}
                          disabled={deletingFolder}
                          onChange={() => setFolderDeleteCases('keep')}
                        />
                        <span>
                          <strong>Keep the test cases</strong>
                          <span style={{ display: 'block', color: 'var(--text2)' }}>They move to No folder.</span>
                        </span>
                      </label>
                      <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12.5, cursor: 'pointer' }}>
                        <input
                          type="radio"
                          name="folder-delete-cases"
                          value="delete"
                          checked={folderDeleteCases === 'delete'}
                          disabled={deletingFolder}
                          onChange={() => setFolderDeleteCases('delete')}
                        />
                        <span>
                          <strong>Delete the test cases too</strong>
                          <span style={{ display: 'block', color: 'var(--text2)' }}>
                            They go to the Recycle Bin with the folder and come back if you restore it.
                          </span>
                          {counts && counts.withResultsCount > 0 ? (
                            <span style={{ display: 'block', color: 'var(--fail)', marginTop: 2 }}>
                              {formatCount(counts.withResultsCount)} {counts.withResultsCount === 1 ? 'has' : 'have'} run results and can&apos;t be deleted: {counts.withResultsCount === 1 ? 'it moves' : 'they move'} to No folder.
                            </span>
                          ) : null}
                        </span>
                      </label>
                    </div>
                  </>
                )}
              </div>
              <div className="create-foot">
                <button type="button" className="btn" onClick={closeDeleteFolderDialog} disabled={deletingFolder}>Cancel</button>
                {preview?.status === 'error' ? null : (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={deletingFolder || preview?.status !== 'ready'}
                    onClick={() => {
                      if (deletingFolderRef.current) return
                      deletingFolderRef.current = true
                      setDeletingFolder(true)
                      const releaseDialog = () => {
                        deletingFolderRef.current = false
                        setDeletingFolder(false)
                        setDeleteFolderConfirmId(null)
                      }
                      const track = trackBulkJob('Deleting the folder and its test cases')
                      void deleteFolder(folder.id, {
                        cases: deleteCases ? 'delete' : 'keep',
                        // A large delete runs as a job: the dialog closes once it is queued, as Bulk Delete's does.
                        onJobProgress: (job) => {
                          track(job)
                          releaseDialog()
                        },
                      })
                        .then((deleted) => {
                          if (
                            deleted &&
                            (selectedFolderId === folder.id || descendantFolderIds.includes(selectedFolderId))
                          ) {
                            // WI-173: No folder may be empty and hidden (WI-164), so land on All test cases.
                            selectFolder(ALL_CASES_VIEW)
                          }
                        })
                        .finally(releaseDialog)
                    }}
                  >
                    {deletingFolder ? 'Deleting…' : confirmLabel}
                  </button>
                )}
              </div>
              <DialogResizeHandles dialog={deleteFolderDialog} />
            </div>
          </div>
        )
      })() : null}
      <ConfirmDialog
        open={bulkArchiveConfirmOpen}
        title="Archive test cases?"
        message={
          <>
            Archive {bulkPreviewCountLabel}? Archived cases are
            hidden from the library but remain in historical runs. You can restore them from the
            Archived view.
            {bulkPreviewNotice}
          </>
        }
        confirmLabel="Archive"
        severity="warning"
        icon="ti-archive"
        confirmDisabled={bulkPreviewBlocked}
        onConfirm={confirmBulkArchive}
        onCancel={() => setBulkArchiveConfirmOpen(false)}
      />
      <ConfirmDialog
        open={assignConfirm !== null}
        title="Assign test cases?"
        message={
          <>
            Assign {bulkPreviewCountLabel} to {assignConfirm?.displayName}?
            {bulkPreviewNotice}
          </>
        }
        confirmLabel="Assign"
        severity="neutral"
        icon="ti-user"
        confirmDisabled={bulkPreviewBlocked || bulkPreview.result?.count === 0}
        onConfirm={confirmBulkAssign}
        onCancel={() => setAssignConfirm(null)}
      />
      <ConfirmDialog
        open={addToRunConfirm !== null}
        title="Add test cases to the run?"
        message={
          <>
            Add {bulkPreviewCountLabel} to {addToRunConfirm?.label}?
            {(() => {
              const already = bulkPreview.result ? skippedCount(bulkPreview.result, 'already_in_run') : 0
              return already > 0 ? (
                <div style={{ marginTop: 8 }}>
                  {formatCount(already)} {already === 1 ? 'is' : 'are'} already in the run and will be skipped.
                </div>
              ) : null
            })()}
            {(() => {
              // large-project-pickers task-02: Add skips cases with unfilled required fields; name them.
              const missing = bulkPreview.result?.skipped.find((s) => s.reason === 'missing_required')
              return missing && missing.count > 0 ? (
                <div style={{ marginTop: 8 }}>
                  {formatCount(missing.count)} {missing.count === 1 ? 'has' : 'have'} unfilled required fields and will be skipped
                  {missing.sampleCaseRefs.length > 0 ? ` (${missing.sampleCaseRefs.join(', ')}${missing.count > missing.sampleCaseRefs.length ? ', …' : ''})` : ''}.
                </div>
              ) : null
            })()}
            {bulkPreview.error ? (
              <div style={{ marginTop: 8, color: 'var(--fail)' }}>
                Couldn&apos;t get the count from the server: {bulkPreview.error}
              </div>
            ) : null}
          </>
        }
        confirmLabel="Add to run"
        severity="neutral"
        icon="ti-player-play"
        confirmDisabled={bulkPreviewBlocked || bulkPreview.result?.count === 0}
        onConfirm={confirmBulkAddToRun}
        onCancel={() => setAddToRunConfirm(null)}
      />
      <ConfirmDialog
        open={binRestore !== null}
        title="Restore test cases?"
        message={
          <>
            Restore {bulkPreview.result ? casesNoun(bulkPreview.result.count) : `${casesNoun(binRestore?.all ? caseBinTotal : (binRestore?.ids.length ?? 0))}…`}? Each returns to its original folder; archived cases return to Archived.
            {bulkPreviewNotice}
          </>
        }
        confirmLabel="Restore"
        severity="neutral"
        icon="ti-restore"
        confirmDisabled={bulkPreviewBlocked || bulkPreview.result?.count === 0}
        onConfirm={confirmBinRestore}
        onCancel={() => setBinRestore(null)}
      />
      <ConfirmDialog
        open={bulkCloneConfirmOpen}
        title="Clone test cases?"
        message={
          <>
            Clone {bulkPreviewCountLabel}? Each copy goes in the same folder as its case, with
            “(copy)” added to the title. Tags are kept; requirement links, comments and run history
            aren&apos;t. To copy into another folder, use Move, then Copy.
            {bulkPreviewNotice}
          </>
        }
        confirmLabel="Clone"
        severity="neutral"
        icon="ti-copy"
        confirmDisabled={bulkPreviewBlocked || bulkPreview.result?.count === 0}
        onConfirm={confirmBulkClone}
        onCancel={() => setBulkCloneConfirmOpen(false)}
      />
      <ConfirmDialog
        open={bulkUnarchiveConfirmOpen}
        title="Unarchive test cases?"
        message={
          <>
            Unarchive {bulkPreviewCountLabel}? They return to the library.
            {isArchivedBulkScope(selectionScope) ? (
              <div style={{ marginTop: 8 }}>
                Cases purged from the Recycle Bin are also in Archive and will be unarchived too.
              </div>
            ) : null}
            {bulkPreviewNotice}
          </>
        }
        confirmLabel="Unarchive"
        severity="neutral"
        icon="ti-archive-off"
        confirmDisabled={bulkPreviewBlocked || bulkPreview.result?.count === 0}
        onConfirm={confirmBulkUnarchive}
        onCancel={() => setBulkUnarchiveConfirmOpen(false)}
      />
      <ConfirmDialog
        open={bulkDeleteConfirmOpen}
        title="Delete test cases?"
        message={bulkDeleteMessage}
        confirmLabel="Delete"
        severity="danger"
        confirmDisabled={bulkPreviewBlocked}
        hideConfirm={!!bulkPreview.result && bulkPreview.result.count === 0}
        onConfirm={confirmBulkDelete}
        onCancel={() => setBulkDeleteConfirmOpen(false)}
      />
      <ConfirmDialog
        open={deleteFilterConfirmId !== null}
        title="Delete saved filter?"
        message={
          <>
            Delete the saved filter{' '}
            <strong>
              {savedCaseFilters.find((f) => f.id === deleteFilterConfirmId)?.name ?? ''}
            </strong>
            ? This cannot be undone.
          </>
        }
        confirmLabel="Delete"
        severity="danger"
        onConfirm={() => {
          if (deleteFilterConfirmId) deleteSavedFilter(deleteFilterConfirmId)
          setDeleteFilterConfirmId(null)
        }}
        onCancel={() => setDeleteFilterConfirmId(null)}
      />
      <PromptDialog
        open={renameFilter != null}
        title="Rename saved filter"
        label="Filter name"
        initialValue={renameFilter?.name ?? ''}
        onConfirm={(name) => {
          if (renameFilter) renameSavedFilter(renameFilter.id, name)
          setRenameFilter(null)
        }}
        onCancel={() => setRenameFilter(null)}
      />
      {deleteCaseConfirm ? (
        <div style={{ position: 'fixed', inset: 0, zIndex: 400, background: 'rgba(0,0,0,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '20px 24px', minWidth: 360, maxWidth: 480, boxShadow: '0 8px 32px rgba(0,0,0,.24)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
              <i className="ti ti-trash" style={{ fontSize: 20, color: 'var(--fail)' }} />
              <div style={{ fontSize: 14, fontWeight: 600 }}>Confirm test case deletion</div>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text2)', marginBottom: 10 }}>
              Do you want to delete test case{' '}
              <strong style={{ fontFamily: 'var(--mono)' }}>
                {activeCases.find((c) => c.id === deleteCaseConfirm.caseId)?.caseKey ?? deleteCaseConfirm.caseId}
              </strong>
              ? It will move to the Recycle Bin, where it can be restored.
            </div>
            {deleteCaseConfirm.affectedRuns.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 5, padding: '8px 10px', marginBottom: 14 }}>
                The test case will also be removed from{' '}
                <strong>{deleteCaseConfirm.affectedRuns.length}</strong> active test run
                {deleteCaseConfirm.affectedRuns.length > 1 ? 's' : ''} (
                {deleteCaseConfirm.affectedRuns.map((r, i) => (
                  <span key={r.id}>
                    {i > 0 ? ', ' : ''}
                    <span style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>TR-{r.runKey}</span>
                  </span>
                ))}
                ).
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="btn" onClick={() => setDeleteCaseConfirm(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                style={{ background: 'var(--fail)', color: 'var(--on-accent)', border: 'none' }}
                onClick={() => {
                  const caseId = deleteCaseConfirm.caseId
                  if (detailCaseId === caseId) setDetailCaseId(null)
                  // Close immediately: a server 409 (stale client / results
                  // recorded since the tree loaded) surfaces via notifyError
                  // toast. Leaving the dialog open would strand the user on a
                  // confirm button that appears to do nothing.
                  setDeleteCaseConfirm(null)
                  deleteCase(caseId)
                }}
              >
                <i className="ti ti-trash" style={{ fontSize: 11 }} /> Delete
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function NewFolderInput({
  inputRef,
  onCommit,
  onCancel,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  onCommit: (name: string) => void
  onCancel: () => void
}) {
  return (
    <div className="st-new-folder" onClick={(e) => e.stopPropagation()}>
      <i className="ti ti-folder" style={{ fontSize: 12, color: 'var(--accent)', flexShrink: 0 }} />
      <FolderNameInput
        initialName="New folder"
        inputRef={inputRef}
        onCommit={onCommit}
        onCancel={onCancel}
      />
    </div>
  )
}

function FolderNameInput({
  initialName,
  inputRef,
  onCommit,
  onCancel,
}: {
  initialName: string
  inputRef?: React.RefObject<HTMLInputElement | null>
  onCommit: (name: string) => void
  onCancel: () => void
}) {
  const [name, setName] = useState(initialName)
  const ownRef = useRef<HTMLInputElement>(null)
  const resolvedRef = inputRef ?? ownRef

  useEffect(() => {
    requestAnimationFrame(() => {
      resolvedRef.current?.focus()
      resolvedRef.current?.select()
    })
  }, [resolvedRef])

  return (
    <span className="st-folder-edit" onClick={(event) => event.stopPropagation()}>
      <input
        ref={resolvedRef}
        className="st-new-folder-input"
        value={name}
        aria-label="Folder name"
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Enter') {
            event.preventDefault()
            onCommit(name)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          }
        }}
      />
      <button
        type="button"
        className="st-folder-edit-confirm"
        aria-label="Save folder name"
        disabled={!name.trim()}
        onClick={() => onCommit(name)}
      >
        <i className="ti ti-check" />
      </button>
      <button
        type="button"
        aria-label="Cancel folder edit"
        onClick={onCancel}
      >
        <i className="ti ti-x" />
      </button>
    </span>
  )
}

/** BUG-370: the case panel's lookup of its linked rows not yet loaded: whether it is running or failed, and a retry. */
type LinkedLookup = { state: 'idle' | 'loading' | 'failed'; retry: () => void }

function useLinkedLookup(
  caseId: string,
  ids: string[],
  ensure: (ids: string[], opts?: { retry?: boolean }) => Promise<{ failed: boolean }>,
): LinkedLookup {
  // BUG-376: start in loading when there are ids, so the first paint doesn't flash the empty message before the effect runs.
  const [state, setState] = useState<LinkedLookup['state']>(() => (ids.length > 0 ? 'loading' : 'idle'))
  const idsKey = ids.join(',')
  const runRef = useRef(0)
  const run = useCallback(
    (retry: boolean) => {
      const ticket = ++runRef.current
      const list = idsKey ? idsKey.split(',') : []
      if (list.length === 0) {
        setState('idle')
        return
      }
      setState('loading')
      void ensure(list, { retry }).then(
        ({ failed }) => {
          if (ticket === runRef.current) setState(failed ? 'failed' : 'idle')
        },
        () => {
          if (ticket === runRef.current) setState('failed')
        },
      )
    },
    [idsKey, ensure],
  )
  useEffect(() => {
    run(false)
  }, [caseId, run])
  return { state, retry: () => run(true) }
}

function LinkedLookupStatus({ noun, missing, lookup }: { noun: string; missing: number; lookup: LinkedLookup }) {
  if (missing === 0 || lookup.state === 'idle') return null
  return (
    <div data-linked-status={lookup.state} role="status" style={{ fontSize: 12, color: 'var(--text3)', padding: '6px 2px' }}>
      {lookup.state === 'loading' ? (
        `Loading ${missing} more linked ${noun}…`
      ) : (
        <>
          Couldn&apos;t load {missing} linked {noun}.{' '}
          <button
            type="button"
            onClick={lookup.retry}
            style={{ background: 'none', border: 0, padding: 0, font: 'inherit', color: 'var(--accent)', textDecoration: 'underline', cursor: 'pointer' }}
          >
            Retry
          </button>
        </>
      )}
    </div>
  )
}

function DefectLinkPicker({
  ariaLabel,
  onLinkOne,
  searchRemote,
}: {
  ariaLabel: string
  onLinkOne: (defectId: string) => Promise<boolean>
  searchRemote: (query: string) => Promise<{ defects: Defect[]; hasMore: boolean }>
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  /** A failed link ("Failed to link: …"). */
  const [error, setError] = useState<string | null>(null)
  /** BUG-377: a failed search, cleared by the next search that answers; a link failure stays in `error`. */
  const [searchError, setSearchError] = useState<string | null>(null)
  const [hits, setHits] = useState<Defect[]>([])
  const [hasMore, setHasMore] = useState(false)
  // BUG-370: search when the query changes, not on every parent render (searchRemote is a new function each time,
  // and each answer re-renders the parent).
  const searchRemoteRef = useRef(searchRemote)
  searchRemoteRef.current = searchRemote

  useEffect(() => {
    if (!open) {
      setSelectedIds(new Set())
      setQuery('')
      setError(null)
      setSearchError(null)
      setHasMore(false)
      return
    }
    let cancelled = false
    const handle = window.setTimeout(() => {
      void searchRemoteRef.current(query).then(
        (result) => {
          if (cancelled) return
          setHits(result.defects)
          setHasMore(result.hasMore)
          setSearchError(null)
        },
        () => {
          if (!cancelled) setSearchError("Couldn't search defects.")
        },
      )
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [open, query])

  async function handleLinkSelected() {
    if (selectedIds.size === 0 || busy) return
    setBusy(true)
    setError(null)
    const failures: string[] = []
    for (const defectId of selectedIds) {
      const ok = await onLinkOne(defectId)
      if (!ok) failures.push(defectId)
    }
    setBusy(false)
    if (failures.length > 0) {
      // BUG-390: name each defect by the key the picker shows it with, its id only when it isn't in the hits.
      const keyOf = (defectId: string) => {
        const hit = hits.find((h) => h.id === defectId)
        return hit ? hit.externalKey ?? hit.defectKey : defectId
      }
      setError(`Failed to link: ${failures.map(keyOf).join(', ')}`)
      setSelectedIds(new Set(failures))
      return
    }
    setOpen(false)
    setSelectedIds(new Set())
  }

  return (
    <div className="tracker-link-execution" style={{ marginBottom: 10 }}>
      <button
        type="button"
        className={`btn ${open ? 'btn-p' : ''}`}
        aria-label={ariaLabel}
        onClick={() => setOpen((value) => !value)}
      >
        <i className="ti ti-link" style={{ fontSize: 11 }} />
        Link defects
      </button>
      {open ? (
        <div
          style={{
            width: '100%',
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: '12px 12px 10px',
            background: 'var(--surface)',
            boxShadow: '0 4px 16px rgba(0, 0, 0, 0.12)',
            marginTop: 6,
          }}
        >
          <div className="form-field">
            <label>Search</label>
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by key or title"
              style={{ width: '100%' }}
              autoFocus
            />
          </div>
          <div style={{ maxHeight: 180, overflow: 'auto', marginBottom: 8 }}>
            {hits.map((defect) => (
              <label
                key={defect.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  width: '100%',
                  marginBottom: 4,
                  fontSize: 12,
                  cursor: busy ? 'default' : 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={selectedIds.has(defect.id)}
                  disabled={busy}
                  onChange={() => {
                    setSelectedIds((prev) => {
                      const next = new Set(prev)
                      if (next.has(defect.id)) next.delete(defect.id)
                      else next.add(defect.id)
                      return next
                    })
                  }}
                />
                <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{defect.externalKey ?? defect.defectKey}</span>
                <span style={{ flex: 1 }}>{defect.externalSummary ?? defect.title}</span>
              </label>
            ))}
            {hits.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text3)', padding: '8px 2px' }}>
                {query.trim() ? 'No matching defects.' : 'Type to search defects.'}
              </div>
            ) : null}
          </div>
          {hasMore ? (
            <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>
              Showing the first {DEFECT_PICKER_PAGE_SIZE}; type to search all defects.
            </div>
          ) : null}
          {searchError ? (
            <div className="admin-form-error" style={{ marginBottom: 8 }}>
              {searchError}
            </div>
          ) : null}
          {error ? (
            <div className="admin-form-error" style={{ marginBottom: 8 }}>
              {error}
            </div>
          ) : null}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-p"
              disabled={busy || selectedIds.size === 0}
              onClick={() => void handleLinkSelected()}
            >
              {busy ? 'Linking…' : `Link ${selectedIds.size || ''} selected`.trim()}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** WI-135: the steps a draft really has (a blank new row isn't content). */
function contentSteps(steps: CaseStep[]): CaseStep[] {
  return steps.filter((s) => s.action.trim() || s.expected.trim())
}

/** WI-135 (D6): whether switching the template would replace something the user wrote. */
function draftTemplateHasContent(d: Case): boolean {
  return d.template === 'text'
    ? !!(d.stepsText?.trim() || d.expectedResultText?.trim())
    : contentSteps(d.steps).length > 0
}

function textSwitchMessage(d: Case): string {
  const n = contentSteps(d.steps).length
  const what = n === 1 ? 'The step becomes' : `The ${n} steps become`
  return `Switch to the Text template? ${what} one Steps block and one Expected result block; you can edit them before saving.`
}

/**
 * WI-135 (D6): convert a draft between templates, in the browser only. Steps -> Text numbers the
 * actions and the expected results (`1. …`, an empty expected result is `—`); Text -> Steps makes one
 * step of the two blocks. The server never converts (TEMPLATE_MISMATCH guards the shape).
 */
function convertDraftTemplate(d: Case, next: CaseTemplate): Case {
  if (next === 'text') {
    const steps = contentSteps(d.steps)
    return {
      ...d,
      template: 'text',
      stepsText: steps.map((s, i) => `${i + 1}. ${s.action.trim()}`).join('\n'),
      expectedResultText: steps.map((s, i) => `${i + 1}. ${s.expected.trim() || '—'}`).join('\n'),
      steps: [],
    }
  }
  return {
    ...d,
    template: 'steps',
    stepsText: undefined,
    expectedResultText: undefined,
    steps: [{ id: newId('step'), action: d.stepsText ?? '', expected: d.expectedResultText ?? '', comments: [] }],
  }
}

function CaseDetail({
  caseData,
  projectId,
  projectKey,
  folders,
  activeRuns,
  addableRuns,
  tab,
  onTab,
  onClose,
  onSave,
  onJiraRequirementLinked,
  onUnlinkRequirement,
  onLinkDefect,
  onUnlinkDefect,
  searchDefects,
  onRefreshRequirements,
  requirementCoverageById,
  versions,
  versionsLoading = false,
  onRestoreVersion,
  getDefect,
  getRequirement,
  maximized,
  onToggleMaximize,
  activeCustomFieldIds,
  allCustomFields,
  startEditOnMount,
  canEdit,
  editBlockedTitle,
  canEditDefectLinks,
  canEditRequirementLinks,
  canAddAttachments,
  caseIndex,
  totalCases,
  onPrevCase,
  onNextCase,
  onAddToRun,
  canAddToRun,
}: {
  caseData: Case
  projectId: string
  projectKey: string
  folders: Folder[]
  activeRuns: DemoRun[]
  addableRuns: DemoRun[]
  tab: DetailTab
  onTab: (t: DetailTab) => void
  onClose: () => void
  onSave: (c: Case) => Promise<boolean>
  onJiraRequirementLinked: (
    caseId: string,
    requirementId: string,
    requirement?: import('../data/demo-model').Requirement,
  ) => void
  onUnlinkRequirement: (requirementId: string) => void
  onLinkDefect: (defectId: string) => Promise<boolean>
  onUnlinkDefect: (defectId: string) => void
  /** BUG-370: real projects search the server (first 50 and whether there are more). */
  searchDefects: (query: string) => Promise<{ defects: Defect[]; hasMore: boolean }>
  onRefreshRequirements: () => void
  requirementCoverageById: Map<string, RequirementCoverage>
  versions: import('../data/demo-model').CaseVersion[]
  versionsLoading?: boolean
  onRestoreVersion: (versionId: string) => void
  getDefect: (defectId: string) => import('../data/demo-model').Defect | undefined
  getRequirement: (requirementId: string) => import('../data/demo-model').Requirement | undefined
  maximized: boolean
  onToggleMaximize: () => void
  activeCustomFieldIds: string[]
  allCustomFields: AdminCustomField[]
  startEditOnMount?: boolean
  /** testCases.edit (Q6): without it Edit case is dimmed and does nothing. */
  canEdit: boolean
  /** BUG-507: Edit case's hover title while it is dimmed for the role. */
  editBlockedTitle?: string
  /** BUG-316: defects.edit shows the Defects tab's picker and Unlink. */
  canEditDefectLinks: boolean
  /** BUG-316: requirements.edit shows the Requirements tab's Jira panel and Unlink. */
  canEditRequirementLinks: boolean
  /** BUG-316: attachments.create lets the Attachments tab add and remove files. */
  canAddAttachments: boolean
  caseIndex: number
  totalCases: number
  onPrevCase: () => void
  onNextCase: () => void
  onAddToRun: (runId: string) => void
  /** BUG-268: testRuns.create shows Add to run. */
  canAddToRun: boolean
}) {
  const { ensureRequirementsLoaded, ensureDefectsLoaded } = useFresh()
  const sessionUserId = useSessionUser()?.id
  const { byId: userDirectoryById, inactiveByName } = useUserDirectory(isRealId(projectId) ? projectId : undefined)
  const { members } = useProjectMemberOptions(isRealId(projectId) ? projectId : undefined)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(caseData)
  const [tagInput, setTagInput] = useState('')
  const tagInputRef = useRef<HTMLInputElement>(null)
  const [addToRunOpen, setAddToRunOpen] = useState(false)
  const [restoreVersionId, setRestoreVersionId] = useState<string | null>(null)
  /** WI-135 (D6): a template switch waiting for its confirm. */
  const [pendingTemplate, setPendingTemplate] = useState<CaseTemplate | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Set<string>>(new Set())
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [assignmentSetVersion, setAssignmentSetVersion] = useState<string | null>(null)
  const [fieldsStale, setFieldsStale] = useState(false)
  const [localProjectFields, setLocalProjectFields] = useState<AdminCustomField[] | null>(null)
  const ASSIGNMENT_POLL_MS = 15_000
  const caseEditGuardId = `case-detail-edit-${caseData.id}`

  useUnsavedGuard({
    id: caseEditGuardId,
    label: 'Test case edit',
    dirty: editing && isDirtyValue(draft, { ...caseData, assignee: caseData.assignee ?? '', assigneeId: caseData.assigneeId ?? '' }),
  })
  // Closing the panel with an unsaved edit (a step reorder included) asks first (SN-14).
  const guardedClose = useGuardedClose(onClose, caseEditGuardId)

  const linkedRequirements = useMemo(
    () => (caseData.requirementIds ?? []).map((id) => getRequirement(id)).filter(Boolean) as import('../data/demo-model').Requirement[],
    [caseData.requirementIds, getRequirement],
  )

  const linkedDefectIds = useMemo(
    () => defectIdsForCaseFromRuns(activeRuns, caseData.id),
    [activeRuns, caseData.id],
  )

  // BUG-370: linked rows the browser hasn't loaded (past the first page of the catalog) come from the server by id.
  const allLinkedDefectIds = useMemo(
    () => [...new Set([...(caseData.defectIds ?? []), ...linkedDefectIds])],
    [caseData.defectIds, linkedDefectIds],
  )
  const missingRequirementIds = useMemo(
    () => (caseData.requirementIds ?? []).filter((id) => isRealId(id) && !getRequirement(id)),
    [caseData.requirementIds, getRequirement],
  )
  const missingDefectIds = useMemo(
    () => allLinkedDefectIds.filter((id) => isRealId(id) && !getDefect(id)),
    [allLinkedDefectIds, getDefect],
  )
  const requirementLookup = useLinkedLookup(caseData.id, caseData.requirementIds ?? [], ensureRequirementsLoaded)
  const defectLookup = useLinkedLookup(caseData.id, allLinkedDefectIds, ensureDefectsLoaded)

  const mergedDefectRows = useMemo(() => {
    const designIds = caseData.defectIds ?? []
    return allLinkedDefectIds.flatMap((defectId) => {
      const defect = getDefect(defectId)
      const runKeys = runKeysForCaseDefect(activeRuns, caseData.id, defectId)
      const designLinked = designIds.includes(defectId)
      const sourceLabels = [
        ...(designLinked ? ['Linked'] : []),
        ...runKeys.map((key) => `From ${key}`),
      ]
      if (defect) {
        return [{
          ...defectToLinkedRow(defect, projectKey, {
            linkedBy: defect.createdBy
              ? resolveActorName(userDirectoryById, defect.createdBy)
              : null,
          }),
          sourceLabels,
          canUnlink: designLinked,
        }]
      }
      return [{
        id: defectId,
        key: defectId,
        summary: DEFECT_NAMES[defectId] ?? 'Linked defect',
        issueType: null,
        testlaneHref: `/${projectKey}/defects`,
        sourceLabels,
        canUnlink: designLinked,
      }]
    })
  }, [caseData.defectIds, caseData.id, allLinkedDefectIds, getDefect, activeRuns, projectKey, userDirectoryById])

  const caseRuns = useMemo(
    () =>
      [...activeRuns]
        .reverse()
        .flatMap((run) => {
          const execution = run.executions[caseData.id]
          return execution ? [{ run, execution }] : []
        }),
    [activeRuns, caseData.id],
  )

  useEffect(() => {
    setDraft(caseData)
    setEditing(false)
    setTagInput('')
    setAddToRunOpen(false)
    setFieldErrors(new Set())
    setSaveError('')
    setFieldsStale(false)
    setLocalProjectFields(null)
  }, [caseData])

  function addTag(value: string) {
    const trimmed = value.trim()
    if (!trimmed) return
    setDraft((d) => {
      const existing = d.tags ?? []
      if (existing.includes(trimmed)) return d
      return { ...d, tags: [...existing, trimmed] }
    })
    setTagInput('')
    requestAnimationFrame(() => tagInputRef.current?.focus())
  }

  function removeTag(tag: string) {
    setDraft((d) => ({ ...d, tags: (d.tags ?? []).filter((t) => t !== tag) }))
  }

  function startEdit() {
    setDraft({
      ...caseData,
      assignee: caseData.assignee || '',
      // WI-72: the Owner drop-down works on the id; an untouched one goes back as it was.
      assigneeId: caseData.assigneeId || '',
      steps: caseData.steps.map((s) => ({ ...s, comments: [...s.comments] })),
    })
    setFieldErrors(new Set())
    setSaveError('')
    setEditing(true)
  }

  useEffect(() => {
    // BUG-268: no path through pendingEditRef enters Edit mode without testCases.edit.
    if (startEditOnMount && canEdit) startEdit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startEditOnMount, canEdit])

  useEffect(() => {
    if (!editing) return
    let cancelled = false

    const syncProjectFields = async () => {
      const response = await fetchProjectCustomFieldsWithVersion(projectId)
      if (cancelled) return null
      setLocalProjectFields(response.customFields)
      return response.assignmentSetVersion
    }

    void syncProjectFields().then((version) => {
      if (!version || cancelled) return
      setAssignmentSetVersion(version)
    })

    const interval = window.setInterval(() => {
      if (!assignmentSetVersion) return
      void syncProjectFields().then((version) => {
        if (!version || cancelled) return
        if (version !== assignmentSetVersion) {
          setFieldsStale(true)
        }
      })
    }, ASSIGNMENT_POLL_MS)

    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [editing, projectId, assignmentSetVersion])

  async function refreshFieldSet() {
    const response = await fetchProjectCustomFieldsWithVersion(projectId)
    setLocalProjectFields(response.customFields)
    setAssignmentSetVersion(response.assignmentSetVersion)
    setFieldsStale(false)
    setFieldErrors(new Set())
    setSaveError('')
  }

  async function saveEdit() {
    const latest = await fetchProjectCustomFieldsWithVersion(projectId)
    if (fieldsStale || (assignmentSetVersion && latest.assignmentSetVersion !== assignmentSetVersion)) {
      setLocalProjectFields(latest.customFields)
      setFieldsStale(true)
      setSaveError('Custom fields changed while you were editing. Refresh fields before saving.')
      return
    }
    const errors = new Set(missingRequiredFieldIds(activeFields, draft.customFieldValues))
    if (errors.size > 0) {
      setFieldErrors(errors)
      setSaveError('Complete the required fields before saving this case.')
      return
    }
    if (invalidNumberFieldIds.size > 0) {
      setSaveError('Fix the invalid numeric field values before saving this case.')
      return
    }
    setFieldErrors(new Set())
    setSaveError('')
    setSaving(true)
    const saved = await onSave({ ...draft, updatedAt: new Date().toISOString() })
    setSaving(false)
    if (saved) {
      setEditing(false)
    } else {
      setSaveError('The case was not saved. Review the error and try again.')
    }
  }

  function setCustomFieldValue(fieldId: string, value: string | boolean | string[]) {
    setDraft((current) => ({
      ...current,
      customFieldValues: { ...current.customFieldValues, [fieldId]: value },
    }))
    setFieldErrors((previous) => {
      if (!previous.has(fieldId)) return previous
      const next = new Set(previous)
      next.delete(fieldId)
      return next
    })
  }

  // WI-135 (D6): switching the template converts the draft in the browser; Save writes it, Cancel drops it.
  function requestTemplate(next: CaseTemplate) {
    if (next === (draft.template ?? 'steps')) return
    if (draftTemplateHasContent(draft)) setPendingTemplate(next)
    else setDraft((d) => convertDraftTemplate(d, next))
  }

  function updateStep(idx: number, patch: Partial<CaseStep>) {
    setDraft((d) => ({
      ...d,
      steps: d.steps.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
    }))
  }

  function addStep() {
    setDraft((d) =>
      d.steps.length >= MAX_CASE_STEPS
        ? d
        : { ...d, steps: [...d.steps, { id: newId('step'), action: '', expected: '', comments: [] }] },
    )
  }

  /** Alt+Enter in a row (WI-143): a blank step with a new id below it; the table focuses its Action. */
  function insertStepAfter(idx: number) {
    setDraft((d) => ({
      ...d,
      steps: [...d.steps.slice(0, idx + 1), { id: newId('step'), action: '', expected: '', comments: [] }, ...d.steps.slice(idx + 1)],
    }))
  }

  function removeStep(idx: number) {
    if (draft.steps.length <= 1) return
    setDraft((d) => ({ ...d, steps: d.steps.filter((_, i) => i !== idx) }))
  }

  // SN-14: move whole step objects (id and comments included), so the save keeps every step's ID.
  const moveDraftStep = useCallback(
    (from: number, to: number) => setDraft((d) => ({ ...d, steps: moveStep(d.steps, from, to) })),
    [],
  )
  const stepReorder = useStepReorder(draft.steps.length, moveDraftStep)
  const canReorderSteps = editing && draft.steps.length > 1

  const c = editing ? draft : caseData
  const fieldsSource = localProjectFields ?? allCustomFields
  const activeFieldIdsToUse = localProjectFields
    ? localProjectFields.filter((field) => field.active).map((field) => field.id)
    : activeCustomFieldIds
  const activeFields = fieldsSource.filter(
    (field) =>
      activeFieldIdsToUse.includes(field.id) &&
      field.enabled &&
      (!field.projectIds ||
        field.projectIds === 'all' ||
        field.projectIds.includes(caseData.projectId)),
  )
  // IMPORT-adjacent numeric safeguard (2026-09-17): same check the server
  // enforces in CustomFieldService.toValueRow, surfaced here before Save
  // instead of only after a failed save.
  const invalidNumberFieldIds = new Set(
    activeFields
      .filter((field) => !isValidCustomFieldValue(field, draft.customFieldValues?.[field.id]))
      .map((field) => field.id),
  )

  return (
    <>
      <div className="dp-hd">
        <button type="button" className="dp-max-btn" title={maximized ? 'Restore panel width' : 'Maximize panel'} onClick={onToggleMaximize} aria-label={maximized ? 'Restore panel width' : 'Maximize panel'}>
          <i className={`ti ${maximized ? 'ti-arrows-minimize' : 'ti-arrows-maximize'}`} aria-hidden />
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <button
            type="button"
            className="dp-max-btn"
            disabled={caseIndex <= 0}
            onClick={onPrevCase}
            title="Previous case"
            aria-label="Previous case"
          >
            <i className="ti ti-chevron-up" style={{ fontSize: 12 }} aria-hidden />
          </button>
          <span style={{
            fontFamily: 'var(--mono)',
            fontSize: 10.5,
            color: 'var(--text2)',
            minWidth: 44,
            textAlign: 'center',
          }}>
            {caseIndex >= 0 ? `${caseIndex + 1} / ${totalCases}` : ''}
          </span>
          <button
            type="button"
            className="dp-max-btn"
            disabled={caseIndex >= totalCases - 1}
            onClick={onNextCase}
            title="Next case"
            aria-label="Next case"
          >
            <i className="ti ti-chevron-down" style={{ fontSize: 12 }} aria-hidden />
          </button>
        </div>
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <span className="dp-id">{c.caseKey ?? c.id}</span>
          {editing ? (
            <input className="dp-edit-title" value={draft.title} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} />
          ) : (
            <div className="dp-ttl">{c.title}</div>
          )}
        </div>
        <button type="button" className="dp-max-btn" style={{ flexShrink: 0 }} onClick={guardedClose} aria-label="Close detail panel">
          <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
        </button>
      </div>
      <div className="nav-tab-bar dp-tab-bar" role="tablist">
        {(['details', 'attachments', 'defects', 'requirements', 'runs', 'history', 'activity'] as const).map((t) => {
          // N-BUG-65: counts only where the panel already holds the list (no fetch); Attachments and History load on open.
          const count =
            t === 'requirements' ? (caseData.requirementIds ?? []).length
              : t === 'defects' ? allLinkedDefectIds.length
              : t === 'runs' ? caseRuns.length
              : 0
          return (
            <button
              key={t}
              type="button"
              role="tab"
              className={`nav-tab${tab === t ? ' on' : ''}`}
              aria-selected={tab === t}
              onClick={() => onTab(t)}
            >
              {t.charAt(0).toUpperCase() + t.slice(1)}
              {count > 0 ? <> <span className="nav-tab-count">({count})</span></> : null}
            </button>
          )
        })}
      </div>
      <div className="dp-body">
        {tab === 'details' ? (
          <>
            <div className="dp-sec">
              <div className="dp-sl">Metadata</div>
              {editing ? (
                <div className="dp-edit-grid">
                  <div className="form-field" style={{ gridColumn: 'span 2' }}>
                    <label>Owner</label>
                    {/* WI-72: options are user ids (two members can share a name); the name rides along for the list. */}
                    <select
                      value={draft.assigneeId ?? ''}
                      onChange={(e) => {
                        const userId = e.target.value
                        const name = members.find((member) => member.userId === userId)?.displayName ?? ''
                        setDraft((d) => ({ ...d, assigneeId: userId, assignee: name }))
                      }}
                    >
                      <option value="">Unassigned</option>
                      {members.map((member) => (
                        <option key={member.userId} value={member.userId}>{member.displayName}</option>
                      ))}
                    </select>
                  </div>
                  <div className="form-field">
                    <label>Template</label>
                    <select
                      value={draft.template ?? 'steps'}
                      onChange={(e) => requestTemplate(e.target.value as CaseTemplate)}
                    >
                      <option value="steps">Steps</option>
                      <option value="text">Text</option>
                    </select>
                  </div>
                  <div className="form-field">
                    <label>Priority</label>
                    <select value={draft.priority} onChange={(e) => setDraft((d) => ({ ...d, priority: e.target.value as CasePriority }))}>
                      {PRI_OPTIONS.map((p) => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </div>
                  <div className="form-field" style={{ gridColumn: 'span 2' }}>
                    <label>Type</label>
                    <select value={draft.type} onChange={(e) => setDraft((d) => ({ ...d, type: e.target.value }))}>
                      <option value="">Select type…</option>
                      {REAL_CASE_TYPES.map(toLocalCaseType).map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div className="form-field">
                    <label>Folder</label>
                    <select value={draft.folderId ?? ''} onChange={(e) => setDraft((d) => ({ ...d, folderId: e.target.value || null }))}>
                      <option value="">No folder</option>
                      {folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  </div>
                  <div className="form-field" style={{ gridColumn: 'span 2' }}>
                    <label>Summary</label>
                    <RichTextField
                      value={draft.summary ?? ''}
                      onChange={(v) => setDraft((d) => ({ ...d, summary: v }))}
                      rows={2}
                      placeholder="Short summary… (supports **bold**, *italic*, <u>underline</u>, lists, `code`, links, tables, headings)"
                    />
                  </div>
                  {activeFields.map((field) => (
                    <CustomFieldFormRow
                      key={field.id}
                      field={field}
                      value={draft.customFieldValues?.[field.id]}
                      onChange={(value) => setCustomFieldValue(field.id, value)}
                      showRequired
                      requiredError={fieldErrors.has(field.id)}
                      invalidNumber={invalidNumberFieldIds.has(field.id)}
                    />
                  ))}
                </div>
              ) : (
                <div className="dp-mg">
                  <div>
                    <div className="dp-ml">Owner</div>
                    <div className="dp-mv">
                      <UserNameDisplay
                        name={displayAssigneeName(c.assignee)}
                        inactive={!!c.assignee && inactiveByName.has(c.assignee)}
                      />
                    </div>
                  </div>
                  <div>
                    <div className="dp-ml">Template</div>
                    <div className="dp-mv">{c.template === 'text' ? 'Text' : 'Steps'}</div>
                  </div>
                  <div><div className="dp-ml">Priority</div><div className="dp-mv"><span className={`pri ${PRI_MAP[PRIORITY_TO_LEGACY[c.priority]]}`}>{c.priority}</span></div></div>
                  <div><div className="dp-ml">Type</div><div className="dp-mv">{c.type}</div></div>
                  <div><div className="dp-ml">Folder</div><div className="dp-mv">{folderLabel(folders, c.folderId)}</div></div>
                  <div>
                    <div className="dp-ml">Automation</div>
                    <div className="dp-mv">
                      {{
                        manual: 'Manual',
                        automated: 'Automated',
                        semi_automated: 'Semi-automated',
                      }[c.automationStatus ?? 'manual']}
                    </div>
                  </div>
                  <div style={{ gridColumn: 'span 2' }}>
                    <div className="dp-ml">Summary</div>
                    <div className="dp-mv">
                      {c.summary?.trim() ? <RichTextView source={c.summary} /> : <span style={{ color: 'var(--text3)' }}>—</span>}
                    </div>
                  </div>
                  {activeFields.map((field) => {
                    const val = c.customFieldValues?.[field.id]
                    const empty =
                      val === undefined ||
                      val === '' ||
                      val === null ||
                      (Array.isArray(val) && val.length === 0) ||
                      // N-BUG-51: RichTextView shows nothing for blank text, so a spaces-only Multi-Line Text value is "—".
                      (field.type === 'Multi-Line Text' && typeof val === 'string' && !val.trim())
                    const display = empty
                      ? <span style={{ color: 'var(--text3)' }}>—</span>
                      : field.type === 'Boolean'
                      ? (val ? 'Yes' : 'No')
                      : field.type === 'Multi-Select' && Array.isArray(val)
                      ? val.join(', ')
                      : field.type === 'URL'
                      ? (
                          <a href={String(val)} target="_blank" rel="noreferrer">
                            {String(val)}
                          </a>
                        )
                      : field.type === 'Multi-Line Text'
                      ? (typeof val === 'string' ? <RichTextView source={val} /> : String(val))
                      : String(val)
                    return (
                      <div key={field.id} style={field.type === 'Multi-Line Text' ? { gridColumn: 'span 2' } : undefined}>
                        <div className="dp-ml">{field.name}</div>
                        <div className="dp-mv">
                          {display}
                          {field.required && empty ? (
                            <span
                              className="admin-form-error"
                              style={{ display: 'block', marginTop: 3 }}
                            >
                              Missing required value
                            </span>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
            <div className="dp-sec">
              <div className="dp-sl">Preconditions</div>
              {editing ? (
                <RichTextField
                  value={draft.preconditions ?? ''}
                  onChange={(v) => setDraft((d) => ({ ...d, preconditions: v }))}
                  rows={3}
                  placeholder="Data, role, tenant, or module setup required"
                />
              ) : (
                <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.5 }}>
                  <RichTextView source={c.preconditions} />
                </div>
              )}
            </div>
            <div className="dp-sec">
              <div className="dp-sl">Steps</div>
              {c.template === 'text' ? (
                // WI-135: a Text case is two blocks side by side, Testiny's Text template; its own path,
                // separate from the step rows below.
                <div className="step-split">
                  <div>
                    <div className="step-split-lbl">Steps</div>
                    {editing ? (
                      <RichTextField
                        value={draft.stepsText ?? ''}
                        onChange={(v) => setDraft((d) => ({ ...d, stepsText: v }))}
                        rows={8}
                        placeholder="1. Open the page"
                      />
                    ) : c.stepsText?.trim() ? (
                      <div className="step-act"><RichTextView source={c.stepsText} /></div>
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--text3)' }}>No steps provided.</div>
                    )}
                  </div>
                  <div>
                    <div className="step-split-lbl">Expected result</div>
                    {editing ? (
                      <RichTextField
                        value={draft.expectedResultText ?? ''}
                        onChange={(v) => setDraft((d) => ({ ...d, expectedResultText: v }))}
                        rows={8}
                        placeholder="1. The page opens"
                      />
                    ) : c.expectedResultText?.trim() ? (
                      <div className="step-exp"><RichTextView source={c.expectedResultText} /></div>
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--text3)' }}>No expected result provided.</div>
                    )}
                  </div>
                </div>
              ) : editing ? (
                // WI-143: the Steps table, as in the create popup; rows keyed by step id so ids and comments survive a move.
                <StepsTableEditor
                  rows={draft.steps.map((s) => ({ key: s.id, action: s.action, expected: s.expected }))}
                  onChange={(n, field, v) => updateStep(n, { [field]: v })}
                  onInsertAfter={insertStepAfter}
                  onRemove={removeStep}
                  reorder={stepReorder}
                  canReorder={canReorderSteps}
                  maxSteps={MAX_CASE_STEPS}
                  ariaLabel="Steps"
                />
              ) : (
                <StepsTableView rows={c.steps.map((s) => ({ key: s.id, action: s.action, expected: s.expected }))} ariaLabel="Steps" />
              )}
              {editing && c.template !== 'text' ? (
                <button
                  type="button"
                  className="add-step-btn"
                  onClick={addStep}
                  disabled={c.steps.length >= MAX_CASE_STEPS}
                  title={c.steps.length >= MAX_CASE_STEPS ? MAX_CASE_STEPS_MESSAGE : undefined}
                >
                  <i className="ti ti-plus" style={{ fontSize: 12 }} /> Add Step
                </button>
              ) : null}
            </div>
            <div className="dp-sec">
              <div className="dp-sl">Tags</div>
              {editing ? (
                <div className="tag-chip-field">
                  <input
                    ref={tagInputRef}
                    className="dp-edit-area tag-chip-input"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        addTag(tagInput)
                      }
                    }}
                    placeholder="Type a tag and press Enter…"
                  />
                  {(draft.tags ?? []).length > 0 ? (
                    <div className="tag-chip-list">
                      {(draft.tags ?? []).map((t) => (
                        <span key={t} className="tag-chip">
                          {t}
                          <button type="button" className="tag-chip-rm" onClick={() => removeTag(t)} aria-label={`Remove ${t}`}>
                            <i className="ti ti-x" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {(c.tags ?? []).map((t) => <span key={t} className="tag">{t}</span>)}
                </div>
              )}
            </div>
          </>
        ) : null}
        {tab === 'attachments' ? (
          <EntityAttachmentsPanel
            projectId={caseData.projectId}
            entityType="test_case"
            entityId={caseData.id}
            readOnly={!canAddAttachments}
          />
        ) : null}
        {tab === 'defects' ? (
          <div style={{ padding: '8px 10px', minWidth: 0 }}>
            {canEditDefectLinks ? (
              <DefectLinkPicker ariaLabel={`Link defects to ${caseData.caseKey ?? caseData.id}`} onLinkOne={onLinkDefect} searchRemote={searchDefects} />
            ) : null}
            <LinkedJiraIssuesTable
              rowMenuAlwaysVisible
              userId={sessionUserId}
              catalogHref={`/${projectKey}/defects`}
              catalogLabel="All defects"
              onUnlink={canEditDefectLinks ? onUnlinkDefect : undefined}
              rows={mergedDefectRows}
              empty={
                <>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>No defects linked</div>
                  <div style={{ marginTop: 4 }}>
                    Link a defect at design time here, or create one during test run execution.
                  </div>
                </>
              }
            />
            <LinkedLookupStatus noun="defects" missing={missingDefectIds.length} lookup={defectLookup} />
          </div>
        ) : null}
        {tab === 'requirements' ? (
          <div style={{ padding: '8px 10px', minWidth: 0 }}>
            {canEditRequirementLinks ? (
              <>
                <JiraLinkCreatePanel
                  projectId={projectId}
                  itemType="requirements"
                  caseContext={{
                    caseId: caseData.id,
                    caseKey: caseData.caseKey,
                    title: caseData.title,
                    backLink: caseData.caseKey ? testCasePath(projectKey, caseData.caseKey) : undefined,
                    stepsText: jiraStepsText({
                      template: caseData.template,
                      steps: caseData.steps.map((s) => ({ action: s.action, expected: s.expected })),
                      stepsText: caseData.stepsText,
                      expectedResultText: caseData.expectedResultText,
                    }),
                  }}
                  onLinked={({ requirementId, requirement }) => {
                    if (requirementId) {
                      onJiraRequirementLinked(
                        caseData.id,
                        requirementId,
                        requirement ? realRequirementToLocal(requirement) : undefined,
                      )
                    }
                  }}
                />
                <div className="divider" />
              </>
            ) : null}
            <LinkedJiraIssuesTable
              rowMenuAlwaysVisible
              userId={sessionUserId}
              catalogHref={`/${projectKey}/requirements`}
              catalogLabel="All requirements"
              onUnlink={canEditRequirementLinks ? onUnlinkRequirement : undefined}
              rows={linkedRequirements.map((req) =>
                requirementToLinkedRow(req, projectKey, {
                  linkedBy: req.createdBy ? resolveActorName(userDirectoryById, req.createdBy) : null,
                }),
              )}
              empty={
                // BUG-376: hidden only while a lookup runs or failed; ids the server didn't return don't keep it hidden.
                missingRequirementIds.length > 0 && requirementLookup.state !== 'idle'
                  ? null
                  : 'No requirements linked yet. Link or create one from Jira.'
              }
            />
            <LinkedLookupStatus noun="requirements" missing={missingRequirementIds.length} lookup={requirementLookup} />
          </div>
        ) : null}
        {tab === 'runs' ? (
          <div style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text2)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 8 }}>
              Recent results
            </div>
            {caseRuns.length === 0 ? (
              <div className="dp-empty-tab">
                <i className="ti ti-player-play" style={{ fontSize: 28, color: 'var(--text3)', marginBottom: 8 }} />
                <div style={{ fontWeight: 600, fontSize: 13 }}>No run history yet</div>
                <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 4 }}>
                  Add this test case to a test run to see results.
                </div>
              </div>
            ) : (
              <table className="tbl" style={{ fontSize: 11.5 }}>
                <thead>
                  <tr>
                    <th>Run</th>
                    <th style={{ width: 90 }}>By</th>
                    <th style={{ width: 90 }}>At</th>
                    <th style={{ width: 72, textAlign: 'center' }}>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {caseRuns.map(({ run, execution }) => (
                    <tr key={run.id}>
                      <td>
                        <a
                          href={
                            caseData.caseKey
                              ? testRunCasePath(projectKey, run.runKey, caseData.caseKey)
                              : testRunPath(projectKey, run.runKey)
                          }
                          style={{ color: 'var(--accent)', textDecoration: 'none', fontWeight: 600 }}
                        >
                          {run.runKey} — {run.name}
                        </a>
                      </td>
                      <td style={{ color: 'var(--text2)' }}>{execution.testedBy ?? '—'}</td>
                      <td style={{ color: 'var(--text3)' }}>
                        {execution.testedAt ? formatRelativeTime(execution.testedAt) : 'Not run'}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <span className={`pill ${EXEC_PILL_MAP[execution.status]}`}>
                          <ExecResultGlyph status={execution.status} /> {execution.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        ) : null}
        {tab === 'history' ? (
          <div style={{ padding: '10px 12px' }}>
            {versionsLoading && versions.length === 0 ? (
              <div className="dp-empty-tab">
                <i className="ti ti-loader-2" style={{ fontSize: 28, color: 'var(--text3)', marginBottom: 8 }} />
                <div style={{ fontWeight: 600, fontSize: 13 }}>Loading history…</div>
              </div>
            ) : versions.length === 0 ? (
              <div className="dp-empty-tab">
                <i className="ti ti-history" style={{ fontSize: 28, color: 'var(--text3)', marginBottom: 8 }} />
                <div style={{ fontWeight: 600, fontSize: 13 }}>No edit history yet</div>
                <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 4, maxWidth: 280 }}>
                  Every saved edit to this case is recorded here with exactly what changed, and can be restored.
                </div>
              </div>
            ) : (
              <>
                <div style={{ fontSize: 10.5, color: 'var(--text3)', marginBottom: 8 }}>
                  Showing last {CASE_VERSION_CAP} changes · newest first · restoring reverts content fields only (never the case ID)
                </div>
                {caseVersionsNewestFirst(versions).map((v) => (
                  <div key={v.id} className="cv-item">
                    <div className="cv-hd">
                      <strong>{v.editedBy}</strong>
                      <span className="cv-time">{formatRelativeTime(v.editedAt)}</span>
                      {canEdit ? (
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: 10, padding: '1px 7px', marginLeft: 'auto' }}
                          title="Revert this case's content fields to how they were before this edit"
                          onClick={() => setRestoreVersionId(v.id)}
                        >
                          <i className="ti ti-arrow-back-up" style={{ fontSize: 10 }} /> Restore this version
                        </button>
                      ) : null}
                    </div>
                    <div className="cv-changes">
                      {v.changes.map((ch, i) => (
                        // Keyed by case too, so another case's History opens collapsed (N-BUG-63).
                        <CaseVersionChangeRow key={`${caseData.id}:${i}`} field={ch.field} from={ch.from} to={ch.to} />
                      ))}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        ) : null}
        {tab === 'activity' ? (
          <div style={{ padding: '10px 12px' }}>
            {/* Activity merges into the same real edit log (no second mock feed) */}
            {versionsLoading && versions.length === 0 ? (
              // BUG-224: until the edits arrive, so the tab doesn't look complete with the creation line alone.
              <div style={{ padding: 12, color: 'var(--text3)', fontSize: 12 }}>Loading activity…</div>
            ) : versions.length === 0 && !caseData.createdAt ? (
              <div style={{ padding: 12, color: 'var(--text3)', fontSize: 12 }}>No activity recorded yet.</div>
            ) : (
              <>
                {caseVersionsNewestFirst(versions).map((v) => (
                  <div key={v.id} className="act-item">
                    <strong>{v.editedBy}</strong> updated {v.changes.map((c) => c.field).join(', ')}
                    <span className="act-time">{formatRelativeTime(v.editedAt)}</span>
                  </div>
                ))}
                {caseData.createdAt ? (() => {
                  // WI-94: the original author (imported cases keep theirs), named by the server read.
                  const creatorName = caseData.createdBy
                    ? caseData.createdByName ?? userDirectoryById.get(caseData.createdBy) ?? null
                    : null
                  return (
                    <div className="act-item">
                      {creatorName ? (
                        <>Case created by <UserNameDisplay name={creatorName} inactive={caseData.createdByIsActive === false} /></>
                      ) : 'Case created'}
                      <span className="act-time">{formatActivityDate(caseData.createdAt)}</span>
                    </div>
                  )
                })() : null}
              </>
            )}
          </div>
        ) : null}
      </div>
      <div style={{ padding: '7px 10px', borderTop: '1px solid var(--border)', display: 'flex', gap: 5 }}>
        {editing ? (
          <>
            <div style={{ flex: 1 }}>
              {fieldsStale ? (
                <div
                  role="alert"
                  style={{
                    marginBottom: 6,
                    border: '1px solid var(--warn, #d99b00)',
                    background: 'var(--surface2)',
                    borderRadius: 6,
                    padding: '8px 10px',
                    fontSize: 12,
                  }}
                >
                  Custom fields were updated while this panel was open.
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ marginLeft: 8 }}
                    onClick={() => void refreshFieldSet()}
                  >
                    Refresh fields
                  </button>
                </div>
              ) : null}
              {saveError ? (
                <div className="admin-form-error" style={{ marginBottom: 5 }}>
                  {saveError}
                </div>
              ) : null}
              <button type="button" className="btn btn-p" disabled={saving || fieldsStale || invalidNumberFieldIds.size > 0} style={{ width: '100%' }} onClick={() => void saveEdit()}><i className="ti ti-check" style={{ fontSize: 12 }} /> {saving ? 'Saving…' : 'Save changes'}</button>
            </div>
            <button type="button" className="btn" disabled={saving} onClick={() => { setEditing(false); setDraft(caseData); setFieldErrors(new Set()); setSaveError('') }}>Cancel</button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-p"
              aria-disabled={!canEdit}
              title={canEdit ? undefined : editBlockedTitle}
              style={{ flex: 1, ...(!canEdit ? { opacity: 0.55, cursor: 'not-allowed' } : {}) }}
              onClick={() => {
                if (canEdit) startEdit()
              }}
            >
              <i className="ti ti-edit" style={{ fontSize: 12 }} /> Edit case
            </button>
            {canAddToRun && addableRuns.length > 0 ? (
              <div style={{ position: 'relative' }}>
                <button type="button" className="btn" onClick={() => setAddToRunOpen((open) => !open)}>
                  <i className="ti ti-player-play" style={{ fontSize: 12 }} /> Add to run
                </button>
                {addToRunOpen ? (
                  <div className="ctx-menu" style={{ position: 'absolute', right: 0, bottom: 'calc(100% + 4px)', width: 240, zIndex: 20 }}>
                    {addableRuns.map((run) => (
                      <button
                        key={run.id}
                        type="button"
                        className="ctx-item"
                        onClick={() => {
                          onAddToRun(run.id)
                          setAddToRunOpen(false)
                        }}
                      >
                        <i className="ti ti-player-play" /> {run.runKey} — {run.name}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
      <ConfirmDialog
        open={pendingTemplate != null}
        title={pendingTemplate === 'text' ? 'Switch to the Text template' : 'Switch to the Steps template'}
        message={pendingTemplate === 'text' ? textSwitchMessage(draft) : 'Switch to the Steps template? The text becomes one step.'}
        confirmLabel="Switch"
        severity="neutral"
        onConfirm={() => {
          if (pendingTemplate) setDraft((d) => convertDraftTemplate(d, pendingTemplate))
          setPendingTemplate(null)
        }}
        onCancel={() => setPendingTemplate(null)}
      />
      <ConfirmDialog
        open={restoreVersionId != null}
        title="Restore version"
        message="Restore this case to the selected version? The current state is kept in history."
        confirmLabel="Restore"
        severity="neutral"
        onConfirm={() => {
          if (restoreVersionId) onRestoreVersion(restoreVersionId)
          setRestoreVersionId(null)
        }}
        onCancel={() => setRestoreVersionId(null)}
      />
    </>
  )
}
