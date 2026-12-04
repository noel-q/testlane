'use client'

import {
  FolderKanban,
  Link2,
  Maximize2,
  Minimize2,
  Puzzle,
  SlidersHorizontal,
  Users,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  GuardedLink,
  isDirtyValue,
  useGuardedRouter,
  useUnsavedGuard,
} from '@/fresh/components/UnsavedChangesGuard'
import {
  DEFAULT_PROJECT_SETTINGS,
  type Project,
  type ProjectPolicyValue,
  type ProjectSettings,
} from '@/fresh/data/demo-model'
import { useFresh } from '@/fresh/data/FreshProvider'
import { useMe } from '@/fresh/hooks/useMe'
import { useRealProjectRole } from '@/fresh/hooks/useRealProjectRole'
import { normalizeProjectKeyInput, validateProjectKey } from '@/fresh/lib/project-keys'
import { projectPath } from '@/fresh/lib/project-routes'
import { isRealId } from '@/lib/testlane/case-client'
import {
  fetchProjectDefectIntakeAddress,
  TestlaneApiError,
} from '@/lib/testlane/project-client'
import { AdminComingSoon, AdminInfoIcon, AdminTable, useSavedFeedback } from './admin-ui'
import { ProjectMembersSection } from './ProjectMembersSection'

type PanelTab = 'details' | 'settings' | 'customFields' | 'users' | 'members' | 'integrations'

const TABS: { id: PanelTab; label: string }[] = [
  { id: 'details', label: 'Details' },
  { id: 'settings', label: 'Settings' },
  { id: 'customFields', label: 'Custom fields' },
  { id: 'users', label: 'Users' },
  { id: 'integrations', label: 'Integrations' },
]

const POLICY_OPTIONS: { value: Exclude<ProjectPolicyValue, 'inherit'>; label: string }[] = [
  { value: 'unlimited', label: 'Unlimited' },
  { value: 'never', label: 'Never' },
  { value: 'admins_only', label: 'Admins only' },
]

const POLICY_FIELDS = [
  { key: 'allowReopeningTestRuns' as const, label: 'Allow re-opening test runs' },
  { key: 'allowReopeningMilestones' as const, label: 'Allow re-opening milestones' },
  { key: 'allowEditingTestResults' as const, label: 'Allow editing test results' },
]

const POLICY_LABEL: Record<ProjectPolicyValue, string> = {
  inherit: 'Inherit (organisation default)',
  unlimited: 'Unlimited',
  never: 'Never',
  admins_only: 'Admins only',
}

/** BUG-219: the side panel's Settings guard; Admin › Projects asks it before switching or closing the panel. */
export function adminProjectSettingsGuardId(projectId: string): string {
  return `admin-project-settings-${projectId}`
}

/** WI-145: the Details guard, asked with the other two before switching or closing the panel. */
export function adminProjectDetailsGuardId(projectId: string): string {
  return `admin-project-details-${projectId}`
}

/** WI-145: the Custom fields guard, asked with the other two before switching or closing the panel. */
export function adminProjectFieldsGuardId(projectId: string): string {
  return `admin-project-fields-${projectId}`
}

function resolveProjectSettings(project: Project): ProjectSettings {
  return { ...DEFAULT_PROJECT_SETTINGS, ...project.projectSettings }
}

function projectDetails(project: Project) {
  return { name: project.name, key: project.key, description: project.description ?? '' }
}

function sameFieldIds(a: string[], b: string[]): boolean {
  return !isDirtyValue([...a].sort(), [...b].sort())
}

function policyIsOverride(value: ProjectPolicyValue): boolean {
  return value !== 'inherit'
}

/** Tabs that only link into /admin; the page variant shows them to org admins only (BUG-233). */
const ADMIN_LINK_TABS: ReadonlySet<PanelTab> = new Set(['users', 'integrations'])

/** WI-126: the page variant has Members in place of the Users link tab, for everyone who reaches it. */
const PAGE_TABS: { id: PanelTab; label: string }[] = [
  { id: 'details', label: 'Details' },
  { id: 'settings', label: 'Settings' },
  { id: 'customFields', label: 'Custom fields' },
  { id: 'members', label: 'Members' },
  { id: 'integrations', label: 'Integrations' },
]

interface AdminProjectPanelProps {
  project: Project
  /**
   * BUG-233: 'page' is the Project settings page (/:projectKey/settings): no maximize or close,
   * Users and Integrations only for org level <= 1, and a key change stays on the settings page.
   */
  variant?: 'panel' | 'page'
  maximized?: boolean
  onToggleMaximize?: () => void
  onClose?: () => void
}

export function AdminProjectPanel({
  project,
  variant = 'panel',
  maximized = false,
  onToggleMaximize,
  onClose,
}: AdminProjectPanelProps) {
  const isPage = variant === 'page'
  const {
    adminSettings,
    updateProject,
    updateActiveCustomFields,
    updateProjectSettings,
    refreshProjectActiveCustomFields,
  } = useFresh()
  const router = useGuardedRouter()
  const { saved, showSaved } = useSavedFeedback()
  // CONSOL-01 / ADMN-17: same real-session gate SettingsScreen used (not demo actor).
  const { role: realRole, canManageProjects: canEditSettings, runPolicies } = useRealProjectRole(project.id)
  /** WI-134: "Inherit (<the organisation's value>)", from my-role; the milestones policy has no server value (D5). */
  function inheritLabel(key: (typeof POLICY_FIELDS)[number]['key']): string {
    if (key === 'allowReopeningMilestones') return 'Inherit (Unlimited)'
    const policy = key === 'allowReopeningTestRuns' ? runPolicies?.reopenRuns : runPolicies?.editResults
    return policy ? `Inherit (${POLICY_LABEL[policy.orgDefault]})` : POLICY_LABEL.inherit
  }
  const [tab, setTab] = useState<PanelTab>('details')
  const { me } = useMe()
  const isOrgAdmin = me !== null && me.roleLevel <= 1
  const showAdminLinkTabs = !isPage || isOrgAdmin
  const tabs = isPage
    ? PAGE_TABS.filter((t) => showAdminLinkTabs || !ADMIN_LINK_TABS.has(t.id))
    : TABS

  const [detailsDraft, setDetailsDraft] = useState(() => projectDetails(project))
  const [detailsError, setDetailsError] = useState<string | null>(null)
  const [detailsSaving, setDetailsSaving] = useState(false)
  const [settingsDraft, setSettingsDraft] = useState<ProjectSettings>(() => resolveProjectSettings(project))
  const [activeFieldDraft, setActiveFieldDraft] = useState<string[]>(project.activeCustomFieldIds)
  // WI-145: the values each draft was last reset from; a later change to the project's data
  // resets only the drafts that still equal it, so an edit in progress survives a refetch.
  const draftBaseline = useRef({
    details: projectDetails(project),
    settings: resolveProjectSettings(project),
    fields: project.activeCustomFieldIds,
  })
  const [defectIntakeAddress, setDefectIntakeAddress] = useState<string | null>(null)
  const [defectIntakeError, setDefectIntakeError] = useState<string | null>(null)
  const [defectIntakeLoading, setDefectIntakeLoading] = useState(false)
  const [defectIntakeCopied, setDefectIntakeCopied] = useState(false)
  const assignedFields = adminSettings.customFields.filter(
    (field) =>
      !field.projectIds || field.projectIds === 'all' || field.projectIds.includes(project.id),
  )
  const assignedFieldIds = new Set(assignedFields.map((field) => field.id))
  const keyFormatError = validateProjectKey(detailsDraft.key)

  useUnsavedGuard({
    id: adminProjectSettingsGuardId(project.id),
    label: 'Project settings',
    dirty: isDirtyValue(settingsDraft, resolveProjectSettings(project)),
  })
  // WI-145: the side panel and the page (BUG-233) both guard all three editable tabs.
  useUnsavedGuard({
    id: adminProjectDetailsGuardId(project.id),
    label: 'Project details',
    dirty: isDirtyValue(detailsDraft, projectDetails(project)),
  })
  useUnsavedGuard({
    id: adminProjectFieldsGuardId(project.id),
    label: 'Active custom fields',
    dirty: !sameFieldIds(activeFieldDraft, project.activeCustomFieldIds),
  })

  useEffect(() => {
    const details = projectDetails(project)
    const settings = resolveProjectSettings(project)
    setDetailsDraft(details)
    setSettingsDraft(settings)
    setActiveFieldDraft(project.activeCustomFieldIds)
    draftBaseline.current = { details, settings, fields: project.activeCustomFieldIds }
    setTab('details')
    setDefectIntakeAddress(null)
    setDefectIntakeError(null)
    setDefectIntakeCopied(false)
  }, [project.id])

  useEffect(() => {
    if (tab !== 'customFields' || !isRealId(project.id)) return
    // The refetch updates the store; the props effect below takes the new ids into an untouched draft.
    void refreshProjectActiveCustomFields(project.id)
  }, [tab, project.id, refreshProjectActiveCustomFields])

  useEffect(() => {
    if (tab !== 'settings' || !canEditSettings || !isRealId(project.id)) return
    let cancelled = false
    setDefectIntakeLoading(true)
    setDefectIntakeError(null)
    void fetchProjectDefectIntakeAddress(project.id)
      .then((data) => {
        if (cancelled) return
        setDefectIntakeAddress(data.defectIntakeAddress)
      })
      .catch((err) => {
        if (cancelled) return
        const message =
          err instanceof TestlaneApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Could not load defect intake address'
        setDefectIntakeError(message)
        setDefectIntakeAddress(null)
      })
      .finally(() => {
        if (!cancelled) setDefectIntakeLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab, project.id, canEditSettings])

  useEffect(() => {
    // A draft is reset when it is untouched (equals its baseline) or already equals the new values
    // (a Save just landed); an edited draft stays, and its guard compares it with the new values.
    const baseline = draftBaseline.current
    const details = projectDetails(project)
    if (!isDirtyValue(detailsDraft, baseline.details) || !isDirtyValue(detailsDraft, details)) {
      setDetailsDraft(details)
      baseline.details = details
    }
    const settings = resolveProjectSettings(project)
    if (!isDirtyValue(settingsDraft, baseline.settings) || !isDirtyValue(settingsDraft, settings)) {
      setSettingsDraft(settings)
      baseline.settings = settings
    }
    const fields = project.activeCustomFieldIds
    if (sameFieldIds(activeFieldDraft, baseline.fields) || sameFieldIds(activeFieldDraft, fields)) {
      setActiveFieldDraft(fields)
      baseline.fields = fields
    }
  }, [project.name, project.key, project.description, project.activeCustomFieldIds, project.projectSettings])

  function resetDetails() {
    const details = projectDetails(project)
    setDetailsDraft(details)
    draftBaseline.current.details = details
    setDetailsError(null)
  }

  function resetSettings() {
    const settings = resolveProjectSettings(project)
    setSettingsDraft(settings)
    draftBaseline.current.settings = settings
  }

  function resetCustomFields() {
    const fields = project.activeCustomFieldIds.filter((id) => assignedFieldIds.has(id))
    setActiveFieldDraft(fields)
    draftBaseline.current.fields = fields
  }

  async function handleSaveDetails() {
    if (!detailsDraft.name.trim() || keyFormatError || detailsSaving) return
    const nextKey = detailsDraft.key.trim().toUpperCase()
    const keyChanged = nextKey !== project.key
    setDetailsError(null)
    setDetailsSaving(true)
    try {
      await updateProject(project.id, {
        name: detailsDraft.name.trim(),
        key: nextKey,
        description: detailsDraft.description.trim() || undefined,
      })
      showSaved()
      // On the page, ProjectRouteSync moves the URL to the new key (BUG-233).
      if (keyChanged && !isPage) {
        router.push(projectPath(nextKey, 'dashboard'))
      }
    } catch (err) {
      const message =
        err instanceof TestlaneApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Could not save project'
      setDetailsError(message)
    } finally {
      setDetailsSaving(false)
    }
  }

  function handleSaveSettings() {
    if (!canEditSettings) return
    // BUG-05/S2-02: only show "Saved" after the server ACKs, not optimistically.
    updateProjectSettings(project.id, settingsDraft)
      .then(() => showSaved())
      .catch(() => {
        // updateProjectSettings already surfaces a toast on failure.
      })
  }

  function handleSaveCustomFields() {
    if (!canEditSettings) return
    updateActiveCustomFields(
      project.id,
      activeFieldDraft.filter((id) => assignedFieldIds.has(id)),
    )
      .then(() => showSaved())
      .catch(() => {
        // updateActiveCustomFields already surfaces a toast on failure.
      })
  }

  function toggleActiveField(fieldId: string) {
    setActiveFieldDraft((prev) =>
      prev.includes(fieldId) ? prev.filter((id) => id !== fieldId) : [...prev, fieldId],
    )
  }

  function setPolicyMode(
    key: 'allowReopeningTestRuns' | 'allowReopeningMilestones' | 'allowEditingTestResults',
    mode: 'inherit' | 'override',
  ) {
    setSettingsDraft((prev) => ({
      ...prev,
      [key]: mode === 'inherit' ? 'inherit' : prev[key] === 'inherit' ? 'unlimited' : prev[key],
    }))
  }

  function setReportLogoMode(mode: 'inherit' | 'override') {
    setSettingsDraft((prev) => ({
      ...prev,
      reportLogo: mode === 'inherit' ? 'inherit' : 'override',
    }))
  }

  const showFooter =
    tab === 'details' ||
    (tab === 'customFields' && canEditSettings) ||
    (tab === 'settings' && canEditSettings)

  return (
    <aside className={`admin-project-panel${maximized ? ' maximized' : ''}${isPage ? ' page' : ''}`}>
      <div className="admin-project-panel-hd">
        {isPage ? null : (
          <button
            type="button"
            className="admin-icon-btn"
            title={maximized ? 'Restore panel width' : 'Maximize panel'}
            onClick={onToggleMaximize}
          >
            {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        <div className="admin-project-panel-title">
          <span className="admin-project-key-badge">{project.key}</span>
          <span className="admin-project-name">{project.name}</span>
        </div>
        <div className="admin-project-type">
          <FolderKanban size={14} />
          <span>Project</span>
        </div>
        {isPage ? null : (
          <button type="button" className="admin-icon-btn" title="Close" onClick={onClose}>
            <X size={14} />
          </button>
        )}
      </div>

      <div className="nav-tab-bar">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`nav-tab${tab === t.id ? ' on' : ''}`}
            onClick={() => setTab(t.id)}
            role="tab"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') setTab(t.id)
            }}
          >
            {t.label}
          </div>
        ))}
      </div>

      <div className="admin-project-panel-body">
        {tab === 'details' ? (
          <>
            <div className="admin-project-fields">
              <label className="admin-project-field">
                <span className="admin-field-lbl">Name <span className="admin-required">*</span></span>
                <input
                  className="admin-inp"
                  value={detailsDraft.name}
                  onChange={(e) => setDetailsDraft((d) => ({ ...d, name: e.target.value }))}
                />
              </label>
              <label className="admin-project-field">
                <span className="admin-field-lbl">Project key</span>
                <input
                  className="admin-inp"
                  value={detailsDraft.key}
                  onChange={(e) => {
                    setDetailsError(null)
                    setDetailsDraft((d) => ({ ...d, key: normalizeProjectKeyInput(e.target.value) }))
                  }}
                  style={{ fontFamily: 'var(--mono)' }}
                />
                {keyFormatError ? (
                  <span className="form-error" style={{ fontSize: 12 }}>{keyFormatError}</span>
                ) : (
                  <span className="admin-muted" style={{ fontSize: 12, lineHeight: 1.45 }}>
                    Changing the key updates URLs immediately. Old key links stop working.
                  </span>
                )}
                {detailsError ? (
                  <span className="form-error" style={{ fontSize: 12 }}>{detailsError}</span>
                ) : null}
              </label>
              <label className="admin-project-field">
                <span className="admin-field-lbl">Description</span>
                <textarea
                  className="admin-inp"
                  rows={4}
                  value={detailsDraft.description}
                  onChange={(e) => setDetailsDraft((d) => ({ ...d, description: e.target.value }))}
                />
              </label>
            </div>

            <div className="admin-project-further">
              <div className="admin-project-further-title">Further settings on project level</div>
              <button type="button" className="admin-project-link-row" onClick={() => setTab('customFields')}>
                <SlidersHorizontal size={14} />
                <span>
                  <strong>Custom fields</strong>
                  <span>Configure visibility of a custom field for this project.</span>
                </span>
              </button>
              {isPage ? (
                <button type="button" className="admin-project-link-row" onClick={() => setTab('members')}>
                  <Users size={14} />
                  <span>
                    <strong>Members</strong>
                    <span>Add people to this project and set their project roles.</span>
                  </span>
                </button>
              ) : null}
              {showAdminLinkTabs ? (
                <>
                  {isPage ? null : (
                    <button type="button" className="admin-project-link-row" onClick={() => setTab('users')}>
                      <Users size={14} />
                      <span>
                        <strong>User management</strong>
                        <span>Configure roles of users within this project.</span>
                      </span>
                    </button>
                  )}
                  <button type="button" className="admin-project-link-row" onClick={() => setTab('integrations')}>
                    <Puzzle size={14} />
                    <span>
                      <strong>Integrations</strong>
                      <span>Configure availability of an integration for this project.</span>
                    </span>
                  </button>
                </>
              ) : null}
            </div>
          </>
        ) : null}

        {tab === 'settings' ? (
          <div className="admin-project-settings">
            {!canEditSettings ? (
              <p className="admin-muted" style={{ margin: '0 0 12px', fontSize: 12 }}>
                Read-only — your account role ({realRole ?? 'unknown'}) cannot manage projects
              </p>
            ) : null}
            {POLICY_FIELDS.map(({ key, label }) => {
              const value = settingsDraft[key]
              const mode = policyIsOverride(value) ? 'override' : 'inherit'
              // WI-134 D5: milestones have no closed state, so their policy stays Coming soon (value kept as stored).
              const comingSoon = key === 'allowReopeningMilestones'
              if (!canEditSettings) {
                const readOnly = (
                  <div key={key} className="admin-project-setting">
                    <div className="admin-field-lbl">
                      {label.toUpperCase()} <AdminInfoIcon />
                    </div>
                    <div className="admin-muted" style={{ fontSize: 12 }}>
                      {value === 'inherit' ? inheritLabel(key) : POLICY_LABEL[value]}
                    </div>
                  </div>
                )
                return comingSoon ? <AdminComingSoon key={key}>{readOnly}</AdminComingSoon> : readOnly
              }
              const editable = (
                <div key={key} className="admin-project-setting">
                  <div className="admin-field-lbl">
                    {label.toUpperCase()} <AdminInfoIcon />
                  </div>
                  <div className="admin-inherit-row">
                    <label className="admin-radio">
                      <input
                        type="radio"
                        name={`${project.id}-${key}`}
                        checked={mode === 'inherit'}
                        onChange={() => setPolicyMode(key, 'inherit')}
                      />
                      <span>{inheritLabel(key)}</span>
                    </label>
                    <label className="admin-radio">
                      <input
                        type="radio"
                        name={`${project.id}-${key}`}
                        checked={mode === 'override'}
                        onChange={() => setPolicyMode(key, 'override')}
                      />
                      <span>Override</span>
                    </label>
                  </div>
                  {mode === 'override' ? (
                    <select
                      className="admin-select admin-select-fixed"
                      value={value === 'inherit' ? 'unlimited' : value}
                      onChange={(e) =>
                        setSettingsDraft((prev) => ({
                          ...prev,
                          [key]: e.target.value as Exclude<ProjectPolicyValue, 'inherit'>,
                        }))
                      }
                    >
                      {POLICY_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
              )
              return comingSoon ? <AdminComingSoon key={key}>{editable}</AdminComingSoon> : editable
            })}

            <div className="admin-project-setting">
              <div className="admin-field-lbl">
                REPORT LOGO <AdminInfoIcon />
              </div>
              {!canEditSettings ? (
                <div className="admin-muted" style={{ fontSize: 12 }}>
                  {settingsDraft.reportLogo === 'inherit'
                    ? 'Inherit (organisation logo)'
                    : 'Override (project logo)'}
                </div>
              ) : (
                <>
                  <div className="admin-inherit-row">
                    <label className="admin-radio">
                      <input
                        type="radio"
                        name={`${project.id}-reportLogo`}
                        checked={settingsDraft.reportLogo === 'inherit'}
                        onChange={() => setReportLogoMode('inherit')}
                      />
                      <span>Inherit (organisation logo)</span>
                    </label>
                    <label className="admin-radio">
                      <input
                        type="radio"
                        name={`${project.id}-reportLogo`}
                        checked={settingsDraft.reportLogo === 'override'}
                        onChange={() => setReportLogoMode('override')}
                      />
                      <span>Override</span>
                    </label>
                  </div>
                  {settingsDraft.reportLogo === 'override' ? (
                    <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 8 }}>
                      <div className="admin-logo-box">Logo</div>
                      <div>
                        <button type="button" className="btn admin-btn-fit" disabled title="Coming soon">Upload</button>
                        <p className="admin-field-desc" style={{ marginTop: 8 }}>
                          Coming soon — custom report logos are not supported yet.
                        </p>
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>

            {canEditSettings ? (
              <div className="admin-project-setting">
                <div className="admin-field-lbl">
                  DEFECT INTAKE EMAIL <AdminInfoIcon />
                </div>
                <p className="admin-muted" style={{ fontSize: 12, margin: '0 0 8px', lineHeight: 1.45 }}>
                  Email this address from a Testlane account with contributor access to file a defect
                  in this project. The address is unique per project.
                </p>
                {defectIntakeLoading ? (
                  <div className="admin-muted" style={{ fontSize: 12 }}>Loading…</div>
                ) : defectIntakeError ? (
                  <span className="form-error" style={{ fontSize: 12 }}>{defectIntakeError}</span>
                ) : defectIntakeAddress ? (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <code
                      style={{
                        fontFamily: 'var(--mono)',
                        fontSize: 12,
                        wordBreak: 'break-all',
                        flex: '1 1 200px',
                      }}
                    >
                      {defectIntakeAddress}
                    </code>
                    <button
                      type="button"
                      className="btn admin-btn-fit"
                      onClick={() => {
                        void navigator.clipboard.writeText(defectIntakeAddress).then(() => {
                          setDefectIntakeCopied(true)
                          window.setTimeout(() => setDefectIntakeCopied(false), 1500)
                        })
                      }}
                    >
                      {defectIntakeCopied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === 'customFields' ? (
          <AdminTable>
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th style={{ width: 72, textAlign: 'center' }}>Active</th>
              </tr>
            </thead>
            <tbody>
              {assignedFields.map((field) => (
                <tr key={field.id}>
                  <td>{field.name}</td>
                  <td className="admin-muted">{field.type}</td>
                  <td style={{ textAlign: 'center' }}>
                    <input
                      type="checkbox"
                      checked={activeFieldDraft.includes(field.id)}
                      onChange={() => toggleActiveField(field.id)}
                      disabled={!canEditSettings}
                      aria-label={`Active: ${field.name}`}
                    />
                  </td>
                </tr>
              ))}
              {assignedFields.length === 0 ? (
                <tr>
                  <td colSpan={3} className="admin-muted" style={{ textAlign: 'center' }}>
                    No custom fields are assigned to this project.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </AdminTable>
        ) : null}

        {tab === 'users' ? (
          <div className="admin-project-placeholder">
            <Users size={28} strokeWidth={1.5} className="admin-project-placeholder-icon" />
            <p>User management for individual projects is configured via the User management settings.</p>
            <GuardedLink href="/admin/users" className="btn admin-btn-fit">
              Go to User management
            </GuardedLink>
          </div>
        ) : null}

        {tab === 'members' && isPage ? (
          <ProjectMembersSection projectId={project.id} projectName={project.name} isOrgAdmin={isOrgAdmin} />
        ) : null}

        {tab === 'integrations' ? (
          <div className="admin-project-placeholder">
            <Link2 size={28} strokeWidth={1.5} className="admin-project-placeholder-icon" />
            <p>Project-level integrations are configured via the Integrations settings.</p>
            <GuardedLink href="/admin/integrations" className="btn admin-btn-fit">
              Go to Integrations
            </GuardedLink>
          </div>
        ) : null}
      </div>

      {showFooter ? (
        <div className="admin-project-panel-foot">
          {saved ? <span className="admin-saved">Saved</span> : null}
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (tab === 'details') resetDetails()
              else if (tab === 'settings') resetSettings()
              else resetCustomFields()
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={
              tab === 'details' &&
              (!detailsDraft.name.trim() || !!keyFormatError || detailsSaving)
            }
            onClick={() => {
              if (tab === 'details') void handleSaveDetails()
              else if (tab === 'settings') handleSaveSettings()
              else handleSaveCustomFields()
            }}
          >
            {tab === 'details' && detailsSaving ? 'Saving…' : 'Save'}
          </button>
        </div>
      ) : null}
    </aside>
  )
}
