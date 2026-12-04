'use client'

/**
 * WI-141: the Import dialog's Testiny API source: Connect, choose a Testiny project, choose its cases and where they go
 * (WI-175, WI-176), choose what each Testiny field becomes and whether cases keep their Testiny IDs (WI-177), start the
 * import. The dialog owns the state through `useTestinyImport` and renders
 * `TestinyImportSteps` in its body and `TestinyImportFooter` in its footer, so the CSV branch is untouched. The API key
 * lives in this state only: it goes in the Connect, folders, fields and Start request bodies and is cleared on Start, on Close
 * and on a source switch, never in storage or the unsaved-changes snapshot.
 */

import { memo, useCallback, useMemo, useState, type CSSProperties } from 'react'
import { TESTINY_INCLUDE_DEFAULTS, TESTINY_INCLUDE_PARTS, type TestinyIncludePart } from '@testlane/db/testiny/include'

/** WI-176: the field the import writes each case's Testiny ID into; never offered as a target (as the start refuses it). */
const TESTINY_ID_FIELD = 'testiny id'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { TestlaneTimeoutError } from '@/lib/testlane/fetch'
import {
  connectTestiny,
  listTestinyFields,
  listTestinyFolders,
  startTestinyImport,
  type TestinyConnection,
  type TestinyFieldChoice,
  type TestinyFieldPlan,
  type TestinyFolder,
  type TestinyImportOptions,
  type TestinyPlannedField,
  type TestinyTestlaneField,
  type TestinyStartBody,
} from '@/lib/testlane/testiny-import-client'
import { useFresh } from '../data/FreshProvider'
import { buildFolderIndex } from '../lib/folder-index'
import { folderSelectionCount, folderSelectionWords } from '../lib/testiny-folder-count'

/** More Testiny projects than this get a filter box. */
const PROJECT_FILTER_FROM = 20
/** WI-175 (D2): more Testiny folders than this get a filter box. */
const FOLDER_FILTER_FROM = 50
/** The start route's limit on case IDs (`TESTINY_SELECTION_MAX_CASES`). */
const MAX_CASE_IDS = 50_000

export type TestinyScope = 'whole' | 'folders' | 'ids'

/** WI-177 (D3 of task-01): Testlane types a text, rich-text or dropdown Testiny field can go into. */
const TEXT_TYPES = new Set(['Text', 'Multi-Line Text'])

/** WI-177: whether an existing Testlane field can hold a planned field's values (as the start checks it). */
export function testlaneFieldFits(field: Pick<TestinyPlannedField, 'testlaneType'>, testlane: Pick<TestinyTestlaneField, 'type'>): boolean {
  return (TEXT_TYPES.has(field.testlaneType) && TEXT_TYPES.has(testlane.type)) || testlane.type === field.testlaneType
}

function sameChoice(a: TestinyFieldChoice, b: TestinyFieldChoice): boolean {
  if (a.action !== b.action) return false
  if (a.action === 'existing') return a.testlaneFieldId === (b as { testlaneFieldId: string }).testlaneFieldId
  if (a.action === 'create') return (a.name ?? '').trim() === ((b as { name?: string }).name ?? '').trim()
  return true
}

/** WI-177 (task-03 D5): the "What to bring over" checkboxes, in order, with one line on what each brings. */
export const TESTINY_INCLUDE_LABELS: ReadonlyArray<{ part: TestinyIncludePart; label: string; detail: string }> = [
  { part: 'comments', label: 'Comments', detail: "Each case's comments, with their authors." },
  { part: 'links', label: 'Requirement and defect links', detail: "Each case's links to Testiny requirements and defects." },
  { part: 'plans', label: 'Test plans', detail: "Testiny's test plans and the cases in them." },
  { part: 'milestones', label: 'Milestones', detail: "Testiny's milestones." },
  { part: 'attachments', label: 'Attachments and inline images', detail: 'Files on cases, and the images in their text.' },
  { part: 'history', label: 'Edit history', detail: "Each case's earlier versions, from Testiny's edit history." },
]

export type TestinyIncludeChoices = Readonly<Record<TestinyIncludePart, boolean>>

/** Whether the "What to bring over" choices differ from the defaults (the unsaved-changes guard reads it). */
export function includeChanged(include: TestinyIncludeChoices): boolean {
  return TESTINY_INCLUDE_PARTS.some((part) => include[part] !== TESTINY_INCLUDE_DEFAULTS[part])
}

/** WI-177: the start's `options`: only what differs from the defaults (keep IDs, create fields, the plan's choices, the parts). */
export function testinyImportOptions(input: {
  plan: TestinyFieldPlan | null
  choices: Readonly<Record<string, TestinyFieldChoice>>
  createFields: boolean
  preserveIds: boolean
  include?: TestinyIncludeChoices
}): TestinyImportOptions {
  const fieldMapping: Record<string, TestinyFieldChoice> = {}
  for (const field of input.plan?.fields ?? []) {
    const choice = input.choices[field.source]
    if (!choice) continue
    const sent: TestinyFieldChoice = choice.action === 'create' ? { action: 'create', name: (choice.name ?? '').trim() || field.testlaneName } : choice
    if (!sameChoice(sent, field.choice)) fieldMapping[field.source] = sent
  }
  return {
    ...(input.preserveIds ? {} : { preserveIds: false }),
    ...(input.createFields ? {} : { createFields: false }),
    ...(Object.keys(fieldMapping).length > 0 ? { fieldMapping } : {}),
    // D7: every part, once any differs from its default, so the job records the whole choice.
    ...(input.include && includeChanged(input.include) ? { include: { ...input.include } } : {}),
  }
}

/** WI-177 (D4): how many fields the import creates, maps onto existing ones, and leaves out. */
export function testinyFieldCounts(input: {
  plan: TestinyFieldPlan | null
  choices: Readonly<Record<string, TestinyFieldChoice>>
  createFields: boolean
}): { created: number; mapped: number; skipped: number } {
  const counts = { created: 0, mapped: 0, skipped: 0 }
  for (const field of input.plan?.fields ?? []) {
    const action = (input.choices[field.source] ?? field.choice).action
    if (action === 'existing') counts.mapped += 1
    else if (action === 'create' && input.createFields) counts.created += 1
    else counts.skipped += 1
  }
  return counts
}

/** The address only (a convenience, per user); the key is never stored. */
function addressStorageKey(userId: string | null): string | null {
  return userId ? `testlane.testinyImport.address.${userId}` : null
}

function readRememberedAddress(userId: string | null): string {
  const key = addressStorageKey(userId)
  if (!key) return ''
  try {
    return window.localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function rememberAddress(userId: string | null, address: string): void {
  const key = addressStorageKey(userId)
  if (!key) return
  try {
    window.localStorage.setItem(key, address)
  } catch {
    // Storage may be blocked; the address is only a convenience.
  }
}

function describeError(err: unknown): { message: string; code: string | null } {
  if (err instanceof TestlaneApiError) return { message: err.message, code: err.code }
  if (err instanceof TestlaneTimeoutError) return { message: err.message, code: null }
  return { message: "Couldn't reach Testlane. Check your connection and try again.", code: null }
}

/**
 * WI-175 (D2): Testiny case IDs typed as numbers or `TC-<n>`, separated by commas, spaces or new lines. Returns the
 * distinct valid IDs in the order typed, and the tokens that aren't one.
 */
export function parseTestinyCaseIds(text: string): { ids: number[]; invalid: string[] } {
  const ids: number[] = []
  const seen = new Set<number>()
  const invalid: string[] = []
  for (const token of text.split(/[\s,;]+/)) {
    if (!token) continue
    const match = /^(?:TC-)?(\d{1,10})$/i.exec(token)
    const id = match ? Number(match[1]) : NaN
    if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
      invalid.push(token)
      continue
    }
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return { ids, invalid }
}

export function useTestinyImport(projectId: string, userId: string | null) {
  const [address, setAddress] = useState('')
  const [apiKey, setApiKey] = useState('')
  // BUG-388: a project-limited key whose projects Testiny won't list: the Testiny project's key or ID, asked once
  // Connect answers TESTINY_PROJECT_REQUIRED, and kept for the rest of the Connect step.
  const [project, setProject] = useState('')
  const [projectAsked, setProjectAsked] = useState(false)
  const [connection, setConnectionState] = useState<TestinyConnection | null>(null)
  const [selectedId, setSelectedIdState] = useState<number | null>(null)
  const [filter, setFilter] = useState('')
  // WI-175, WI-176: the Choose cases step.
  const [stage, setStage] = useState<'project' | 'cases' | 'fields' | 'import'>('project')
  const [scope, setScopeState] = useState<TestinyScope>('whole')
  const [folders, setFolders] = useState<TestinyFolder[] | null>(null)
  const [foldersLoading, setFoldersLoading] = useState(false)
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set())
  const [folderFilter, setFolderFilter] = useState('')
  const [idsText, setIdsText] = useState('')
  const [targetFolderId, setTargetFolderId] = useState<string | null>(null)
  const [wrapInFolder, setWrapInFolder] = useState(false)
  // WI-177: the Fields step and the IDs option.
  const [plan, setPlan] = useState<TestinyFieldPlan | null>(null)
  const [planLoading, setPlanLoading] = useState(false)
  const [choices, setChoices] = useState<Readonly<Record<string, TestinyFieldChoice>>>({})
  const [createFields, setCreateFields] = useState(true)
  const [preserveIds, setPreserveIds] = useState(true)
  // WI-177 (D5): what to bring over besides cases, folders and fields.
  const [include, setInclude] = useState<TestinyIncludeChoices>(TESTINY_INCLUDE_DEFAULTS)
  const [busy, setBusy] = useState<'connecting' | 'starting' | null>(null)
  const [error, setError] = useState('')

  /** The Choose cases step's answers, cleared whenever the Testiny project or the connection changes. */
  const clearCases = useCallback(() => {
    setStage('project')
    setScopeState('whole')
    setFolders(null)
    setFoldersLoading(false)
    setTicked(new Set())
    setFolderFilter('')
    setIdsText('')
    setTargetFolderId(null)
    setWrapInFolder(false)
    setPlan(null)
    setPlanLoading(false)
    setChoices({})
    setCreateFields(true)
    setPreserveIds(true)
    setInclude(TESTINY_INCLUDE_DEFAULTS)
  }, [])

  /** Back to Connect drops the connection and the folder list with it. */
  const setConnection = useCallback(
    (next: TestinyConnection | null) => {
      setConnectionState(next)
      clearCases()
    },
    [clearCases],
  )

  const setSelectedId = useCallback(
    (next: number | null) => {
      setSelectedIdState(next)
      clearCases()
    },
    [clearCases],
  )

  /** A fresh form for a newly opened dialog or a source switch; the address comes back from the last import. */
  const reset = useCallback(() => {
    setAddress(readRememberedAddress(userId))
    setApiKey('')
    setProject('')
    setProjectAsked(false)
    setConnectionState(null)
    setSelectedIdState(null)
    setFilter('')
    clearCases()
    setBusy(null)
    setError('')
  }, [userId, clearCases])

  const clearKey = useCallback(() => setApiKey(''), [])

  const connect = useCallback(async () => {
    setBusy('connecting')
    setError('')
    try {
      const typedProject = projectAsked ? project.trim() : ''
      const result = await connectTestiny(projectId, {
        address: address.trim(),
        apiKey,
        ...(typedProject ? { project: typedProject } : {}),
      })
      rememberAddress(userId, address.trim())
      setConnectionState(result)
      setSelectedIdState(null)
      clearCases()
      setFilter('')
    } catch (err) {
      const { message, code } = describeError(err)
      setError(message)
      if (code === 'TESTINY_AUTH_FAILED') setApiKey('')
      if (code === 'TESTINY_PROJECT_REQUIRED') setProjectAsked(true)
    } finally {
      setBusy(null)
    }
  }, [projectId, address, apiKey, project, projectAsked, userId, clearCases])

  /** Choose project → Choose cases. D3: "Inside a new folder" is ticked when the project holds other cases. */
  const toCases = useCallback(() => {
    if (selectedId === null) return
    setStage('cases')
    setWrapInFolder(connection?.target?.hasOtherCases === true)
    setError('')
  }, [selectedId, connection])

  const backToProject = useCallback(() => {
    clearCases()
    setError('')
  }, [clearCases])

  /** WI-177: the plan is read once per Testiny project, with the key typed at Connect. */
  const loadPlan = useCallback(async () => {
    if (selectedId === null || plan || planLoading) return
    setPlanLoading(true)
    setError('')
    try {
      const read = await listTestinyFields(projectId, { address: address.trim(), apiKey, testinyProjectId: selectedId })
      setPlan(read)
      setChoices(Object.fromEntries(read.fields.map((field) => [field.source, field.choice])))
    } catch (err) {
      setError(describeError(err).message)
    } finally {
      setPlanLoading(false)
    }
  }, [projectId, address, apiKey, selectedId, plan, planLoading])

  /** Choose cases → Fields → Import, and back; the answers of each step are kept. */
  const toFields = useCallback(() => {
    setStage('fields')
    setError('')
    void loadPlan()
  }, [loadPlan])
  const backToCases = useCallback(() => {
    setStage('cases')
    setError('')
  }, [])
  const toImport = useCallback(() => {
    setStage('import')
    setError('')
  }, [])
  const backToFields = useCallback(() => {
    setStage('fields')
    setError('')
  }, [])

  const setIncluded = useCallback((part: TestinyIncludePart, on: boolean) => {
    setInclude((current) => ({ ...current, [part]: on }))
  }, [])

  const setChoice = useCallback((source: string, choice: TestinyFieldChoice) => {
    setChoices((current) => ({ ...current, [source]: choice }))
  }, [])

  const loadFolders = useCallback(async () => {
    if (selectedId === null || folders || foldersLoading) return
    setFoldersLoading(true)
    setError('')
    try {
      setFolders(await listTestinyFolders(projectId, { address: address.trim(), apiKey, testinyProjectId: selectedId }))
    } catch (err) {
      setError(describeError(err).message)
    } finally {
      setFoldersLoading(false)
    }
  }, [projectId, address, apiKey, selectedId, folders, foldersLoading])

  const setScope = useCallback(
    (next: TestinyScope) => {
      setScopeState(next)
      setError('')
      if (next === 'folders') void loadFolders()
    },
    [loadFolders],
  )

  const parsedIds = useMemo(() => parseTestinyCaseIds(idsText), [idsText])

  /**
   * BUG-452, WI-177: whether anything chosen after Connect differs from where it started (what to import, where it goes,
   * the Fields choices, creating fields, keeping IDs, what to bring over). The dialog's unsaved-changes guard reads it.
   */
  const dirty = useMemo(() => {
    if (stage === 'project') return false
    const fieldsChanged = plan !== null && plan.fields.some((field) => !sameChoice(choices[field.source] ?? field.choice, field.choice))
    return (
      scope !== 'whole' ||
      ticked.size > 0 ||
      idsText.trim() !== '' ||
      targetFolderId !== null ||
      wrapInFolder !== (connection?.target?.hasOtherCases === true) ||
      fieldsChanged ||
      !createFields ||
      !preserveIds ||
      includeChanged(include)
    )
  }, [stage, scope, ticked, idsText, targetFolderId, wrapInFolder, connection, plan, choices, createFields, preserveIds, include])

  /** The chosen folders without the ones a ticked ancestor already brings (D2: a folder brings its subtree). */
  const chosenFolderIds = useMemo(() => {
    if (!folders || ticked.size === 0) return []
    const parentOf = new Map(folders.map((f) => [f.id, f.parentId]))
    return [...ticked].filter((id) => {
      let parent = parentOf.get(id) ?? null
      const seen = new Set<number>()
      while (parent !== null && !seen.has(parent)) {
        if (ticked.has(parent)) return false
        seen.add(parent)
        parent = parentOf.get(parent) ?? null
      }
      return true
    })
  }, [folders, ticked])

  /** Starts the import; resolves to the job to follow, or null when it was refused (the error is shown). */
  const start = useCallback(async (): Promise<{ jobId: string; total: number } | null> => {
    if (selectedId === null) return null
    setBusy('starting')
    setError('')
    const chosen = connection?.projects.find((p) => p.id === selectedId)
    const body: TestinyStartBody = {
      address: address.trim(),
      apiKey,
      testinyProjectId: selectedId,
      ...(scope === 'folders' ? { selection: { folderIds: chosenFolderIds } } : {}),
      ...(scope === 'ids' ? { selection: { caseIds: parsedIds.ids } } : {}),
      targetFolderId,
      wrapInFolder,
    }
    const options = testinyImportOptions({ plan, choices, createFields, preserveIds, include })
    if (Object.keys(options).length > 0) body.options = options
    try {
      const started = await startTestinyImport(projectId, body)
      setApiKey('')
      const total = scope === 'whole' ? (chosen?.caseCount ?? 0) : scope === 'ids' ? parsedIds.ids.length : 0
      return { jobId: started.jobId, total }
    } catch (err) {
      const { message, code } = describeError(err)
      setError(message)
      if (code === 'TESTINY_AUTH_FAILED') {
        // The key needs typing again, so the form goes back to Connect.
        setApiKey('')
        setConnection(null)
      }
      return null
    } finally {
      setBusy(null)
    }
  }, [projectId, address, apiKey, selectedId, connection, scope, chosenFolderIds, parsedIds, targetFolderId, wrapInFolder, plan, choices, createFields, preserveIds, include, setConnection])

  return {
    address,
    setAddress,
    apiKey,
    setApiKey,
    project,
    setProject,
    projectAsked,
    connection,
    setConnection,
    selectedId,
    setSelectedId,
    filter,
    setFilter,
    stage,
    toCases,
    backToProject,
    scope,
    setScope,
    folders,
    foldersLoading,
    ticked,
    setTicked,
    folderFilter,
    setFolderFilter,
    idsText,
    setIdsText,
    parsedIds,
    chosenFolderIds,
    targetFolderId,
    setTargetFolderId,
    wrapInFolder,
    setWrapInFolder,
    plan,
    planLoading,
    loadPlan,
    choices,
    setChoice,
    createFields,
    setCreateFields,
    preserveIds,
    setPreserveIds,
    include,
    setIncluded,
    dirty,
    toFields,
    backToCases,
    toImport,
    backToFields,
    busy,
    error,
    setError,
    reset,
    clearKey,
    connect,
    start,
  }
}

export type TestinyImportState = ReturnType<typeof useTestinyImport>

function selectedProject(state: TestinyImportState) {
  return state.connection?.projects.find((project) => project.id === state.selectedId) ?? null
}

/** The step the bar shows: 1 Connect, 2 Choose project, 3 Choose cases, 4 Fields, 5 Import. */
function stepOf(state: TestinyImportState): number {
  if (state.busy === 'starting') return 5
  if (!state.connection) return 1
  return { project: 2, cases: 3, fields: 4, import: 5 }[state.stage]
}

/** N-BUG-57: a folder selection in words: the ticked folders and the subfolders they bring, apart. */
function chosenFolderWords(state: TestinyImportState): string {
  return folderSelectionWords(folderSelectionCount(state.folders, state.chosenFolderIds))
}

export const TESTINY_STEP_LABELS = ['Connect', 'Choose project', 'Choose cases', 'Fields', 'Import'] as const

export function TestinyImportSteps({ state, testlaneProjectName }: { state: TestinyImportState; testlaneProjectName: string }) {
  const { connection, filter } = state
  const step = stepOf(state)
  const projects = useMemo(() => {
    const sorted = [...(connection?.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name))
    const needle = filter.trim().toLowerCase()
    if (!needle) return sorted
    return sorted.filter((project) => `${project.name} ${project.key ?? ''}`.toLowerCase().includes(needle))
  }, [connection, filter])

  return (
    <>
      <div style={{ display: 'flex', gap: 8 }} aria-label="Import progress">
        {TESTINY_STEP_LABELS.map((label, index) => (
          <span
            key={label}
            style={{
              flex: 1,
              borderBottom: `3px solid ${step >= index + 1 ? 'var(--accent)' : 'var(--border)'}`,
              paddingBottom: 6,
              color: step >= index + 1 ? 'var(--text)' : 'var(--text3)',
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {index + 1}. {label}
          </span>
        ))}
      </div>

      {!connection ? (
        <form
          style={{ display: 'grid', gap: 2, maxWidth: 520 }}
          onSubmit={(event) => {
            event.preventDefault()
            if (state.address.trim() && state.apiKey && !state.busy) void state.connect()
          }}
        >
          <div className="form-field">
            <label htmlFor="testiny-address">Testiny address</label>
            <input
              id="testiny-address"
              type="url"
              value={state.address}
              onChange={(event) => state.setAddress(event.target.value)}
              placeholder="https://testiny.example.com"
              autoComplete="off"
              spellCheck={false}
              disabled={state.busy !== null}
            />
          </div>
          <div className="form-field">
            <label htmlFor="testiny-api-key">API key</label>
            <input
              id="testiny-api-key"
              type="password"
              value={state.apiKey}
              onChange={(event) => state.setApiKey(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={state.busy !== null}
            />
            <div style={{ color: 'var(--text3)', fontSize: 12, lineHeight: 1.45 }}>
              Create one in Testiny under Settings › API keys. A Viewer role is enough. Testlane uses it for this import
              only and doesn&apos;t keep it.
            </div>
          </div>
          {state.projectAsked ? (
            <div className="form-field">
              <label htmlFor="testiny-project">Testiny project key or ID</label>
              <input
                id="testiny-project"
                type="text"
                value={state.project}
                onChange={(event) => state.setProject(event.target.value)}
                placeholder="e.g. TRL or 37"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                disabled={state.busy !== null}
              />
              <div style={{ color: 'var(--text3)', fontSize: 12, lineHeight: 1.45 }}>
                Your key is limited to some projects. Find the key next to the project&apos;s name in Testiny.
              </div>
            </div>
          ) : null}
          {/* Enter in any field connects. */}
          <button type="submit" hidden aria-hidden tabIndex={-1} />
        </form>
      ) : state.stage === 'cases' ? (
        <ChooseCases state={state} testlaneProjectName={testlaneProjectName} />
      ) : state.stage === 'fields' ? (
        <FieldsStep state={state} />
      ) : state.stage === 'import' ? (
        <ImportStep state={state} testlaneProjectName={testlaneProjectName} />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: '1 1 auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, flexShrink: 0 }}>
            <i className="ti ti-plug-connected" style={{ color: 'var(--pass)' }} aria-hidden />
            <span role="status">
              Connected as <strong>{connection.testinyUser.email ?? 'an unnamed user'}</strong>
              {connection.organisation ? ` (${connection.organisation})` : ''}
            </span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text2)', flexShrink: 0 }}>
            Into <strong>{testlaneProjectName}</strong>.
            {connection.target?.hasOtherCases
              ? ' Cases whose Testiny ID is already a key in this project get a new key; the report lists them.'
              : ''}
          </div>
          {connection.projects.length > PROJECT_FILTER_FROM ? (
            <input
              type="search"
              value={filter}
              onChange={(event) => state.setFilter(event.target.value)}
              placeholder="Filter projects"
              aria-label="Filter Testiny projects"
              style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-s)', padding: '6px 8px', fontSize: 12, maxWidth: 320, flexShrink: 0 }}
            />
          ) : null}
          <div
            role="radiogroup"
            aria-label="Testiny projects"
            style={{ overflow: 'auto', flex: '1 1 auto', minHeight: 120, border: '1px solid var(--border)', borderRadius: 8 }}
          >
            {connection.projects.length === 0 ? (
              <div style={{ padding: '12px 14px', fontSize: 12, color: 'var(--text3)' }}>
                This API key can&apos;t see any Testiny project.
              </div>
            ) : projects.length === 0 ? (
              <div style={{ padding: '12px 14px', fontSize: 12, color: 'var(--text3)' }}>No project matches the filter.</div>
            ) : (
              projects.map((project) => (
                <label
                  key={project.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 14px',
                    borderBottom: '1px solid var(--border)',
                    fontSize: 12,
                    cursor: 'pointer',
                    background: state.selectedId === project.id ? 'var(--accent-lt)' : undefined,
                  }}
                >
                  <input
                    type="radio"
                    name="testiny-project"
                    checked={state.selectedId === project.id}
                    onChange={() => state.setSelectedId(project.id)}
                    disabled={state.busy !== null}
                  />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <strong>{project.name}</strong>
                    {project.key ? <span style={{ color: 'var(--text3)' }}> · {project.key}</span> : null}
                  </span>
                  <span style={{ color: 'var(--text2)', whiteSpace: 'nowrap' }}>
                    {project.caseCount === null
                      ? 'Count unavailable'
                      : `${project.caseCount.toLocaleString()} ${project.caseCount === 1 ? 'case' : 'cases'}`}
                  </span>
                </label>
              ))
            )}
          </div>
        </div>
      )}

      {state.error ? <div role="alert" style={{ color: 'var(--fail)', fontSize: 12 }}>{state.error}</div> : null}
    </>
  )
}

const radioRow: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }

/** WI-175, WI-176: what to import from the chosen Testiny project, and where its folders go. */
function ChooseCases({ state, testlaneProjectName }: { state: TestinyImportState; testlaneProjectName: string }) {
  const project = selectedProject(state)
  const disabled = state.busy !== null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, flex: '1 1 auto' }}>
      <div style={{ fontSize: 12, color: 'var(--text2)', flexShrink: 0 }}>
        From <strong>{project?.name ?? 'the Testiny project'}</strong> into <strong>{testlaneProjectName}</strong>.
        {state.connection?.target?.hasOtherCases
          ? ' Cases whose Testiny ID is already a key in this project get a new key; the report lists them.'
          : ''}
      </div>
      <div role="radiogroup" aria-label="What to import" style={{ display: 'grid', gap: 6, flexShrink: 0 }}>
        <label style={radioRow}>
          <input type="radio" name="testiny-scope" checked={state.scope === 'whole'} onChange={() => state.setScope('whole')} disabled={disabled} />
          <span>
            <strong>Whole project</strong>
            {project?.caseCount != null ? (
              <span style={{ color: 'var(--text2)' }}>
                {' '}· {project.caseCount.toLocaleString()} {project.caseCount === 1 ? 'case' : 'cases'}
              </span>
            ) : null}
          </span>
        </label>
        <label style={radioRow}>
          <input type="radio" name="testiny-scope" checked={state.scope === 'folders'} onChange={() => state.setScope('folders')} disabled={disabled} />
          <strong>Choose folders</strong>
        </label>
        <label style={radioRow}>
          <input type="radio" name="testiny-scope" checked={state.scope === 'ids'} onChange={() => state.setScope('ids')} disabled={disabled} />
          <strong>Case IDs</strong>
        </label>
      </div>

      {state.scope === 'folders' ? <FolderChooser state={state} /> : null}
      {state.scope === 'ids' ? <CaseIdsBox state={state} /> : null}

      <WhereControls state={state} />
    </div>
  )
}

interface FolderRowData {
  id: number
  title: string
  depth: number
  path: string
}

/** One row of the folder tree; memoised so a tick re-renders only the rows whose state changed. */
const FolderRow = memo(function FolderRow({
  row,
  checked,
  locked,
  showPath,
  disabled,
  onToggle,
}: {
  row: FolderRowData
  checked: boolean
  locked: boolean
  showPath: boolean
  disabled: boolean
  onToggle: (id: number) => void
}) {
  return (
    <label
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '5px 12px',
        paddingLeft: showPath ? 12 : 12 + row.depth * 18,
        fontSize: 12,
        borderBottom: '1px solid var(--border)',
        cursor: locked || disabled ? 'default' : 'pointer',
        color: locked ? 'var(--text2)' : undefined,
      }}
    >
      <input type="checkbox" checked={checked} disabled={locked || disabled} onChange={() => onToggle(row.id)} />
      <i className="ti ti-folder" aria-hidden style={{ color: 'var(--text3)' }} />
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {showPath ? row.path : row.title}
      </span>
    </label>
  )
})

function FolderChooser({ state }: { state: TestinyImportState }) {
  const { folders, ticked, setTicked, folderFilter } = state
  // Depth-first, siblings by title; each row knows its path for the filter.
  const { rows, ancestors } = useMemo(() => {
    const list = folders ?? []
    const children = new Map<number | null, TestinyFolder[]>()
    for (const f of list) children.set(f.parentId, [...(children.get(f.parentId) ?? []), f])
    for (const siblings of children.values()) siblings.sort((a, b) => a.title.localeCompare(b.title) || a.id - b.id)
    const out: FolderRowData[] = []
    const up = new Map<number, number[]>()
    const seen = new Set<number>()
    const walk = (parent: number | null, depth: number, path: string, chain: number[]) => {
      for (const f of children.get(parent) ?? []) {
        if (seen.has(f.id)) continue
        seen.add(f.id)
        const fullPath = path ? `${path} / ${f.title}` : f.title
        out.push({ id: f.id, title: f.title, depth, path: fullPath })
        up.set(f.id, chain)
        walk(f.id, depth + 1, fullPath, [...chain, f.id])
      }
    }
    walk(null, 0, '', [])
    return { rows: out, ancestors: up }
  }, [folders])

  const onToggle = useCallback(
    (id: number) => {
      setTicked((prev) => {
        const next = new Set(prev)
        if (next.has(id)) {
          next.delete(id)
          return next
        }
        // A ticked folder brings its subfolders: their own ticks are folded into it.
        for (const other of prev) if (ancestors.get(other)?.includes(id)) next.delete(other)
        next.add(id)
        return next
      })
    },
    [setTicked, ancestors],
  )

  if (state.foldersLoading) return <div style={{ fontSize: 12, color: 'var(--text3)' }}>Reading the Testiny project&apos;s folders…</div>
  if (!folders) return null
  if (folders.length === 0) return <div style={{ fontSize: 12, color: 'var(--text3)' }}>This Testiny project has no folders.</div>

  const needle = folderFilter.trim().toLowerCase()
  const shown = needle ? rows.filter((row) => row.path.toLowerCase().includes(needle)) : rows
  const disabled = state.busy !== null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0, flex: '1 1 auto' }}>
      {folders.length > FOLDER_FILTER_FROM ? (
        <input
          type="search"
          value={folderFilter}
          onChange={(event) => state.setFolderFilter(event.target.value)}
          placeholder="Filter folders"
          aria-label="Filter Testiny folders"
          style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-s)', padding: '6px 8px', fontSize: 12, maxWidth: 320, flexShrink: 0 }}
        />
      ) : null}
      <div
        role="group"
        aria-label="Testiny folders"
        style={{ overflow: 'auto', flex: '1 1 auto', minHeight: 120, maxHeight: 320, border: '1px solid var(--border)', borderRadius: 8 }}
      >
        {shown.length === 0 ? (
          <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--text3)' }}>No folder matches the filter.</div>
        ) : (
          shown.map((row) => {
            const locked = (ancestors.get(row.id) ?? []).some((id) => ticked.has(id))
            return (
              <FolderRow
                key={row.id}
                row={row}
                checked={locked || ticked.has(row.id)}
                locked={locked}
                showPath={needle !== ''}
                disabled={disabled}
                onToggle={onToggle}
              />
            )
          })
        )}
      </div>
    </div>
  )
}

function CaseIdsBox({ state }: { state: TestinyImportState }) {
  const { ids, invalid } = state.parsedIds
  return (
    <div className="form-field" style={{ flexShrink: 0 }}>
      <label htmlFor="testiny-case-ids">Testiny case IDs</label>
      <textarea
        id="testiny-case-ids"
        value={state.idsText}
        onChange={(event) => state.setIdsText(event.target.value)}
        placeholder="e.g. 12, TC-13, 14"
        rows={4}
        spellCheck={false}
        disabled={state.busy !== null}
        style={{ fontFamily: 'var(--mono, monospace)', fontSize: 12 }}
      />
      <div style={{ fontSize: 12, color: 'var(--text2)' }} aria-live="polite">
        {ids.length.toLocaleString()} valid {ids.length === 1 ? 'ID' : 'IDs'}
        {ids.length > MAX_CASE_IDS ? ` (at most ${MAX_CASE_IDS.toLocaleString()} at a time)` : ''}. Numbers or TC-numbers,
        separated by commas, spaces or new lines.
      </div>
      {invalid.length > 0 ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--fail)' }}>
          Not a case ID: {invalid.slice(0, 20).join(', ')}
          {invalid.length > 20 ? ` and ${invalid.length - 20} more` : ''}
        </div>
      ) : null}
    </div>
  )
}

/** The Testlane project's folders with their paths ("Sign-in / Passwords"), depth-first. */
function useTargetFolderPaths(): Array<{ id: string; path: string }> {
  const { activeProject, activeFolders } = useFresh()
  return useMemo(() => {
    const own = activeFolders.filter((f) => f.projectId === activeProject.id)
    const index = buildFolderIndex(own)
    const out: Array<{ id: string; path: string }> = []
    const walk = (parent: string | null, path: string) => {
      for (const folder of index.childrenOf(parent)) {
        const full = path ? `${path} / ${folder.name}` : folder.name
        out.push({ id: folder.id, path: full })
        walk(folder.id, full)
      }
    }
    walk(null, '')
    return out
  }, [activeFolders, activeProject.id])
}

/** WI-176 (D3): the project root or one of its folders, and the optional "<Testiny project> (Testiny)" folder. */
function WhereControls({ state }: { state: TestinyImportState }) {
  const options = useTargetFolderPaths()
  const project = selectedProject(state)
  const disabled = state.busy !== null
  return (
    <div style={{ display: 'grid', gap: 6, flexShrink: 0, borderTop: '1px solid var(--border)', paddingTop: 10 }} aria-label="Where the folders go">
      <div className="form-field" style={{ maxWidth: 520, margin: 0 }}>
        <label htmlFor="testiny-target-folder">Put the folders in</label>
        <select
          id="testiny-target-folder"
          value={state.targetFolderId ?? ''}
          onChange={(event) => state.setTargetFolderId(event.target.value || null)}
          disabled={disabled}
        >
          <option value="">The project root</option>
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.path}
            </option>
          ))}
        </select>
      </div>
      <label style={radioRow}>
        <input type="checkbox" checked={state.wrapInFolder} onChange={(event) => state.setWrapInFolder(event.target.checked)} disabled={disabled} />
        <span>
          Inside a new folder named &ldquo;{project?.name ?? 'Testiny project'} (Testiny)&rdquo;
        </span>
      </label>
    </div>
  )
}

/** WI-177 (D1): one Testiny field: its name and type, then Create (name editable), Use existing or Skip. */
const FieldRow = memo(function FieldRow({
  field,
  choice,
  testlaneFields,
  taken,
  createFields,
  disabled,
  onChoose,
}: {
  field: TestinyPlannedField
  choice: TestinyFieldChoice
  testlaneFields: TestinyTestlaneField[]
  /** Testlane fields another row already writes into (the start refuses two sources in one field). */
  taken: ReadonlySet<string>
  createFields: boolean
  disabled: boolean
  onChoose: (source: string, choice: TestinyFieldChoice) => void
}) {
  const fits = testlaneFields.filter((testlane) => testlaneFieldFits(field, testlane) && !taken.has(testlane.id) && testlane.name.trim().toLowerCase() !== TESTINY_ID_FIELD)
  const createName = choice.action === 'create' ? (choice.name ?? field.testlaneName) : field.testlaneName
  const value = choice.action === 'existing' ? `existing:${choice.testlaneFieldId}` : choice.action
  const off = choice.action === 'create' && !createFields
  const cell: CSSProperties = { padding: '6px 10px', borderBottom: '1px solid var(--border)', verticalAlign: 'middle' }
  return (
    <tr style={{ color: off ? 'var(--text3)' : undefined }}>
      <td style={cell}>
        <strong style={{ fontWeight: 600 }}>{field.testinyName}</strong>
        <div style={{ color: 'var(--text3)', fontSize: 11 }}>{field.testinyType}</div>
      </td>
      <td style={{ ...cell, width: '58%' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select
            aria-label={`What ${field.testinyName} becomes in Testlane`}
            value={value}
            disabled={disabled}
            onChange={(event) => {
              const next = event.target.value
              if (next === 'skip') onChoose(field.source, { action: 'skip' })
              else if (next === 'create') onChoose(field.source, { action: 'create', name: createName })
              else onChoose(field.source, { action: 'existing', testlaneFieldId: next.slice('existing:'.length) })
            }}
            style={{ maxWidth: 260 }}
          >
            <option value="create">Create &ldquo;{createName}&rdquo;</option>
            {fits.map((testlane) => (
              <option key={testlane.id} value={`existing:${testlane.id}`}>
                Use existing: {testlane.name}
                {testlane.onProject ? '' : ' (organisation field)'}
              </option>
            ))}
            <option value="skip">Skip</option>
          </select>
          {choice.action === 'create' && createFields ? (
            <input
              type="text"
              aria-label={`Name of the new field for ${field.testinyName}`}
              value={choice.name ?? field.testlaneName}
              maxLength={255}
              disabled={disabled}
              onChange={(event) => onChoose(field.source, { action: 'create', name: event.target.value })}
              style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-s)', padding: '4px 6px', fontSize: 12, minWidth: 140, flex: '1 1 140px' }}
            />
          ) : null}
          {off ? <span style={{ fontSize: 11 }}>Skipped: creating fields is off</span> : null}
        </div>
      </td>
    </tr>
  )
})

/** WI-177 (D1): one row per Testiny field, and the switch for creating fields Testlane doesn't have. */
function FieldsStep({ state }: { state: TestinyImportState }) {
  const disabled = state.busy !== null
  if (state.planLoading) {
    return (
      <div role="status" style={{ fontSize: 12, color: 'var(--text2)' }}>
        Reading Testiny&apos;s fields…
      </div>
    )
  }
  if (!state.plan) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
        <span style={{ color: 'var(--text2)' }}>Testiny&apos;s fields couldn&apos;t be read.</span>
        <button type="button" className="btn" onClick={() => void state.loadPlan()} disabled={disabled}>
          Try again
        </button>
      </div>
    )
  }
  const { plan } = state
  return <FieldsTable state={state} plan={plan} disabled={disabled} />
}

function FieldsTable({ state, plan, disabled }: { state: TestinyImportState; plan: TestinyFieldPlan; disabled: boolean }) {
  // Which row writes into each existing field, so the other rows don't offer it.
  const takenBy = useMemo(() => {
    const out = new Map<string, string>()
    for (const field of plan.fields) {
      const choice = state.choices[field.source] ?? field.choice
      if (choice.action === 'existing') out.set(choice.testlaneFieldId, field.source)
    }
    return out
  }, [plan, state.choices])
  const takenFor = useCallback(
    (source: string) => new Set([...takenBy].filter(([, by]) => by !== source).map(([id]) => id)),
    [takenBy],
  )
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: '1 1 auto' }}>
      <div style={{ fontSize: 12, color: 'var(--text2)', flexShrink: 0 }}>
        Choose what each Testiny field becomes in Testlane. Fields Testlane already has are used as they are.
      </div>
      <label style={{ ...radioRow, flexShrink: 0 }}>
        <input type="checkbox" checked={state.createFields} onChange={(event) => state.setCreateFields(event.target.checked)} disabled={disabled} />
        <span>Create fields Testlane doesn&apos;t have</span>
      </label>
      <div style={{ overflow: 'auto', flex: '1 1 auto', minHeight: 120, border: '1px solid var(--border)', borderRadius: 8 }}>
        {plan.fields.length === 0 ? (
          <div style={{ padding: '12px 14px', fontSize: 12, color: 'var(--text3)' }}>This Testiny project has no fields to import.</div>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }} aria-label="Testiny fields">
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--text2)', position: 'sticky', top: 0, background: 'var(--surface)' }}>
                <th style={{ padding: '6px 10px', borderBottom: '1px solid var(--border)', fontWeight: 600 }}>Testiny field</th>
                <th style={{ padding: '6px 10px', borderBottom: '1px solid var(--border)', fontWeight: 600 }}>In Testlane</th>
              </tr>
            </thead>
            <tbody>
              {plan.fields.map((field) => (
                <FieldRow
                  key={field.source}
                  field={field}
                  choice={state.choices[field.source] ?? field.choice}
                  testlaneFields={plan.testlaneFields}
                  taken={takenFor(field.source)}
                  createFields={state.createFields}
                  disabled={disabled}
                  onChoose={state.setChoice}
                />
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

/** WI-177 (D2, D4): what the import will do, and whether cases keep their Testiny IDs as keys. */
function ImportStep({ state, testlaneProjectName }: { state: TestinyImportState; testlaneProjectName: string }) {
  const paths = useTargetFolderPaths()
  const project = selectedProject(state)
  const disabled = state.busy !== null
  const fields = testinyFieldCounts(state)
  const target = state.targetFolderId ? (paths.find((p) => p.id === state.targetFolderId)?.path ?? 'the chosen folder') : 'the project root'
  const cases =
    state.scope === 'folders'
      ? `the cases in ${chosenFolderWords(state)}`
      : state.scope === 'ids'
        ? `${state.parsedIds.ids.length.toLocaleString()} ${state.parsedIds.ids.length === 1 ? 'case' : 'cases'} by ID`
        : project?.caseCount != null
          ? `all ${project.caseCount.toLocaleString()} ${project.caseCount === 1 ? 'case' : 'cases'}`
          : 'every case'
  const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`
  const included = TESTINY_INCLUDE_LABELS.filter(({ part }) => state.include[part]).map(({ label }) => label)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, flex: '1 1 auto' }}>
      <div style={{ fontSize: 12, color: 'var(--text2)' }}>
        From <strong>{project?.name ?? 'the Testiny project'}</strong> into <strong>{testlaneProjectName}</strong>.
      </div>
      <ul aria-label="What the import will do" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4, fontSize: 12 }}>
        <li>Cases: {cases}</li>
        <li>
          Folders: in {target}
          {state.wrapInFolder ? `, inside "${project?.name ?? 'Testiny project'} (Testiny)"` : ''}
        </li>
        <li>
          Fields: {plural(fields.created, 'field created', 'fields created')}, {plural(fields.mapped, 'mapped to an existing field', 'mapped to existing fields')},{' '}
          {plural(fields.skipped, 'skipped', 'skipped')}
        </li>
        <li>Also bringing: {included.length > 0 ? included.join(', ') : 'nothing else (cases and fields only)'}</li>
        {!state.preserveIds && !state.createFields && state.plan && state.plan.hasTestinyIdField === false ? (
          <li style={{ color: 'var(--block-text)' }}>
            Testiny IDs won&apos;t be kept anywhere: cases get this project&apos;s next keys, and with creating fields off
            there&apos;s no Testiny ID field to hold them.
          </li>
        ) : null}
      </ul>
      <fieldset aria-label="What to bring over" style={{ border: 0, margin: 0, padding: 0, display: 'grid', gap: 6 }}>
        <legend style={{ fontSize: 12, fontWeight: 600, marginBottom: 4, padding: 0 }}>What to bring over</legend>
        {TESTINY_INCLUDE_LABELS.map(({ part, label, detail }) => (
          <label key={part} style={{ ...radioRow, alignItems: 'flex-start' }}>
            <input
              type="checkbox"
              checked={state.include[part]}
              onChange={(event) => state.setIncluded(part, event.target.checked)}
              disabled={disabled}
              style={{ marginTop: 2 }}
            />
            <span>
              {label}
              <span style={{ color: 'var(--text3)' }}> · {detail}</span>
            </span>
          </label>
        ))}
        <div style={{ color: 'var(--text3)', fontSize: 12 }}>Cases, their folders and their fields always come across.</div>
      </fieldset>
      <label style={{ ...radioRow, alignItems: 'flex-start' }}>
        <input type="checkbox" checked={state.preserveIds} onChange={(event) => state.setPreserveIds(event.target.checked)} disabled={disabled} style={{ marginTop: 2 }} />
        <span>
          Keep Testiny&apos;s IDs as test case keys (TC-&lt;id&gt;)
          <div style={{ color: 'var(--text3)', marginTop: 2 }}>
            Off: each case gets this project&apos;s next key; its Testiny ID is kept in the Testiny ID field.
          </div>
        </span>
      </label>
    </div>
  )
}

/** The Import button's words: the whole project's count, the folders chosen, or the valid IDs typed. */
function importLabel(state: TestinyImportState): string {
  const project = selectedProject(state)
  if (state.scope === 'folders') return `Import from ${chosenFolderWords(state)}`
  if (state.scope === 'ids') {
    const n = state.parsedIds.ids.length
    return `Import ${n.toLocaleString()} test ${n === 1 ? 'case' : 'cases'}`
  }
  return project?.caseCount != null
    ? `Import ${project.caseCount.toLocaleString()} test ${project.caseCount === 1 ? 'case' : 'cases'}`
    : 'Import test cases'
}

function canStart(state: TestinyImportState): boolean {
  if (state.scope === 'folders') return state.chosenFolderIds.length > 0
  if (state.scope === 'ids') return state.parsedIds.ids.length > 0 && state.parsedIds.ids.length <= MAX_CASE_IDS && state.parsedIds.invalid.length === 0
  return true
}

export function TestinyImportFooter({
  state,
  canImport,
  onCancel,
  onStarted,
}: {
  state: TestinyImportState
  canImport: boolean
  onCancel: () => void
  onStarted: (job: { jobId: string; total: number }) => void
}) {
  if (!state.connection) {
    return (
      <>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button
          type="button"
          className="btn btn-p"
          disabled={!state.address.trim() || !state.apiKey || state.busy !== null}
          onClick={() => void state.connect()}
        >
          {state.busy === 'connecting' ? 'Connecting…' : 'Connect'}
        </button>
      </>
    )
  }
  const project = selectedProject(state)
  if (state.stage === 'project') {
    return (
      <>
        <button
          type="button"
          className="btn"
          disabled={state.busy !== null}
          onClick={() => {
            state.setConnection(null)
            state.setSelectedId(null)
            state.setError('')
          }}
        >
          Back
        </button>
        <button type="button" className="btn btn-p" disabled={!project || state.busy !== null} onClick={state.toCases}>
          Next
        </button>
      </>
    )
  }
  if (state.stage === 'cases') {
    return (
      <>
        <button type="button" className="btn" disabled={state.busy !== null} onClick={state.backToProject}>
          Back
        </button>
        <button type="button" className="btn btn-p" disabled={!project || !canStart(state) || state.busy !== null} onClick={state.toFields}>
          Next
        </button>
      </>
    )
  }
  if (state.stage === 'fields') {
    return (
      <>
        <button type="button" className="btn" disabled={state.busy !== null} onClick={state.backToCases}>
          Back
        </button>
        <button type="button" className="btn btn-p" disabled={!state.plan || state.planLoading || state.busy !== null} onClick={state.toImport}>
          Next
        </button>
      </>
    )
  }
  return (
    <>
      <button type="button" className="btn" disabled={state.busy !== null} onClick={state.backToFields}>
        Back
      </button>
      <button
        type="button"
        className="btn btn-p"
        disabled={!canImport || !project || !canStart(state) || !state.plan || state.busy !== null}
        onClick={async () => {
          const started = await state.start()
          if (started) onStarted(started)
        }}
      >
        {state.busy === 'starting' ? 'Starting…' : importLabel(state)}
      </button>
    </>
  )
}
