'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useConfirmUnsaved, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import {
  createJiraDefect,
  createJiraRequirement,
  fetchProjectJiraIssueTypes,
  fetchProjectJiraProjects,
  fetchProjectJiraSearch,
  fetchProjectJiraStatus,
  linkJiraDefect,
  linkJiraRequirement,
  type ProjectJiraStatus,
} from '@/lib/testlane/jira-client'
import type { RealRequirement } from '@/lib/testlane/requirement-client'
import type { RealDefect } from '@/lib/testlane/defect-client'
import {
  defaultIssueTypeId,
  isJiraCreateDraftDirty,
  JIRA_LINK_CREATE_GUARD_ID,
  jiraCreateBaseline,
  jiraCreateDescription,
  testlaneAbsoluteUrl,
  type JiraCreateCaseContext,
} from './jira-create-draft'
import { jiraTypeIconMeta } from '../../lib/jira-display'

type ItemType = 'requirements' | 'defects'

/** Case-scoped link/create (Requirements tab). */
interface CaseContext {
  caseId: string
  caseKey?: string
  title: string
  backLink?: string
  /** SN-06: the saved case's steps (`jiraStepsText`), for "Add test steps to description". */
  stepsText?: string
}

/** Run-scoped link/create (run Defects tab). */
interface RunContext {
  testRunId: string
  testCaseId: string
  /** SN-06: the run case's snapshot key and title, and its path, for the Create prefill only (never sent). */
  caseRef?: string
  title?: string
  backLink?: string
  /** SN-06: the run snapshot's steps (`jiraStepsText`), for "Add test steps to description". */
  stepsText?: string
}

/**
 * Shared Jira link/create panel.
 *
 * Prop shape for scope:
 * - `caseContext` — tie a requirement to a test case
 * - `runContext` — tie a defect to a run-case execution
 * - omit both — project-level standalone create/link (top-level Defects/Requirements pages)
 */
export function JiraLinkCreatePanel({
  projectId,
  itemType,
  caseContext,
  runContext,
  onLinked,
}: {
  projectId: string
  itemType: ItemType
  caseContext?: CaseContext
  runContext?: RunContext
  onLinked: (result: {
    requirementId?: string
    defectId?: string
    requirement?: RealRequirement
    defect?: RealDefect
  }) => void
}) {
  const [status, setStatus] = useState<ProjectJiraStatus | null>(null)
  const [statusLoaded, setStatusLoaded] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [projects, setProjects] = useState<Array<{ key: string; name: string }>>([])
  const [jiraProjectKey, setJiraProjectKey] = useState('')
  const [searchTerm, setSearchTerm] = useState('')
  const [searchResults, setSearchResults] = useState<
    Array<{ key: string; summary: string; status: string; browseUrl: string; issueType?: string; issueTypeLevel?: number }>
  >([])
  // BUG-385: the chosen issue type's id, from the Jira project's own standard types (loaded when Create opens).
  const [issueType, setIssueType] = useState('')
  const [issueTypes, setIssueTypes] = useState<Array<{ id: string; name: string }>>([])
  // BUG-393: idle until a load starts, so "Loading…" shows only while a request is in flight.
  const [typesLoad, setTypesLoad] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  // BUG-392: the types load's own error, under the Issue type field; a later load clears it.
  const [typesError, setTypesError] = useState<string | null>(null)
  const [defaultTypeId, setDefaultTypeId] = useState('')
  const defaultTypeIdRef = useRef('')
  const [summary, setSummary] = useState('')
  const [description, setDescription] = useState('')
  const [moreFieldsOpen, setMoreFieldsOpen] = useState(false)
  const [extraLabels, setExtraLabels] = useState('')
  const [dueDate, setDueDate] = useState('')
  // SN-06: "Add test steps to description", applied on Create; part of the draft (WI-147).
  const [addSteps, setAddSteps] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())

  const enabled =
    itemType === 'requirements' ? status?.enabledForRequirements : status?.enabledForDefects
  const itemLabel = itemType === 'requirements' ? 'requirements' : 'defects'
  const jiraReady = Boolean(status?.configured && enabled)
  const panelOpen = linkOpen || createOpen

  // WI-147: the Create form's draft against what it opened with. The Jira project isn't part of it.
  // Its type is the current Jira project's default, so loading the types or a project change never dirties it.
  // SN-06: the back link as an absolute link Jira can open, on the address the person is using.
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  // From a case; else from a run case that carries its key and title (a bare runContext keeps the empty form).
  const source: JiraCreateCaseContext | undefined = caseContext
    ? caseContext
    : runContext?.caseRef && runContext.title
      ? {
          caseId: runContext.testCaseId,
          caseKey: runContext.caseRef,
          title: runContext.title,
          backLink: runContext.backLink,
          backLinkLabel: 'Testlane test run case',
          stepsText: runContext.stepsText,
        }
      : undefined
  const prefill = source
    ? { ...source, backLink: source.backLink ? testlaneAbsoluteUrl(source.backLink, origin) : undefined }
    : undefined
  const baseline = jiraCreateBaseline(itemType, prefill, defaultTypeId)
  const baselineRef = useRef(baseline)
  useEffect(() => {
    baselineRef.current = baseline
  })
  const createDirty =
    createOpen && isJiraCreateDraftDirty({ issueType, summary, description, extraLabels, dueDate, addSteps }, baseline)
  const stepsText = prefill?.stepsText ?? ''
  useUnsavedGuard({ id: JIRA_LINK_CREATE_GUARD_ID, label: 'the new Jira issue', dirty: createDirty })
  const confirmUnsaved = useConfirmUnsaved()

  const resetCreateDraft = useCallback(() => {
    const b = baselineRef.current
    setIssueType(b.issueType)
    setSummary(b.summary)
    setDescription(b.description)
    setExtraLabels(b.extraLabels)
    setDueDate(b.dueDate)
    setAddSteps(b.addSteps)
  }, [])
  // A Cancel while Create is in flight closes the form but leaves the draft to the request.
  const closeCreate = useCallback(() => {
    if (!busy) resetCreateDraft()
    setCreateOpen(false)
  }, [busy, resetCreateDraft])
  const guardedCloseCreate = useGuardedClose(closeCreate, JIRA_LINK_CREATE_GUARD_ID)

  function toggleLink() {
    const go = () => {
      if (createOpen) closeCreate()
      setLinkOpen((v) => !v)
    }
    if (confirmUnsaved(go, { scopeId: JIRA_LINK_CREATE_GUARD_ID })) go()
  }

  function toggleCreate() {
    if (createOpen) {
      guardedCloseCreate()
      return
    }
    setCreateOpen(true)
    setLinkOpen(false)
  }

  useEffect(() => {
    let cancelled = false
    setStatusLoaded(false)
    void fetchProjectJiraStatus(projectId)
      .then((s) => {
        if (!cancelled) {
          setStatus(s)
          setStatusLoaded(true)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(null)
          setStatusLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  // BUG-396: once per opening of the panel (Link or Create), not again on a Jira project change or a view switch.
  useEffect(() => {
    if (!panelOpen) return
    if (!jiraReady) return
    let cancelled = false
    void fetchProjectJiraProjects(projectId, itemType)
      .then((rows) => {
        if (cancelled) return
        setProjects(rows)
        if (rows[0]) setJiraProjectKey((k) => k || rows[0].key)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load Jira projects')
      })
    return () => {
      cancelled = true
    }
  }, [projectId, itemType, panelOpen, jiraReady])

  useEffect(() => {
    if (!linkOpen || !jiraProjectKey || !jiraReady) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void fetchProjectJiraSearch(projectId, itemType, jiraProjectKey, searchTerm)
        .then((issues) => {
          if (!cancelled) setSearchResults(issues)
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Jira search failed')
          }
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, itemType, linkOpen, jiraProjectKey, searchTerm, jiraReady])

  // BUG-385: the Jira project's own issue types, loaded when Create opens and whenever the Jira project changes (not
  // for the Link view). A stale answer for an earlier project is dropped.
  useEffect(() => {
    if (!createOpen || !jiraReady || !jiraProjectKey) return
    let cancelled = false
    setTypesLoad('loading')
    setTypesError(null)
    void fetchProjectJiraIssueTypes(projectId, itemType, jiraProjectKey)
      .then((types) => {
        if (cancelled) return
        const nextDefault = defaultIssueTypeId(itemType, types)
        const previousDefault = defaultTypeIdRef.current
        defaultTypeIdRef.current = nextDefault
        setIssueTypes(types)
        setDefaultTypeId(nextDefault)
        setTypesLoad('ready')
        // A type the person picked stays if this project has the same id; an untouched form takes the new default.
        setIssueType((current) =>
          current && current !== previousDefault && types.some((t) => t.id === current) ? current : nextDefault,
        )
      })
      .catch((err) => {
        if (cancelled) return
        setIssueTypes([])
        setTypesLoad('failed')
        setTypesError(err instanceof Error ? err.message : 'Could not load Jira issue types')
      })
    return () => {
      cancelled = true
    }
  }, [projectId, itemType, createOpen, jiraReady, jiraProjectKey])

  // Each open starts from the baseline (the case prefill, if any). Keyed on opening only: a host that
  // builds caseContext inline would otherwise overwrite typed text on every re-render (WI-147).
  useEffect(() => {
    if (createOpen) resetCreateDraft()
  }, [createOpen, resetCreateDraft])

  useEffect(() => {
    setSelectedKeys(new Set())
  }, [searchTerm, jiraProjectKey])

  useEffect(() => {
    if (!linkOpen) setSelectedKeys(new Set())
  }, [linkOpen])

  async function linkOneIssue(issueKey: string) {
    if (itemType === 'requirements') {
      const linked = await linkJiraRequirement(projectId, issueKey, caseContext?.caseId)
      onLinked({ requirementId: linked.requirementId, requirement: linked.requirement })
      return
    }
    const linked = await linkJiraDefect(
      projectId,
      issueKey,
      runContext
        ? { testRunId: runContext.testRunId, testCaseId: runContext.testCaseId }
        : undefined,
    )
    onLinked({ defectId: linked.defectId, defect: linked.defect })
  }

  async function handleLinkSelected() {
    setBusy(true)
    setError(null)
    const failures: string[] = []
    // BUG-390: the server's reasons (a 409 while a job holds the case, a 403, …), each distinct one once.
    const reasons: string[] = []
    for (const issueKey of selectedKeys) {
      try {
        await linkOneIssue(issueKey)
      } catch (err) {
        failures.push(issueKey)
        const reason = err instanceof Error ? err.message.trim() : ''
        if (reason && !reasons.includes(reason)) reasons.push(reason)
      }
    }
    setBusy(false)
    if (failures.length > 0) {
      setError([`Failed to link: ${failures.join(', ')}.`, ...reasons].join(' '))
      setSelectedKeys(new Set(failures))
    } else {
      setLinkOpen(false)
      setSelectedKeys(new Set())
    }
  }

  function extraCreateFields() {
    const labels = extraLabels
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10)
    return {
      ...(labels.length ? { labels } : {}),
      ...(dueDate.trim() ? { dueDate: dueDate.trim() } : {}),
    }
  }

  async function handleCreate() {
    const issueTypeName = issueTypes.find((t) => t.id === issueType)?.name ?? ''
    setBusy(true)
    setError(null)
    try {
      if (itemType === 'requirements') {
        const created = await createJiraRequirement(projectId, {
          caseId: caseContext?.caseId,
          jiraProjectKey,
          issueType: issueTypeName,
          issueTypeId: issueType,
          summary,
          description: jiraCreateDescription({ description, addSteps, stepsText }),
          ...extraCreateFields(),
        })
        resetCreateDraft()
        setCreateOpen(false)
        onLinked({ requirementId: created.requirementId, requirement: created.requirement })
        return
      }
      const created = await createJiraDefect(projectId, {
        testRunId: runContext?.testRunId,
        testCaseId: runContext?.testCaseId,
        jiraProjectKey,
        issueType: issueTypeName,
        issueTypeId: issueType,
        summary,
        description: jiraCreateDescription({ description, addSteps, stepsText }),
        ...extraCreateFields(),
      })
      resetCreateDraft()
      setCreateOpen(false)
      onLinked({ defectId: created.defectId, defect: created.defect })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setBusy(false)
    }
  }

  // BUG-393: with no Jira project chosen nothing loads, so the field reads idle whatever the last load left.
  const typesShown = jiraProjectKey ? typesLoad : 'idle'

  const browseUrl = browseJiraProjectUrl(status?.jiraSiteUrl, jiraProjectKey, status?.mockMode)

  if (!statusLoaded) {
    return (
      <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>Checking Jira…</div>
    )
  }

  if (!jiraReady) {
    return (
      <div
        style={{
          border: '1px solid var(--border)',
          borderRadius: 6,
          padding: 10,
          background: 'var(--surface2)',
          marginBottom: 8,
        }}
      >
        <div style={{ fontSize: 12, marginBottom: 6 }}>
          Jira isn&apos;t configured for this project&apos;s {itemLabel}. Create and link are
          disabled until an admin enables them.
        </div>
        <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>
          Go to{' '}
          <Link href="/admin/integrations" style={{ textDecoration: 'underline' }}>
            Admin → Integrations
          </Link>{' '}
          to connect Jira and scope this project.
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="btn" style={{ fontSize: 12 }} disabled>
            <i className="ti ti-link" style={{ fontSize: 11 }} /> Link Jira issue
          </button>
          <button type="button" className="btn" style={{ fontSize: 12 }} disabled>
            <i className="ti ti-brand-jira" style={{ fontSize: 11 }} /> Create Jira issue
          </button>
        </div>
      </div>
    )
  }

  const cardStyle: CSSProperties = {
    width: '100%',
    flex: '1 1 100%',
    minWidth: 0,
    border: '1px solid var(--border)',
    borderRadius: 8,
    padding: '12px 12px 10px',
    background: 'var(--surface)',
    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.12)',
  }
  const pairRow: CSSProperties = {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
    gap: 8,
  }

  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
      <button
        type="button"
        className={`btn ${linkOpen ? 'btn-p' : ''}`}
        style={{ fontSize: 12 }}
        onClick={toggleLink}
      >
        <i className="ti ti-link" style={{ fontSize: 11 }} /> Link Jira issue
      </button>
      {!status!.readOnly ? (
        <button
          type="button"
          className={`btn ${createOpen ? 'btn-p' : ''}`}
          style={{ fontSize: 12 }}
          onClick={toggleCreate}
        >
          <i className="ti ti-brand-jira" style={{ fontSize: 11 }} /> Create Jira issue
        </button>
      ) : null}
      {status!.mockMode ? (
        <span style={{ fontSize: 11, color: 'var(--text3)', alignSelf: 'center' }}>
          Mock Jira adapter active
        </span>
      ) : null}

      {linkOpen ? (
        <div style={cardStyle}>
          <PanelHeader title={`Link ${itemType === 'defects' ? 'defect' : 'requirement'}`} />
          <div className="form-field">
            <label>Jira project</label>
            <select value={jiraProjectKey} onChange={(e) => setJiraProjectKey(e.target.value)} style={{ width: '100%' }}>
              {projects.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.key} — {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="form-field">
            <label>Search</label>
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search by key or by title"
              style={{ width: '100%' }}
            />
          </div>
          <div style={{ maxHeight: 180, overflow: 'auto', marginBottom: 8 }}>
            {searchResults.map((issue) => (
              <label
                key={issue.key}
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', marginBottom: 4, fontSize: 12, cursor: busy ? 'default' : 'pointer' }}
              >
                <input
                  type="checkbox"
                  checked={selectedKeys.has(issue.key)}
                  disabled={busy}
                  onChange={(e) => setSelectedKeys((prev) => {
                    const next = new Set(prev)
                    if (e.target.checked) next.add(issue.key)
                    else next.delete(issue.key)
                    return next
                  })}
                />
                {/* WI-154: the shared type icon rule (level, then name); the list keeps its accent colour. */}
                <i
                  className={`ti ${jiraTypeIconMeta(issue.issueType ?? 'Task', issue.issueTypeLevel).icon}`}
                  style={{ fontSize: 13, color: 'var(--accent)' }}
                  title={issue.issueType ?? undefined}
                />
                <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{issue.key}</span>
                <span style={{ flex: 1 }}>{issue.summary}</span>
                <span style={{ color: 'var(--text3)', fontSize: 11 }}>{issue.status}</span>
              </label>
            ))}
            {searchResults.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text3)', padding: '8px 2px' }}>No matching issues.</div>
            ) : null}
          </div>
          <PanelFooter
            browseUrl={browseUrl}
            onCancel={() => setLinkOpen(false)}
            primary={
              <button type="button" className="btn btn-p" disabled={busy || selectedKeys.size === 0} onClick={() => void handleLinkSelected()}>
                {busy ? 'Linking…' : `Link ${selectedKeys.size || ''} selected`.trim()}
              </button>
            }
          />
        </div>
      ) : null}

      {createOpen ? (
        <div style={cardStyle}>
          <PanelHeader title={`Create ${itemType === 'defects' ? 'defect' : 'requirement'}`} />
          <div style={pairRow}>
            <div className="form-field">
              <label>Jira project</label>
              <select value={jiraProjectKey} onChange={(e) => setJiraProjectKey(e.target.value)} style={{ width: '100%' }}>
                {projects.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.key} — {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Issue type</label>
              <select
                value={issueType}
                onChange={(e) => setIssueType(e.target.value)}
                disabled={typesShown !== 'ready' || issueTypes.length === 0}
                style={{ width: '100%' }}
              >
                {typesShown === 'idle' ? <option value="">Choose a Jira project first</option> : null}
                {typesShown === 'loading' ? <option value="">Loading…</option> : null}
                {typesShown === 'ready'
                  ? issueTypes.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))
                  : null}
              </select>
              {typesShown === 'failed' && typesError ? (
                <div style={{ fontSize: 11, color: 'var(--danger, #c62828)', marginTop: 4 }}>{typesError}</div>
              ) : null}
              {typesShown === 'ready' && issueTypes.length === 0 ? (
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>
                  This Jira project has no issue types Testlane can create.
                </div>
              ) : null}
            </div>
          </div>
          <div className="form-field">
            <label>Summary *</label>
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="Summary"
              required
              style={{ width: '100%' }}
            />
          </div>
          <div className="form-field">
            <label>Description</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              placeholder="Description (optional)"
              style={{ width: '100%' }}
            />
          </div>
          {stepsText ? (
            <div className="form-field">
              <label className="rr-radio" style={busy ? { cursor: 'default' } : undefined}>
                <input type="checkbox" checked={addSteps} disabled={busy} onChange={(e) => setAddSteps(e.target.checked)} />
                Add test steps to description
              </label>
              {addSteps ? (
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>
                  The steps are added below the description when the issue is created.
                </div>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            className={`btn ${moreFieldsOpen ? 'btn-p' : ''}`}
            style={{ fontSize: 11, marginBottom: 8 }}
            onClick={() => setMoreFieldsOpen((v) => !v)}
          >
            {moreFieldsOpen ? 'Hide fields' : 'Select fields'}
          </button>
          {moreFieldsOpen ? (
            <div style={pairRow}>
              <div className="form-field">
                <label>Labels</label>
                <input
                  type="text"
                  value={extraLabels}
                  onChange={(e) => setExtraLabels(e.target.value)}
                  placeholder="Comma-separated"
                  style={{ width: '100%' }}
                />
              </div>
              <div className="form-field">
                <label>Due date</label>
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>
            </div>
          ) : null}
          <PanelFooter
            browseUrl={browseUrl}
            onCancel={guardedCloseCreate}
            primary={
              <button
                type="button"
                className="btn btn-p"
                disabled={busy || !summary.trim() || typesShown !== 'ready' || !issueType}
                onClick={() => void handleCreate()}
              >
                {busy ? 'Creating…' : 'Create'}
              </button>
            }
          />
        </div>
      ) : null}

      {error ? (
        <div style={{ width: '100%', fontSize: 11, color: 'var(--danger, #c62828)' }}>{error}</div>
      ) : null}
    </div>
  )
}

function browseJiraProjectUrl(
  siteUrl: string | null | undefined,
  projectKey: string,
  mockMode?: boolean,
): string | null {
  if (!projectKey) return null
  const base = (siteUrl ?? (mockMode ? 'https://mock.atlassian.net' : '')).replace(/\/+$/, '')
  if (!base) return null
  return `${base}/browse/${projectKey}`
}

function PanelHeader({ title }: { title: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
      <div style={{ fontSize: 13, fontWeight: 600 }}>{title}</div>
      <span
        style={{
          fontSize: 10,
          fontWeight: 600,
          letterSpacing: 0.2,
          color: 'var(--accent)',
          border: '1px solid var(--border)',
          borderRadius: 999,
          padding: '2px 8px',
          background: 'var(--surface2)',
        }}
      >
        JiraCloud
      </span>
    </div>
  )
}

function PanelFooter({
  browseUrl,
  onCancel,
  primary,
}: {
  browseUrl: string | null
  onCancel: () => void
  primary: ReactNode
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      {browseUrl ? (
        <a href={browseUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: 'var(--accent)' }}>
          Browse in Jira ↗
        </a>
      ) : null}
      <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
        <button type="button" className="btn" style={{ fontSize: 12 }} onClick={onCancel}>
          Cancel
        </button>
        {primary}
      </span>
    </div>
  )
}

export function JiraExternalChip({
  externalKey,
  externalUrl,
  externalSummary,
  externalStatus,
  onRefresh,
  refreshing,
}: {
  externalKey: string
  externalUrl?: string | null
  externalSummary?: string | null
  externalStatus?: string | null
  onRefresh?: () => void
  refreshing?: boolean
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
      {externalUrl ? (
        <a href={externalUrl} target="_blank" rel="noreferrer" style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>
          {externalKey}
        </a>
      ) : (
        <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{externalKey}</span>
      )}
      {externalSummary ? <span>{externalSummary}</span> : null}
      {externalStatus ? (
        <span style={{ color: 'var(--text3)', fontSize: 11 }}>{externalStatus}</span>
      ) : null}
      {onRefresh ? (
        <button type="button" className="btn" style={{ fontSize: 11, padding: '2px 8px' }} disabled={refreshing} onClick={onRefresh}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      ) : null}
    </div>
  )
}
