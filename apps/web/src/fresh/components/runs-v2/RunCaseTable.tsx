'use client'

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { useRouter } from 'next/navigation'
import type { Folder } from '../../data/demo-model'
import { testCasePath } from '../../lib/project-routes'
import { useConfirmUnsaved } from '../UnsavedChangesGuard'
import type { RealRunMembershipListItem } from '@/lib/testlane/run-client'
import type { CustomFieldValueMap } from '@/lib/testlane/custom-field-client'
import { RUN_PAGE_SIZES, type RunPageSize } from './types'
import { ListPager } from '../ListPager'
import { CaseIdHoverLink } from './CaseIdHoverLink'
import { InlineResultSelect } from './InlineResultSelect'
import { InlineAssigneeSelect } from './InlineAssigneeSelect'
import type { ProjectMemberOption } from './useProjectMemberOptions'

type PresentationRow =
  | { kind: 'folder'; id: string; name: string; depth: number; count: number; continuation: boolean; path: string }
  | { kind: 'case'; membership: RealRunMembershipListItem; depth: number; hidden: boolean; path: string }

/** BUG-369: folder rows indent 18px a level up to this many levels, then 6px a level; the ID cell never indents. */
const RUN_TABLE_FOLDER_INDENT_LEVELS = 8

/**
 * Test Cases tree order: Unfiled (empty chain) first, then sibling folders
 * alphabetical by name at every level. A parent chain sorts before its
 * descendants. Callers must break remaining ties themselves — this comparator
 * returns 0 for the same folder so a stable original-index tiebreaker can keep
 * position/id order inside each group.
 */
function compareFolderChains(a: Folder[], b: Folder[]): number {
  const limit = Math.min(a.length, b.length)
  for (let index = 0; index < limit; index += 1) {
    const byName = a[index]!.name.localeCompare(b[index]!.name)
    if (byName !== 0) return byName
  }
  return a.length - b.length
}

function formatFieldValue(value: CustomFieldValueMap[string] | undefined): string {
  if (value == null || value === '') return '—'
  if (Array.isArray(value)) return value.length ? value.join(', ') : '—'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return String(value)
}

export function RunCaseTable({
  memberships,
  folders,
  folderCounts,
  unfiledCount,
  total,
  offset,
  pageSize,
  loading,
  selectedIds,
  selectedCaseKey,
  collapsedFolders,
  members,
  canMutate,
  canEditRecorded = true,
  recordedBlockedTitle,
  customFields,
  customFieldValues,
  visibleCustomFieldIds,
  onToggleCustomColumn,
  onToggleFolder,
  onToggleCase,
  onTogglePage,
  onSelect,
  projectKey,
  onResultChange,
  onAssigneeChange,
  onPageChange,
  onPageSizeChange,
}: {
  memberships: RealRunMembershipListItem[]
  folders: Folder[]
  folderCounts: Record<string, number>
  unfiledCount: number
  total: number
  offset: number
  pageSize: RunPageSize
  loading: boolean
  selectedIds: Set<string>
  selectedCaseKey: string | null
  collapsedFolders: Set<string>
  members: ProjectMemberOption[]
  canMutate: boolean
  /** WI-134: the project's run policy lets this user change a recorded result. Defaults to true. */
  canEditRecorded?: boolean
  /** WI-134: why a recorded result's select is disabled when `canEditRecorded` is false. */
  recordedBlockedTitle?: string
  customFields: Array<{ id: string; name: string }>
  customFieldValues: Record<string, CustomFieldValueMap>
  visibleCustomFieldIds: string[]
  onToggleCustomColumn: (fieldId: string) => void
  onToggleFolder: (id: string) => void
  onToggleCase: (id: string) => void
  onTogglePage: (checked: boolean) => void
  onSelect: (membership: RealRunMembershipListItem) => void
  projectKey: string
  onResultChange: (membership: RealRunMembershipListItem, result: RealRunMembershipListItem['status']) => void
  onAssigneeChange: (membership: RealRunMembershipListItem, member: ProjectMemberOption | null) => void
  onPageChange: (offset: number) => void
  onPageSizeChange: (size: RunPageSize) => void
}) {
  const router = useRouter()
  const confirmUnsaved = useConfirmUnsaved()
  const visibleFields = useMemo(
    () => customFields.filter((field) => visibleCustomFieldIds.includes(field.id)),
    [customFields, visibleCustomFieldIds],
  )
  const colCount = 7 + visibleFields.length
  const [colMenu, setColMenu] = useState<{ x: number; y: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const rows = useMemo<PresentationRow[]>(() => {
    const folderById = new Map(folders.map((folder) => [folder.id, folder]))
    const chainFor = (folderId: string | null): Folder[] => {
      if (!folderId) return []
      const chain: Folder[] = []
      const seen = new Set<string>()
      let current = folderById.get(folderId)
      while (current && !seen.has(current.id)) {
        chain.unshift(current)
        seen.add(current.id)
        current = current.parentId ? folderById.get(current.parentId) : undefined
      }
      return chain
    }
    // Group by Test Cases tree order for this page only. The SQL cursor
    // (position, id + offset/limit) still decides which memberships land here;
    // originalIndex keeps that order inside each folder.
    const ordered = memberships.map((membership, originalIndex) => ({
      membership,
      originalIndex,
      chain: chainFor(membership.folderId),
    }))
    ordered.sort((a, b) => {
      const byFolder = compareFolderChains(a.chain, b.chain)
      if (byFolder !== 0) return byFolder
      return a.originalIndex - b.originalIndex
    })

    const result: PresentationRow[] = []
    let previousChain: string[] = []
    ordered.forEach(({ membership, chain }, rowIndex) => {
      const chainIds = chain.map((folder) => folder.id)
      let shared = 0
      while (shared < previousChain.length && previousChain[shared] === chainIds[shared]) shared += 1
      if (!membership.folderId && (previousChain.length > 0 || rowIndex === 0)) {
        result.push({
          kind: 'folder',
          id: '__unfiled__',
          name: 'No folder',
          depth: 0,
          count: unfiledCount,
          continuation: offset > 0 && rowIndex === 0,
          path: '',
        })
      }
      for (let index = shared; index < chain.length; index += 1) {
        const folder = chain[index]!
        const ancestorCollapsed = chain
          .slice(0, index)
          .some((ancestor) => collapsedFolders.has(ancestor.id))
        if (ancestorCollapsed) continue
        result.push({
          kind: 'folder',
          id: folder.id,
          name: folder.name,
          depth: index,
          count: folderCounts[folder.id] ?? 0,
          continuation: offset > 0 && rowIndex === 0,
          path: chain.slice(0, index + 1).map((ancestor) => ancestor.name).join(' / '),
        })
      }
      result.push({
        kind: 'case',
        membership,
        depth: chain.length,
        hidden:
          chain.some((folder) => collapsedFolders.has(folder.id))
          || (!membership.folderId && collapsedFolders.has('__unfiled__')),
        path: chain.map((folder) => folder.name).join(' / '),
      })
      previousChain = chainIds
    })
    return result
  }, [memberships, folders, folderCounts, unfiledCount, collapsedFolders, offset])

  useEffect(() => {
    if (!colMenu) return
    function onDoc(event: MouseEvent) {
      if (menuRef.current?.contains(event.target as Node)) return
      setColMenu(null)
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setColMenu(null)
    }
    document.addEventListener('mousedown', onDoc)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      window.removeEventListener('keydown', onKey)
    }
  }, [colMenu])

  const allSelected = memberships.length > 0 && memberships.every((item) => selectedIds.has(item.testCaseId))
  const selectedRowRef = useRef<HTMLTableRowElement>(null)

  // The ID link goes to the test case, same as the execution header. A plain
  // click must not also select the row: that would open the membership and,
  // on a run URL, make the caseKey watcher fetch it again. Modified clicks
  // keep the browser's new-tab behaviour. A dirty execution still confirms,
  // then the navigation proceeds.
  function allowCaseNavigation(event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>, href: string) {
    if (!confirmUnsaved(() => router.push(href))) event.preventDefault()
  }

  useEffect(() => {
    selectedRowRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedCaseKey])

  return (
    <div className="rv2-table-wrap">
      <div className="rv2-table-scroll">
        <table className="rv2-table">
          <thead>
            <tr>
              <th className="rv2-col-check"><input type="checkbox" checked={allSelected} onChange={(event) => onTogglePage(event.target.checked)} aria-label="Select page" /></th>
              <th className="rv2-col-id">ID</th>
              <th className="rv2-col-title">Title</th>
              <th className="rv2-col-comments" aria-label="Comments"><i className="ti ti-message" aria-hidden /></th>
              <th className="rv2-col-assigned">Assigned To</th>
              <th className="rv2-col-result">Result</th>
              {visibleFields.map((field) => (
                <th key={field.id} className="rv2-col-cf" title={field.name}>{field.name}</th>
              ))}
              <th className="rv2-col-gear">
                <button
                  type="button"
                  className="rv2-col-gear-btn"
                  title="Columns"
                  aria-label="Configure columns"
                  aria-expanded={colMenu !== null}
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    setColMenu(colMenu ? null : { x: rect.right, y: rect.bottom + 4 })
                  }}
                >
                  <i className="ti ti-settings" aria-hidden />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {loading && memberships.length === 0 ? <tr><td colSpan={colCount} className="rv2-state">Loading cases…</td></tr> : null}
            {!loading && memberships.length === 0 ? <tr><td colSpan={colCount} className="rv2-state">No cases match the current filters.</td></tr> : null}
            {rows.map((row, index) => row.kind === 'folder' ? (
              <tr key={`folder-${row.id}-${index}`} className="rv2-folder-row">
                <td colSpan={colCount}>
                  <button
                    type="button"
                    style={{ paddingInlineStart: 10 + Math.min(row.depth, RUN_TABLE_FOLDER_INDENT_LEVELS) * 18 + Math.max(row.depth - RUN_TABLE_FOLDER_INDENT_LEVELS, 0) * 6 }}
                    title={row.path || undefined}
                    onClick={() => onToggleFolder(row.id)}
                    aria-expanded={!collapsedFolders.has(row.id)}
                  >
                    <i className={`ti ${collapsedFolders.has(row.id) ? 'ti-chevron-right' : 'ti-chevron-down'}`} aria-hidden />
                    <span>{row.name}</span><small>{row.count}{row.continuation ? ' · continued' : ''}</small>
                  </button>
                </td>
              </tr>
            ) : row.hidden ? null : (
              <tr
                key={row.membership.testRunCaseId}
                ref={selectedCaseKey === row.membership.caseRef ? selectedRowRef : undefined}
                tabIndex={0}
                className={`rv2-case-row${selectedCaseKey === row.membership.caseRef ? ' on' : ''}${selectedIds.has(row.membership.testCaseId) ? ' selected' : ''}`}
                onClick={() => onSelect(row.membership)}
                onKeyDown={(event) => {
                  if ((event.key === 'Enter' || event.key === ' ') && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement || event.target instanceof HTMLSelectElement)) {
                    event.preventDefault()
                    onSelect(row.membership)
                  }
                }}
              >
                <td className="rv2-col-check" onClick={(event) => event.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(row.membership.testCaseId)}
                    onChange={() => onToggleCase(row.membership.testCaseId)}
                    aria-label={`Select ${row.membership.caseRef}`}
                  />
                </td>
                <td
                  className="rv2-col-id"
                  onClickCapture={(event) => {
                    const href = testCasePath(projectKey, row.membership.caseRef)
                    const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
                    if (modified || event.button !== 0) return
                    allowCaseNavigation(event, href)
                  }}
                  onKeyDownCapture={(event) => {
                    if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                    allowCaseNavigation(event, testCasePath(projectKey, row.membership.caseRef))
                  }}
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.stopPropagation()
                  }}
                >
                  <CaseIdHoverLink
                    caseKey={row.membership.caseRef}
                    href={testCasePath(projectKey, row.membership.caseRef)}
                    createdAt={row.membership.caseCreatedAt}
                    updatedAt={row.membership.caseUpdatedAt}
                  />
                </td>
                <td className="rv2-col-title" title={row.path ? `${row.path}\n${row.membership.title}` : row.membership.title}>{row.membership.title}</td>
                <td className="rv2-col-comments">{row.membership.comment ? 1 : ''}</td>
                <td className="rv2-col-assigned" onClick={(event) => event.stopPropagation()}>
                  <InlineAssigneeSelect
                    userId={row.membership.assignedTo}
                    displayName={row.membership.assignedToName}
                    members={members}
                    disabled={!canMutate}
                    onChange={(member) => onAssigneeChange(row.membership, member)}
                  />
                </td>
                <td
                  className="rv2-col-result"
                  onClick={(event) => event.stopPropagation()}
                  title={row.membership.status !== 'not_run' && !canEditRecorded ? recordedBlockedTitle : undefined}
                >
                  <InlineResultSelect
                    value={row.membership.status}
                    disabled={!canMutate || (row.membership.status !== 'not_run' && !canEditRecorded)}
                    onChange={(result) => onResultChange(row.membership, result)}
                  />
                </td>
                {visibleFields.map((field) => (
                  <td key={field.id} className="rv2-col-cf" title={formatFieldValue(customFieldValues[row.membership.testCaseId]?.[field.id])}>
                    {formatFieldValue(customFieldValues[row.membership.testCaseId]?.[field.id])}
                  </td>
                ))}
                <td className="rv2-col-gear" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {colMenu ? (
        <div
          ref={menuRef}
          className="rv2-col-menu ctx-menu"
          style={{ top: colMenu.y, left: Math.max(8, colMenu.x - 220) }}
        >
          {customFields.length ? customFields.map((field) => (
            <label key={field.id} className="ctx-item linked-jira-col-item">
              <input
                type="checkbox"
                checked={visibleCustomFieldIds.includes(field.id)}
                onChange={() => onToggleCustomColumn(field.id)}
              />
              {field.name}
            </label>
          )) : <div className="rv2-col-menu-empty">No custom fields in this project.</div>}
        </div>
      ) : null}
      <ListPager
        className="rv2-pager"
        offset={offset}
        page={Math.floor(offset / pageSize) + 1}
        pageSize={pageSize}
        pageSizes={RUN_PAGE_SIZES}
        rowCount={Math.max(0, Math.min(pageSize, total - offset))}
        total={total}
        hasNext={offset + pageSize < total}
        loading={loading}
        hideWhenEmpty={false}
        emptyText="0 cases"
        onPage={(page) => onPageChange((page - 1) * pageSize)}
        onPageSize={(size) => onPageSizeChange(size as RunPageSize)}
      />
    </div>
  )
}
