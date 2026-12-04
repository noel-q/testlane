'use client'

import { useState, type KeyboardEvent, type MouseEvent } from 'react'
import { usePathname } from 'next/navigation'
import { useConfirmUnsaved, useGuardedRouter } from '@/fresh/components/UnsavedChangesGuard'
import { fetchBulkJob, type BulkJobListItem } from '@/lib/testlane/bulk-job-client'
import { downloadImportHistoryReport } from '@/lib/testlane/import-history-client'
import { fetchRealExportContent } from '@/lib/testlane/export-client'
import type { ServerNotification } from '@/lib/testlane/notification-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { formatRelativeTime } from '../data/demo-model'
import { useFresh } from '../data/FreshProvider'
import { OPEN_FOLDER_PARAM, useFreshUI } from '../hooks/useFreshUI'
import { IMPORT_SWITCH_PROMPT, useGoToProject } from '../hooks/useGoToProject'
import { useMe } from '../hooks/useMe'
import { useNotifications } from '../hooks/useNotifications'
import { withOrgParam } from '../lib/org-link'
import { planPath, projectPath, testRunPath } from '../lib/project-routes'
import { downloadImportErrorCsv } from './import-error-csv'
import { downloadMilestoneReport, MILESTONE_REPORT_EXPIRED_MESSAGE } from './milestone-report/download'

/** Server export artifacts live 30 minutes in one server's memory (ReportService). */
const EXPORT_TTL_MS = 30 * 60 * 1000

/** What a finished job or its notification can act on: one action each. */
type ActionSubject = {
  kind: 'succeeded' | 'failed' | 'active' | 'export'
  jobId: string | null
  jobType: string | null
  errorCount: number | null
  projectId: string | null
  projectKey: string | null
  /** BUG-255: the project's org slug; null when unknown (the project is gone). */
  orgSlug: string | null
  /** BUG-256: the project's org name, for "Open in <org>"; null for jobs and when unknown. */
  orgName: string | null
  entityKey: string | null
  /** bulk_cases: copy, move, archive… (BUG-231 links copy and move only). */
  action?: string | null
  /** BUG-231: a copy, move or rollback job's result; absent on notifications written before it. */
  resultProjectKey?: string | null
  resultFolderId?: string | null
  artifactId?: string | null
  fileName?: string | null
  /** PRJA-4345: a milestone report's notification; it downloads through its own route, not an artifact. */
  milestoneReportId?: string | null
}

type ItemAction = { label: string; icon: string; run: () => Promise<void> | void }

function absoluteTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
}

function firstLine(text: string | null | undefined): string {
  return (text ?? '').split('\n')[0]?.trim() ?? ''
}

function mimeFor(fileName: string): string {
  if (fileName.endsWith('.csv')) return 'text/csv;charset=utf-8'
  if (fileName.endsWith('.html')) return 'text/html;charset=utf-8'
  return 'application/octet-stream'
}

function saveText(content: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mimeFor(fileName) }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function NotificationsPanel() {
  const {
    unreadCount,
    readCount,
    tab,
    setTab,
    pill,
    setPill,
    items,
    itemsLoaded,
    jobs,
    jobsLoaded,
    activeJobCount,
    markRead,
    markAllRead,
  } = useNotifications()
  const { closeNotifications, requestOpenImport, requestOpenFolder } = useFreshUI()
  const { activeProject, projects, notifyError } = useFresh()
  const goToProject = useGoToProject()
  const guardedRouter = useGuardedRouter()
  const confirmDiscard = useConfirmUnsaved()
  const pathname = usePathname()
  const { me } = useMe()
  const [expired, setExpired] = useState<Set<string>>(() => new Set())

  /** BUG-255: a Super Admin's job from another org than the one they're working in. */
  function otherOrg(orgSlug: string | null): string | null {
    if (!me?.isSuperAdmin || !me.org || !orgSlug || orgSlug === me.org.slug) return null
    return orgSlug
  }

  /**
   * Same-project links use the guarded router; another project goes through the switcher's guards.
   * BUG-255: a link into another org (Super Admins only) carries `?org=` and loads the page afresh,
   * so ProjectRouteSync switches org first instead of opening the same key in the current org.
   * BUG-280: `openFolder` (a copy or move job's result folder) is asked for only once the navigation goes
   * ahead; into another org it travels in the link (`openFolder=`), since the org switch reloads the page.
   */
  function navigate(href: string, projectKey: string | null, orgSlug: string | null, openFolder?: { folderId: string; projectKey: string }) {
    closeNotifications()
    const targetOrg = otherOrg(orgSlug)
    const askOpenFolder = () => {
      if (openFolder) requestOpenFolder(openFolder.folderId, openFolder.projectKey)
    }
    if (targetOrg) {
      const url = new URL(href, window.location.origin)
      if (openFolder) url.searchParams.set(OPEN_FOLDER_PARAM, openFolder.folderId)
      const target = url.pathname + withOrgParam(url.search, targetOrg) + url.hash
      const run = () => window.location.assign(target)
      // The import prompt first; confirming it goes without asking again (as useSwitchOrg does).
      if (confirmDiscard(run, IMPORT_SWITCH_PROMPT)) {
        if (confirmDiscard(run)) run()
      }
      return
    }
    if (!projectKey || projectKey === activeProject.key) {
      // The project you are on: if the unsaved prompt is cancelled the request stays, for this same project.
      askOpenFolder()
      guardedRouter.push(href)
      return
    }
    const target = projects.find((p) => p.key === projectKey)
    goToProject(href, target?.id, askOpenFolder)
  }

  /** Open import for a running or failed import: only in the current project, never another org's (Super Admins). */
  function openImportAction(subject: ActionSubject): ItemAction | null {
    if (!subject.jobId || subject.projectKey !== activeProject.key || otherOrg(subject.orgSlug)) return null
    const jobId = subject.jobId
    return {
      label: 'Open import',
      icon: 'ti-external-link',
      run: () => {
        requestOpenImport(jobId)
        closeNotifications()
        const module = pathname.split('/').filter(Boolean)[1]
        if (module !== 'testcases') guardedRouter.push(projectPath(activeProject.key, 'cases'))
      },
    }
  }

  function actionFor(subject: ActionSubject, notificationId?: string): ItemAction | null {
    const key = subject.projectKey
    if (subject.kind === 'export') {
      const milestoneReportId = subject.milestoneReportId ?? null
      if (!milestoneReportId && (!subject.artifactId || !subject.projectId || !subject.fileName)) return null
      if (notificationId && expired.has(notificationId)) return null
      // BUG-256: another org's export can't be fetched from the org a Super Admin is in. Open that
      // org's project first (BUG-255's ?org= link); the same notification then offers Download.
      if (otherOrg(subject.orgSlug)) {
        if (!key) return null
        return {
          label: subject.orgName ? `Open in ${subject.orgName}` : 'Open in its organisation',
          icon: 'ti-building',
          run: () => navigate(projectPath(key), key, subject.orgSlug),
        }
      }
      // PRJA-4345: a milestone report downloads by navigating to Testlane's route (a 302 to the file), from the
      // notification's own project; the server re-checks access.
      if (milestoneReportId) {
        const reportProjectId = subject.projectId
        if (!reportProjectId) return null
        return {
          label: 'Download',
          icon: 'ti-download',
          run: async () => {
            try {
              const outcome = await downloadMilestoneReport(reportProjectId, milestoneReportId)
              if (outcome === 'expired') {
                if (notificationId) setExpired((prev) => new Set(prev).add(notificationId))
                notifyError(MILESTONE_REPORT_EXPIRED_MESSAGE)
              }
            } catch (err) {
              notifyError(`Download failed: ${err instanceof Error ? err.message : 'try again'}`)
            }
          },
        }
      }
      // Checked non-null above for a non-milestone export.
      const projectId = subject.projectId as string
      const artifactId = subject.artifactId as string
      const fileName = subject.fileName as string
      return {
        label: 'Download',
        icon: 'ti-download',
        run: async () => {
          try {
            saveText(await fetchRealExportContent(projectId, artifactId), fileName)
          } catch (err) {
            if (err instanceof TestlaneApiError && err.code === 'ARTIFACT_NOT_FOUND' && notificationId) {
              setExpired((prev) => new Set(prev).add(notificationId))
              return
            }
            notifyError(`Download failed: ${err instanceof Error ? err.message : 'try the export again'}`)
          }
        },
      }
    }
    if (subject.kind === 'active') {
      const isImport = subject.jobType === 'import_run' || subject.jobType === 'import_rollback'
      return isImport ? openImportAction(subject) : null
    }
    // PRJA-4345: a failed milestone report opens Reports › Generated in its project.
    if (subject.kind === 'failed' && subject.milestoneReportId && key) {
      return {
        label: 'Open Generated',
        icon: 'ti-flag',
        run: () => navigate(`${projectPath(key, 'reports')}?view=generated`, key, subject.orgSlug),
      }
    }
    // BUG-549: a failed import reopens its result screen (row errors, Finish choices) in the Import dialog.
    // A failed rollback stays without an action: its dialog shows only the error.
    if (subject.kind === 'failed') return subject.jobType === 'import_run' ? openImportAction(subject) : null
    if (subject.kind !== 'succeeded' || !key) return null
    // BUG-231: a finished copy or move opens its folder (or Test Cases) in the result project.
    const openResult = (): ItemAction | null => {
      const resultKey = subject.resultProjectKey
      if (!resultKey) return null
      const folderId = subject.resultFolderId ?? null
      return {
        label: folderId ? 'Open folder' : 'Open Test Cases',
        icon: folderId ? 'ti-folder' : 'ti-file-description',
        run: () => {
          navigate(projectPath(resultKey, 'cases'), resultKey, subject.orgSlug, folderId ? { folderId, projectKey: resultKey } : undefined)
        },
      }
    }
    switch (subject.jobType) {
      case 'import_run': {
        if ((subject.errorCount ?? 0) > 0 && subject.jobId) {
          const jobId = subject.jobId
          return {
            label: 'Export errors',
            icon: 'ti-file-download',
            run: async () => {
              try {
                const job = await fetchBulkJob(jobId)
                // BUG-338: the full list from the Import history report when this reader may download it.
                if (job.reportId) await downloadImportHistoryReport(job.reportId)
                else downloadImportErrorCsv(job.progressPayload?.errors ?? [])
              } catch (err) {
                notifyError(`Couldn't export the errors: ${err instanceof Error ? err.message : 'try again'}`)
              }
            },
          }
        }
        return { label: 'Open Test Cases', icon: 'ti-file-description', run: () => navigate(projectPath(key, 'cases'), key, subject.orgSlug) }
      }
      case 'run_create':
      case 'run_duplicate':
      case 'bulk_add_to_run':
      case 'automation_ingest':
        if (!subject.entityKey) return null
        return { label: 'Open run', icon: 'ti-player-play', run: () => navigate(testRunPath(key, subject.entityKey!), key, subject.orgSlug) }
      case 'plan_set_cases':
        if (!subject.entityKey) return null
        return { label: 'Open plan', icon: 'ti-clipboard-list', run: () => navigate(planPath(key, subject.entityKey!), key, subject.orgSlug) }
      case 'bulk_cases':
        return subject.action === 'copy' || subject.action === 'move' ? openResult() : null
      case 'import_rollback':
        return openResult()
      // BUG-274: a finished project clone opens Test Cases in the new project.
      case 'project_clone':
        return openResult()
      default:
        return null
    }
  }

  function notificationSubject(n: ServerNotification): ActionSubject {
    return {
      kind: n.type === 'export_ready' ? 'export' : n.type === 'job_failed' ? 'failed' : 'succeeded',
      jobId: n.payload.jobId ?? n.bulkJobId,
      jobType: n.payload.jobType ?? null,
      errorCount: n.payload.errorCount ?? null,
      projectId: n.projectId,
      projectKey: n.projectKey ?? n.payload.projectKey ?? null,
      orgSlug: n.orgSlug ?? null,
      orgName: n.orgName ?? null,
      entityKey: n.payload.entityKey ?? null,
      action: n.payload.action ?? null,
      resultProjectKey: n.payload.resultProjectKey ?? null,
      resultFolderId: n.payload.resultFolderId ?? null,
      artifactId: n.payload.artifactId ?? null,
      fileName: n.payload.fileName ?? null,
      milestoneReportId: n.payload.milestoneReportId ?? null,
    }
  }

  function jobSubject(j: BulkJobListItem): ActionSubject {
    return {
      kind: j.status === 'succeeded' ? 'succeeded' : j.status === 'failed' ? 'failed' : 'active',
      jobId: j.id,
      jobType: j.jobType,
      errorCount: j.errorCount,
      projectId: j.projectId,
      projectKey: j.projectKey,
      orgSlug: j.orgSlug,
      orgName: null,
      entityKey: j.entityKey,
      action: j.action,
      resultProjectKey: j.resultProjectKey,
      resultFolderId: j.resultFolderId,
    }
  }

  function renderAction(action: ItemAction | null, onBefore?: () => void) {
    if (!action) return null
    return (
      <button
        type="button"
        className="ntf-action"
        onClick={(event: MouseEvent) => {
          event.stopPropagation()
          onBefore?.()
          void action.run()
        }}
      >
        <i className={`ti ${action.icon}`} aria-hidden />
        {action.label}
      </button>
    )
  }

  function renderNotification(n: ServerNotification) {
    const subject = notificationSubject(n)
    const unread = !n.readAt
    // PRJA-4345: a milestone report's file lives until its own `expiresAt` (7 days), not the 30-minute export TTL.
    const isMilestoneReport = Boolean(subject.milestoneReportId)
    const isExpired =
      subject.kind === 'export' &&
      (expired.has(n.id) ||
        (isMilestoneReport
          ? Boolean(n.payload.expiresAt) && Date.now() > new Date(n.payload.expiresAt as string).getTime()
          : Date.now() - new Date(n.createdAt).getTime() > EXPORT_TTL_MS))
    const action = isExpired ? null : actionFor(subject, n.id)
    const failed = n.type === 'job_failed'
    const icon = n.type === 'export_ready' ? 'ti-download' : failed ? 'ti-alert-triangle' : 'ti-check'
    const otherProject =
      subject.projectKey && (subject.projectKey !== activeProject.key || otherOrg(subject.orgSlug)) ? subject.projectKey : null
    const open = () => {
      if (unread) void markRead(n.id)
    }
    return (
      <div
        key={n.id}
        className={`ntf-item${unread ? ' unread' : ''}`}
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          open()
        }}
      >
        <span className={`ntf-icon ${failed ? 'fail' : n.type === 'export_ready' ? 'info' : 'ok'}`} aria-hidden>
          <i className={`ti ${icon}`} />
        </span>
        <div className="ntf-body">
          <div className="ntf-title">{n.title}</div>
          <div className="ntf-status">
            <span className={failed ? 'ntf-st-fail' : 'ntf-st-ok'}>{failed ? 'Failed' : 'Completed'}</span>
            {otherProject ? <span className="ntf-proj">{otherProject}</span> : null}
          </div>
          {failed && n.payload.error ? <div className="ntf-error">{firstLine(n.payload.error)}</div> : null}
          {isExpired ? <div className="ntf-expired">{isMilestoneReport ? 'Expired: generate it again' : 'Expired: export again'}</div> : null}
          {renderAction(action, open)}
        </div>
        <div className="ntf-meta">
          <time dateTime={n.createdAt} title={absoluteTime(n.createdAt)}>
            {formatRelativeTime(n.createdAt)}
          </time>
          {unread ? <span className="ntf-unread-dot" aria-label="Unread" /> : null}
        </div>
      </div>
    )
  }

  function renderJob(j: BulkJobListItem) {
    const subject = jobSubject(j)
    const action = actionFor(subject)
    const running = j.status === 'running'
    // WI-116: a copy or Clone job builds hidden; its message says when the copies appear, or that none were kept.
    const isCopyJob = j.jobType === 'bulk_cases' && j.action === 'copy'
    const statusLabel =
      j.status === 'queued' ? 'Queued' : running ? 'Processing' : j.status === 'succeeded' ? 'Completed' : 'Failed'
    const statusClass =
      j.status === 'queued' ? 'ntf-st-queued' : running ? 'ntf-st-run' : j.status === 'succeeded' ? 'ntf-st-ok' : 'ntf-st-fail'
    const icon =
      j.status === 'queued' ? 'ti-clock' : running ? 'ti-loader-2' : j.status === 'succeeded' ? 'ti-check' : 'ti-alert-triangle'
    const percent =
      j.total && j.total > 0 && j.processed !== null ? Math.min(100, Math.round((j.processed / j.total) * 100)) : null
    const otherProject = j.projectKey !== activeProject.key || otherOrg(j.orgSlug) ? j.projectKey : null
    const when = j.finishedAt ?? j.startedAt ?? j.createdAt
    return (
      <div key={j.id} className="ntf-item job">
        <span className={`ntf-icon ${statusClass.replace('ntf-st-', '')}`} aria-hidden>
          <i className={`ti ${icon}`} />
        </span>
        <div className="ntf-body">
          <div className="ntf-title">{j.label}</div>
          <div className="ntf-status">
            <span className={statusClass}>{statusLabel}</span>
            {j.entityKey ? <span className="ntf-proj">{j.entityKey}</span> : null}
            {/* WI-102: a project delete names its project; the key may already be free for reuse. */}
            {j.jobType === 'project_delete' ? (
              <span className="ntf-proj">{j.projectName}</span>
            ) : otherProject ? (
              <span className="ntf-proj">{otherProject}</span>
            ) : null}
          </div>
          {running || j.status === 'queued' ? (
            <div className="ntf-progress">
              <div
                className="ntf-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
              >
                <div className="ntf-progress-fill" style={{ width: `${percent ?? 0}%` }} />
              </div>
              {(j.jobType === 'project_delete' ||
                j.jobType === 'run_purge' ||
                j.jobType === 'automation_ingest' ||
                j.jobType === 'project_clone' ||
                isCopyJob) &&
              j.message ? (
                <div className="ntf-progress-text">{j.message}</div>
              ) : null}
              {j.total ? (
                <div className="ntf-progress-text">
                  {(j.processed ?? 0).toLocaleString('en-GB')} of {j.total.toLocaleString('en-GB')}
                </div>
              ) : null}
            </div>
          ) : null}
          {/* WI-116: a failed copy built nothing that stays; its message says so. */}
          {j.status === 'failed' && isCopyJob && j.message ? <div className="ntf-error">{j.message}</div> : null}
          {j.status === 'failed' && j.lastError ? <div className="ntf-error">{firstLine(j.lastError)}</div> : null}
          {renderAction(action)}
        </div>
        <div className="ntf-meta">
          <time dateTime={when} title={absoluteTime(when)}>
            {formatRelativeTime(when)}
          </time>
        </div>
      </div>
    )
  }

  const onNotifications = tab === 'notifications'

  return (
    <div className="ntf-panel" role="dialog" aria-label="Notifications and background jobs">
      <div className="ntf-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={onNotifications}
          className={`ntf-tab${onNotifications ? ' on' : ''}`}
          onClick={() => setTab('notifications')}
        >
          Notifications <b>{unreadCount}</b>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!onNotifications}
          className={`ntf-tab${!onNotifications ? ' on' : ''}`}
          onClick={() => setTab('jobs')}
        >
          Background Jobs <b>{activeJobCount}</b>
        </button>
      </div>
      {onNotifications ? (
        <div className="ntf-toolbar">
          <div className="ntf-pills">
            <button
              type="button"
              className={`ntf-pill${pill === 'unread' ? ' on' : ''}`}
              aria-pressed={pill === 'unread'}
              onClick={() => setPill('unread')}
            >
              Unread <span>{unreadCount}</span>
            </button>
            <button
              type="button"
              className={`ntf-pill${pill === 'read' ? ' on' : ''}`}
              aria-pressed={pill === 'read'}
              onClick={() => setPill('read')}
            >
              Read <span>{readCount}</span>
            </button>
          </div>
          <button
            type="button"
            className="ntf-mark-all"
            disabled={unreadCount === 0}
            onClick={() => void markAllRead()}
          >
            Mark all as read
          </button>
        </div>
      ) : null}
      <div className="ntf-list">
        {onNotifications ? (
          !itemsLoaded ? (
            <div className="ntf-loading">Loading…</div>
          ) : items.length === 0 ? (
            <div className="ntf-empty">
              <span className="ntf-empty-bell" aria-hidden>
                <i className="ti ti-bell" />
              </span>
              Notifications will be here
            </div>
          ) : (
            items.map(renderNotification)
          )
        ) : !jobsLoaded ? (
          <div className="ntf-loading">Loading…</div>
        ) : jobs.length === 0 ? (
          <div className="ntf-empty">
            <span className="ntf-empty-bell" aria-hidden>
              <i className="ti ti-list-check" />
            </span>
            No background jobs yet
          </div>
        ) : (
          jobs.map(renderJob)
        )}
      </div>
    </div>
  )
}
