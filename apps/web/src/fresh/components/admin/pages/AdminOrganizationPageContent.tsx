'use client'

import { useCallback, useEffect, useState } from 'react'
import { Building2, Lock, Network, Settings, Shield } from 'lucide-react'
import { useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { refreshMe, useMe } from '@/fresh/hooks/useMe'
import {
  createRealOrganisation,
  fetchOrganisations,
  suggestOrgSlug,
  updateRealOrganisation,
  updateRealOrganisationPdfRowCap,
  type OrgRunPolicies,
  type RealOrganisation,
  type RunPolicyValue,
} from '@/lib/testlane/organisation-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { PDF_ROW_CAP_DEFAULT, PDF_ROW_CAP_MAX, PDF_ROW_CAP_MIN, isValidPdfRowCap } from '@testlane/db/export/pdf-row-cap'
import { ConfirmDialog } from '../../ConfirmDialog'
import { AdminPageShell } from '../AdminPageShell'
import {
  AdminComingSoon,
  AdminFormRow,
  AdminInfoIcon,
  AdminModal,
  AdminRowMenu,
  AdminRowMenuButton,
  AdminSection,
  AdminTable,
  AdminToggle,
  AdminToolbar,
  useAdminRowMenu,
  useSavedFeedback,
} from '../admin-ui'

const REOPEN_OPTIONS = ['Unlimited', 'Never', 'Admins only'] as const

/** WI-134: the two policies the server stores and (task-02) enforces; milestones stay Coming soon. */
const RUN_POLICY_ROWS: { key: keyof OrgRunPolicies; label: string }[] = [
  { key: 'allowReopeningTestRuns', label: 'Allow re-opening test runs' },
  { key: 'allowEditingTestResults', label: 'Allow editing test results' },
]

const RUN_POLICY_OPTIONS: { value: RunPolicyValue; label: string }[] = [
  { value: 'unlimited', label: 'Unlimited' },
  { value: 'never', label: 'Never' },
  { value: 'admins_only', label: 'Admins only' },
]

const RUN_POLICY_HELP =
  'Unlimited: anyone who may edit runs. Never: nobody but a Super Admin. Admins only: Project Administrators and above. A project can override it.'
const SLUG_PATTERN = /^[a-z0-9-]{2,50}$/

const PDF_ROW_CAP_HELP =
  'Most rows one PDF export holds (Audit Trail, Users). Set by a Super Admin, 100 to 10,000; CSV exports hold up to 10,000.'

function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof TestlaneApiError ? err.message : fallback
}

/**
 * WI-109: General information is the real org the user is working in (Administrators rename it).
 * Super Admins also get every organisation: create, rename, deactivate and reactivate. Settings'
 * two run policies are stored on the server (WI-134); the rest only ever saved to this browser
 * (WI-22), so they stay "Coming soon".
 */
export function AdminOrganizationPageContent() {
  const { adminSettings } = useFresh()
  const organization = adminSettings.organization
  const { me } = useMe()
  const [orgs, setOrgs] = useState<RealOrganisation[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // WI-134: a policy select shows its new value while the PATCH runs, and goes back to the stored one if it fails.
  const [policyPending, setPolicyPending] = useState<Partial<OrgRunPolicies>>({})
  const [policyError, setPolicyError] = useState<string | null>(null)
  const { saved: policySaved, showSaved: showPolicySaved } = useSavedFeedback()

  const load = useCallback(async () => {
    try {
      setOrgs(await fetchOrganisations())
      setLoadError(null)
    } catch (err) {
      setLoadError(errorText(err, 'Couldn’t load the organisation.'))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const current = orgs && me ? orgs.find((o) => o.id === me.orgId) ?? null : null
  const currentId = current?.id
  const currentName = current?.name
  useEffect(() => {
    if (currentName !== undefined) setName(currentName)
  }, [currentId, currentName])
  // WI-145: a typed name not yet saved asks before leaving (same test as the Save button).
  useUnsavedGuard({
    id: 'admin-org-name',
    label: 'the organisation name',
    dirty: current !== null && name.trim() !== current.name,
  })

  async function saveName() {
    if (!current) return
    const trimmed = name.trim()
    if (!trimmed) {
      setSaveError('Enter a name.')
      return
    }
    setSaving(true)
    setSaveError(null)
    try {
      await updateRealOrganisation(current.id, { name: trimmed })
      await Promise.all([load(), refreshMe()])
    } catch (err) {
      setSaveError(errorText(err, 'Couldn’t save the name.'))
    } finally {
      setSaving(false)
    }
  }

  async function savePolicy(key: keyof OrgRunPolicies, value: RunPolicyValue) {
    if (!current) return
    setPolicyPending((p) => ({ ...p, [key]: value }))
    setPolicyError(null)
    try {
      const updated = await updateRealOrganisation(current.id, { runPolicies: { [key]: value } })
      setOrgs((list) => list?.map((o) => (o.id === updated.id ? { ...o, runPolicies: updated.runPolicies } : o)) ?? list)
      showPolicySaved()
    } catch (err) {
      setPolicyError(errorText(err, 'Couldn’t save the run policy.'))
    } finally {
      setPolicyPending((p) => {
        const next = { ...p }
        delete next[key]
        return next
      })
    }
  }

  return (
    <AdminPageShell title="Organisation">
      {loadError ? <div className="admin-form-error">{loadError}</div> : null}
      <AdminSection icon={<Building2 size={16} />} title="General information">
        <AdminFormRow label="Name">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              className="admin-inp"
              aria-label="Organisation name"
              value={name}
              maxLength={255}
              disabled={!current || saving}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-p admin-btn-fit"
              disabled={!current || saving || name.trim() === current.name}
              onClick={() => void saveName()}
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
          {saveError ? <div className="admin-form-error">{saveError}</div> : null}
        </AdminFormRow>
        <AdminFormRow label="Slug" description="Fixed once the organisation is created; links use it.">
          <span className="admin-static">{current?.slug ?? '—'}</span>
        </AdminFormRow>
        <AdminFormRow label="Created">
          <span className="admin-static">{current ? formatDay(current.createdAt) : '—'}</span>
        </AdminFormRow>
      </AdminSection>

      {me?.isSuperAdmin && orgs ? <OrganisationsSection orgs={orgs} onChanged={load} /> : null}

      <AdminSection icon={<Settings size={16} />} title="Settings">
        {RUN_POLICY_ROWS.map(({ key, label }) => (
          <div key={key} className="admin-form-row">
            <div className="admin-form-row-label">
              <div className="admin-field-lbl">{label} <AdminInfoIcon title={RUN_POLICY_HELP} /></div>
            </div>
            <div className="admin-form-row-control">
              <select
                className="admin-select admin-select-fixed"
                aria-label={label}
                value={policyPending[key] ?? current?.runPolicies[key] ?? 'unlimited'}
                disabled={!current || policyPending[key] !== undefined}
                onChange={(e) => void savePolicy(key, e.target.value as RunPolicyValue)}
              >
                {RUN_POLICY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </div>
        ))}
        {policySaved ? <span className="admin-saved">Saved</span> : null}
        {policyError ? <div className="admin-form-error" role="alert">{policyError}</div> : null}
        <PdfRowCapRow
          current={current}
          canEdit={me?.isSuperAdmin === true}
          onSaved={(updated) =>
            setOrgs((list) => list?.map((o) => (o.id === updated.id ? { ...o, pdfRowCap: updated.pdfRowCap } : o)) ?? list)
          }
        />
        {/* WI-134 D5: milestones have no closed state, so this policy has nothing to bind yet. */}
        <div className="admin-form-row">
          <div className="admin-form-row-label">
            <div className="admin-field-lbl">Allow re-opening milestones <AdminInfoIcon /></div>
          </div>
          <div className="admin-form-row-control">
            <AdminComingSoon inline>
              <select className="admin-select admin-select-fixed" value={organization.allowReopeningMilestones} disabled>
                {REOPEN_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </AdminComingSoon>
          </div>
        </div>
        {/* VF-04: logo upload is deliberately deferred, not designed. Attachment files now
            live in S3 (WI-92, `packages/db/src/storage/`), but whether a logo re-read on every
            report render should be an attachment, a public asset or something else is still
            undecided, so "coming soon" is the honest state and costs nothing to reverse. */}
        <div className="admin-form-row">
          <div className="admin-form-row-label">
            <div className="admin-field-lbl">Report logo</div>
          </div>
          <div className="admin-form-row-control">
            <AdminComingSoon inline>
              <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                <div className="admin-logo-box">Logo</div>
                <button type="button" className="btn admin-btn-fit" disabled>Upload</button>
              </div>
            </AdminComingSoon>
          </div>
        </div>
      </AdminSection>

      <AdminSection icon={<Shield size={16} />} title="Single sign-on" comingSoon>
        <p className="admin-desc">Log in using your corporate account.</p>
        <button type="button" className="btn admin-btn-fit" disabled>Configure single sign-on</button>
      </AdminSection>

      <AdminSection icon={<Lock size={16} />} title="External app access" comingSoon>
        <p className="admin-desc">Enable access from external apps at the organisation level.</p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <AdminToggle checked={organization.oauthEnabled} onChange={() => {}} label="Using OAuth2" />
          <AdminInfoIcon />
        </div>
        <p className="admin-desc">Provides AI-support through access to the Testlane API.</p>
      </AdminSection>
    </AdminPageShell>
  )
}

/**
 * WI-219: the organisation's PDF export row limit. A Super Admin edits it (100 to 10,000, Save enabled only for a
 * valid, changed value); anyone else sees the value read-only.
 */
function PdfRowCapRow({
  current,
  canEdit,
  onSaved,
}: {
  current: RealOrganisation | null
  canEdit: boolean
  onSaved: (updated: RealOrganisation) => void
}) {
  const stored = current?.pdfRowCap ?? PDF_ROW_CAP_DEFAULT
  const [draft, setDraft] = useState(String(stored))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { saved, showSaved } = useSavedFeedback()
  const currentId = current?.id
  useEffect(() => {
    setDraft(String(stored))
    setError(null)
  }, [currentId, stored])

  const parsed = /^\d+$/.test(draft.trim()) ? Number(draft.trim()) : Number.NaN
  const valid = isValidPdfRowCap(parsed)
  const dirty = draft.trim() !== String(stored)
  useUnsavedGuard({ id: 'admin-org-pdf-row-cap', label: 'the PDF export row limit', dirty: canEdit && current !== null && dirty })

  async function save() {
    if (!current || !valid) return
    setSaving(true)
    setError(null)
    try {
      onSaved(await updateRealOrganisationPdfRowCap(current.id, parsed))
      showSaved()
    } catch (err) {
      setError(errorText(err, 'Couldn’t save the PDF export row limit.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="admin-form-row">
      <div className="admin-form-row-label">
        <div className="admin-field-lbl">PDF export row limit <AdminInfoIcon title={PDF_ROW_CAP_HELP} /></div>
      </div>
      <div className="admin-form-row-control">
        {canEdit ? (
          <>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                className="admin-inp"
                style={{ maxWidth: 140 }}
                type="number"
                aria-label="PDF export row limit"
                min={PDF_ROW_CAP_MIN}
                max={PDF_ROW_CAP_MAX}
                step={1}
                value={draft}
                disabled={!current || saving}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-p admin-btn-fit"
                disabled={!current || saving || !valid || !dirty}
                onClick={() => void save()}
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
              {saved ? <span className="admin-saved">Saved</span> : null}
            </div>
            {!valid && dirty ? (
              <div className="admin-field-desc">A whole number from 100 to 10,000.</div>
            ) : null}
            {error ? <div className="admin-form-error" role="alert">{error}</div> : null}
          </>
        ) : (
          <div style={{ display: 'flex', gap: 10, alignItems: 'baseline' }}>
            <span className="admin-static">{stored.toLocaleString('en-US')}</span>
            <span className="admin-field-desc" style={{ marginTop: 0 }}>Set by a Super Admin</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** Super Admins: every organisation, with create, rename, deactivate and reactivate. */
function OrganisationsSection({ orgs, onChanged }: { orgs: RealOrganisation[]; onChanged: () => Promise<void> }) {
  const rowMenu = useAdminRowMenu()
  const [actionError, setActionError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newSlug, setNewSlug] = useState('')
  const [slugEdited, setSlugEdited] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [renameTarget, setRenameTarget] = useState<RealOrganisation | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [activeTarget, setActiveTarget] = useState<RealOrganisation | null>(null)
  const menuOrg = rowMenu.menu ? orgs.find((o) => o.id === rowMenu.menu?.id) : undefined

  // WI-147: Create opens empty, Rename opens with the current name; closing over typed text asks.
  useUnsavedGuard({
    id: 'admin-org-create',
    label: 'Create organisation',
    dirty: createOpen && (newName !== '' || newSlug !== ''),
  })
  useUnsavedGuard({
    id: 'admin-org-rename',
    label: 'Rename organisation',
    dirty: renameTarget != null && renameValue.trim() !== renameTarget.name,
  })
  const closeCreate = useCallback(() => setCreateOpen(false), [])
  const guardedCloseCreate = useGuardedClose(closeCreate, 'admin-org-create')
  const closeRename = useCallback(() => setRenameTarget(null), [])
  const guardedCloseRename = useGuardedClose(closeRename, 'admin-org-rename')

  function openCreate() {
    setNewName('')
    setNewSlug('')
    setSlugEdited(false)
    setFormError(null)
    setCreateOpen(true)
  }

  async function submitCreate() {
    const trimmed = newName.trim()
    if (!trimmed) return setFormError('Enter a name.')
    if (!SLUG_PATTERN.test(newSlug)) return setFormError('The slug must be 2-50 lowercase letters, numbers and hyphens.')
    setBusy(true)
    setFormError(null)
    try {
      await createRealOrganisation({ name: trimmed, slug: newSlug })
      setCreateOpen(false)
      await onChanged()
    } catch (err) {
      setFormError(errorText(err, 'Couldn’t create the organisation.'))
    } finally {
      setBusy(false)
    }
  }

  async function submitRename() {
    if (!renameTarget) return
    const trimmed = renameValue.trim()
    if (!trimmed) return setFormError('Enter a name.')
    setBusy(true)
    setFormError(null)
    try {
      await updateRealOrganisation(renameTarget.id, { name: trimmed })
      setRenameTarget(null)
      await Promise.all([onChanged(), refreshMe()])
    } catch (err) {
      setFormError(errorText(err, 'Couldn’t rename the organisation.'))
    } finally {
      setBusy(false)
    }
  }

  async function confirmActive() {
    if (!activeTarget) return
    const target = activeTarget
    setActiveTarget(null)
    setActionError(null)
    try {
      await updateRealOrganisation(target.id, { isActive: !target.isActive })
      await onChanged()
    } catch (err) {
      setActionError(errorText(err, 'Couldn’t change the organisation.'))
    }
  }

  return (
    <AdminSection icon={<Network size={16} />} title="Organisations">
      <p className="admin-desc">Every organisation in Testlane. Only Super Admins see this section.</p>
      {actionError ? <div className="admin-form-error">{actionError}</div> : null}
      <AdminToolbar
        left={
          <button type="button" className="btn btn-p" onClick={openCreate}>
            + Create organisation
          </button>
        }
      />
      <AdminTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Slug</th>
            <th>Users</th>
            <th>Projects</th>
            <th>Status</th>
            <th>Created</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {orgs.map((o) => (
            <tr key={o.id}>
              <td>{o.name}</td>
              <td style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>{o.slug}</td>
              <td>{o.userCount}</td>
              <td>{o.projectCount}</td>
              <td><span className={o.isActive ? 'admin-status-active' : 'admin-status-disabled'}>{o.isActive ? 'Active' : 'Inactive'}</span></td>
              <td>{formatDay(o.createdAt)}</td>
              <td style={{ width: 28, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                <AdminRowMenuButton label={`Actions for ${o.name}`} onClick={(e) => rowMenu.toggle(o.id, e)} />
              </td>
            </tr>
          ))}
        </tbody>
      </AdminTable>

      <AdminRowMenu menu={rowMenu.menu} onClose={rowMenu.close}>
        <button
          type="button"
          className="ctx-item"
          onClick={() => {
            rowMenu.close()
            if (!menuOrg) return
            setRenameValue(menuOrg.name)
            setFormError(null)
            setRenameTarget(menuOrg)
          }}
        >
          <i className="ti ti-pencil" /> Rename
        </button>
        <button
          type="button"
          className="ctx-item"
          onClick={() => {
            rowMenu.close()
            if (menuOrg) setActiveTarget(menuOrg)
          }}
        >
          <i className={`ti ${menuOrg?.isActive === false ? 'ti-circle-check' : 'ti-ban'}`} />{' '}
          {menuOrg?.isActive === false ? 'Reactivate' : 'Deactivate'}
        </button>
      </AdminRowMenu>

      <AdminModal
        open={createOpen}
        title="Create organisation"
        onClose={guardedCloseCreate}
        footer={
          <>
            <button type="button" className="btn" onClick={guardedCloseCreate} disabled={busy}>Cancel</button>
            <button type="button" className="btn btn-p" onClick={() => void submitCreate()} disabled={busy}>
              {busy ? 'Creating…' : 'Create'}
            </button>
          </>
        }
      >
        <div className="form-field">
          <label htmlFor="org-create-name">Name</label>
          <input
            id="org-create-name"
            className="admin-inp"
            value={newName}
            maxLength={255}
            onChange={(e) => {
              setNewName(e.target.value)
              if (!slugEdited) setNewSlug(suggestOrgSlug(e.target.value))
            }}
          />
        </div>
        <div className="form-field">
          <label htmlFor="org-create-slug">Slug</label>
          <input
            id="org-create-slug"
            className="admin-inp"
            value={newSlug}
            maxLength={50}
            onChange={(e) => {
              setSlugEdited(true)
              setNewSlug(e.target.value)
            }}
          />
          <p className="admin-field-desc">Lowercase letters, numbers and hyphens. It can&apos;t be changed later; links use it.</p>
        </div>
        <p className="admin-desc">The organisation starts with the built-in roles and no users. Invite its first Administrator from Users.</p>
        {formError ? <div className="admin-form-error">{formError}</div> : null}
      </AdminModal>

      <AdminModal
        open={renameTarget != null}
        title="Rename organisation"
        onClose={guardedCloseRename}
        footer={
          <>
            <button type="button" className="btn" onClick={guardedCloseRename} disabled={busy}>Cancel</button>
            <button type="button" className="btn btn-p" onClick={() => void submitRename()} disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </>
        }
      >
        <div className="form-field">
          <label htmlFor="org-rename-name">Name</label>
          <input
            id="org-rename-name"
            className="admin-inp"
            value={renameValue}
            maxLength={255}
            onChange={(e) => setRenameValue(e.target.value)}
          />
        </div>
        {formError ? <div className="admin-form-error">{formError}</div> : null}
      </AdminModal>

      <ConfirmDialog
        open={activeTarget != null}
        title={activeTarget?.isActive ? 'Deactivate organisation' : 'Reactivate organisation'}
        severity={activeTarget?.isActive ? 'danger' : 'neutral'}
        icon={activeTarget?.isActive ? 'ti-ban' : 'ti-circle-check'}
        message={
          activeTarget?.isActive
            ? `Deactivate "${activeTarget.name}"? Its users are signed out and can't sign in until it is reactivated. Its data stays.`
            : `Reactivate "${activeTarget?.name ?? ''}"? Its users can sign in again.`
        }
        confirmLabel={activeTarget?.isActive ? 'Deactivate' : 'Reactivate'}
        onConfirm={() => void confirmActive()}
        onCancel={() => setActiveTarget(null)}
      />
    </AdminSection>
  )
}
