'use client'

import { useEffect, useRef, useState } from 'react'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { isRealId } from '@/lib/testlane/case-client'
import { useFresh } from '../data/FreshProvider'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'
import type { ScheduleCadence, ScheduledRun, TestPlan } from '../data/demo-model'
import { useProjectMemberOptions } from './runs-v2/useProjectMemberOptions'
import { ConfirmDialog } from './ConfirmDialog'
import { DialogResizeHandles, useDialog } from './useDialog'

const CADENCE_LABEL: Record<ScheduleCadence, string> = {
  once: 'Once',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
}

function toLocalInputValue(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const SCHEDULE_PLAN_GUARD_ID = 'schedule-plan-modal'

function scheduleFormSnapshot(
  name: string,
  cadence: ScheduleCadence,
  nextRunAt: string,
  defaultAssigneeId: string,
) {
  return { name, cadence, nextRunAt, defaultAssigneeId }
}

export function SchedulePlanModal({
  open,
  plan,
  editSchedule,
  onClose,
}: {
  open: boolean
  plan: TestPlan | null
  editSchedule?: ScheduledRun | null
  onClose: () => void
}) {
  const { addScheduledRun, updateScheduledRun, activeProject } = useFresh()
  const { members } = useProjectMemberOptions(activeProject.id)
  const [name, setName] = useState('')
  const [cadence, setCadence] = useState<ScheduleCadence>('weekly')
  const [nextRunAt, setNextRunAt] = useState('')
  // WI-72: the default assignee's user id ('' = none), never a display name.
  const [defaultAssigneeId, setDefaultAssigneeId] = useState('')
  const initialRef = useRef(scheduleFormSnapshot('', 'weekly', '', ''))

  useEffect(() => {
    if (!open) return
    if (editSchedule) {
      const snapshot = scheduleFormSnapshot(
        editSchedule.name,
        editSchedule.cadence,
        toLocalInputValue(editSchedule.nextRunAt),
        editSchedule.defaultAssigneeId ?? '',
      )
      initialRef.current = snapshot
      setName(snapshot.name)
      setCadence(snapshot.cadence)
      setNextRunAt(snapshot.nextRunAt)
      setDefaultAssigneeId(snapshot.defaultAssigneeId)
    } else if (plan) {
      const tomorrow = new Date(Date.now() + 86400000)
      tomorrow.setHours(9, 0, 0, 0)
      const snapshot = scheduleFormSnapshot(
        `${plan.title} (scheduled)`,
        'weekly',
        toLocalInputValue(tomorrow.toISOString()),
        '',
      )
      initialRef.current = snapshot
      setName(snapshot.name)
      setCadence(snapshot.cadence)
      setNextRunAt(snapshot.nextRunAt)
      setDefaultAssigneeId(snapshot.defaultAssigneeId)
    }
  }, [open, plan, editSchedule])

  const guardedClose = useGuardedClose(onClose, SCHEDULE_PLAN_GUARD_ID)

  useUnsavedGuard({
    id: SCHEDULE_PLAN_GUARD_ID,
    label: editSchedule ? 'Edit scheduled run' : 'Schedule plan',
    dirty: open && isDirtyValue(
      scheduleFormSnapshot(name, cadence, nextRunAt, defaultAssigneeId),
      initialRef.current,
    ),
  })

  const dialog = useDialog({ open, onClose: guardedClose, resizable: true })

  if (!open || (!plan && !editSchedule)) return null

  const canSubmit = name.trim() && nextRunAt

  function handleSubmit() {
    if (!canSubmit) return
    const iso = new Date(nextRunAt).toISOString()
    if (editSchedule) {
      updateScheduledRun(editSchedule.id, {
        name: name.trim(),
        cadence,
        nextRunAt: iso,
        // Sent only when changed, so an untouched one is never cleared; '' (— none —) clears it.
        ...(defaultAssigneeId !== initialRef.current.defaultAssigneeId ? { defaultAssigneeId } : {}),
      })
    } else if (plan) {
      addScheduledRun({
        name: name.trim(),
        planId: plan.id,
        cadence,
        nextRunAt: iso,
        defaultAssigneeId: defaultAssigneeId || undefined,
        defaultAssignee: members.find((member) => member.userId === defaultAssigneeId)?.displayName,
        active: true,
      })
    }
    onClose()
  }

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>
            {editSchedule ? 'Edit scheduled run' : `Schedule plan — ${plan?.planKey}`}
          </div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedClose} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body">
          <div className="form-field">
            <label>Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Cadence</label>
            <select value={cadence} onChange={(e) => setCadence(e.target.value as ScheduleCadence)}>
              {(Object.keys(CADENCE_LABEL) as ScheduleCadence[]).map((c) => (
                <option key={c} value={c}>{CADENCE_LABEL[c]}</option>
              ))}
            </select>
          </div>
          <div className="form-field">
            <label>{editSchedule ? 'Next run at' : 'First run at'}</label>
            <input type="datetime-local" value={nextRunAt} onChange={(e) => setNextRunAt(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Default assignee (optional)</label>
            <select value={defaultAssigneeId} onChange={(e) => setDefaultAssigneeId(e.target.value)}>
              <option value="">— none —</option>
              {members.map((member) => (
                <option key={member.userId} value={member.userId}>{member.displayName}</option>
              ))}
            </select>
          </div>
          <div className="rr-callout">
            <i className="ti ti-info-circle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
            <span>
              Runs are created on the server when they're due. Opening this screen or pressing Check for due
              runs also creates any that are due.
            </span>
          </div>
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canSubmit} onClick={handleSubmit}>
            <i className="ti ti-clock-play" style={{ fontSize: 12 }} /> {editSchedule ? 'Save schedule' : 'Schedule runs'}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}

export function ScheduledRunsPanel({ onEdit }: { onEdit: (schedule: ScheduledRun) => void }) {
  const { state, activeScheduledRuns, updateScheduledRun, deleteScheduledRun, checkDueScheduledRuns } = useFresh()
  const [lastCheck, setLastCheck] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ScheduledRun | null>(null)
  // BUG-288: the controls follow what the server checks. Deleting a real schedule needs scheduledRuns.edit; pausing,
  // resuming and editing one also need testRuns.create (the server fires it as its creator, WI-39).
  const { canCreateRuns, canFireSchedules, canEditSchedules, loaded: roleLoaded, failed: roleFailed } =
    useRealProjectRole(state.activeProjectId)

  if (activeScheduledRuns.length === 0) return null

  const now = new Date().toISOString()

  return (
    <div className="sched-panel">
      <div className="sched-hd">
        <i className="ti ti-clock-play" style={{ fontSize: 12, color: 'var(--accent)' }} />
        <span className="sched-ttl">Scheduled runs</span>
        <span className="pnl-ct">{activeScheduledRuns.length}</span>
        <button
          type="button"
          className="btn"
          style={{
            fontSize: 10,
            padding: '1px 7px',
            marginLeft: 'auto',
            ...(!canFireSchedules ? { opacity: 0.55, cursor: 'not-allowed' } : {}),
          }}
          title={
            (canFireSchedules
              ? undefined
              : roleBlockedTitle(
                  { loaded: roleLoaded, failed: roleFailed },
                  "Your role can't check for due runs: it needs Manage scheduled runs.",
                )) ?? 'Create any due runs now'
          }
          aria-disabled={!canFireSchedules}
          onClick={() => {
            if (!canFireSchedules) return
            void checkDueScheduledRuns().then(({ dueCount }) => {
              setLastCheck(
                dueCount === 0
                  ? 'No due schedules'
                  : `Creating ${dueCount} run${dueCount === 1 ? '' : 's'}; they appear in Test Runs shortly`,
              )
            })
          }}
        >
          Check for due runs
        </button>
      </div>
      <div className="sched-note">Opening this screen or pressing Check for due runs also creates any that are due.</div>
      {lastCheck ? <div className="sched-note" style={{ color: 'var(--accent)' }}>{lastCheck}</div> : null}
      <div className="sched-list">
        {activeScheduledRuns.map((s) => {
          const plan = state.plansById[s.planId]
          const overdue = s.active && s.nextRunAt <= now
          const canDelete = canEditSchedules || !isRealId(s.id)
          const canChange = (canEditSchedules && canCreateRuns) || !isRealId(s.id)
          return (
            <div key={s.id} className="sched-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="sched-name" title={s.name}>
                  {s.name}
                  {!s.active ? <span className="pill p-notrun" style={{ fontSize: 8.5, padding: '0 4px', marginLeft: 4 }}>Paused</span> : null}
                  {overdue ? <span className="pill p-block" style={{ fontSize: 8.5, padding: '0 4px', marginLeft: 4 }}>Due</span> : null}
                </div>
                <div className="sched-meta">
                  {plan?.planKey ?? '(plan deleted)'} · {CADENCE_LABEL[s.cadence]} · next {new Date(s.nextRunAt).toLocaleString()}
                  {s.spawnedRunIds.length > 0 ? ` · spawned ${s.spawnedRunIds.length}` : ''}
                </div>
              </div>
              {canChange ? (
                <>
                  <button
                    type="button"
                    className="sched-ic"
                    title={s.active ? 'Pause' : 'Resume'}
                    onClick={() => updateScheduledRun(s.id, { active: !s.active })}
                  >
                    <i className={`ti ${s.active ? 'ti-player-pause' : 'ti-player-play'}`} style={{ fontSize: 11 }} />
                  </button>
                  <button type="button" className="sched-ic" title="Edit" onClick={() => onEdit(s)}>
                    <i className="ti ti-pencil" style={{ fontSize: 11 }} />
                  </button>
                </>
              ) : null}
              {canDelete ? (
                <button
                  type="button"
                  className="sched-ic"
                  title="Delete"
                  onClick={() => setDeleteTarget(s)}
                >
                  <i className="ti ti-trash" style={{ fontSize: 11 }} />
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
      <ConfirmDialog
        open={deleteTarget != null}
        title="Delete schedule"
        message={`Delete schedule “${deleteTarget?.name ?? ''}”? Already-created runs are kept.`}
        confirmLabel="Delete schedule"
        severity="danger"
        onConfirm={() => {
          if (deleteTarget) deleteScheduledRun(deleteTarget.id)
          setDeleteTarget(null)
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
