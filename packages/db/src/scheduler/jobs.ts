/**
 * Scheduler job registry (WI-08, WI-09, WI-10).
 *
 * Every background job POST /api/scheduler/tick runs, with how often it is due
 * and how long a claim holds it. The tick claims due jobs in scheduler_jobs
 * (see ./tick.ts) and runs each one after the HTTP response.
 *
 * The per-job shared-secret routes (/api/mail/drain, /api/bulk-jobs/drain, …)
 * stay as manual triggers. The recycle-bin purge is deliberately not here:
 * the deployment guide says not to wire it.
 */
import { BounceConfigError, loadBounceImapConfig, type BounceImapConfig } from '../mail/bounce-config'
import { runAutomationRetention } from '../../services/AutomationRetentionService'
import { scanBounces } from '../../services/BounceService'
import { kickDrainBulkJobs } from '../../services/BulkJobService'
import { scanDefectIntake } from '../../services/DefectIntakeService'
import { drainOutbox } from '../../services/EmailService'
import { HELP_SYNC_JOB_KEY, HELP_SYNC_LEASE_MINUTES, runScheduledHelpSync } from '../../services/HelpService'
import { cleanupImportReports } from '../../services/ImportReportService'
import { cleanupMilestoneReports } from '../../services/milestone-report/objects'
import { scanPasswordExpiryWarnings } from '../../services/PasswordExpiryService'
import { closeDueResolvedTickets } from '../../services/SupportTicketService'
import { scanReplies } from '../../services/ReplyService'
import { fireDueScheduledRuns } from '../../services/ScheduledRunService'

/** What a job reports back; a job that throws is recorded as `error`. */
export interface SchedulerJobOutcome {
  status: 'ok' | 'skipped'
  /** Counts only: stored as last_result, so never addresses or bodies. */
  result?: unknown
}

export interface SchedulerJobDefinition {
  key: string
  /** Due again this many minutes after its last start (less a 10-second grace). */
  everyMinutes: number
  /** A claim blocks other ticks for this long, or until the job finishes. */
  leaseMinutes: number
  run: () => Promise<SchedulerJobOutcome>
}

/**
 * The three IMAP jobs load their config as their routes do: no config means
 * `skipped`; a BounceConfigError (set but invalid) is thrown, so the runner
 * records `error` with its message (variable names only, no values).
 */
async function runImapScan(
  scan: (config: BounceImapConfig) => Promise<unknown>,
): Promise<SchedulerJobOutcome> {
  let config: BounceImapConfig | null
  try {
    config = loadBounceImapConfig()
  } catch (err) {
    if (err instanceof BounceConfigError) {
      throw new Error(`IMAP config invalid: ${err.missing.join(', ')}`)
    }
    throw err
  }
  if (!config) return { status: 'skipped', result: { reason: 'imap_not_configured' } }
  return { status: 'ok', result: await scan(config) }
}

export const SCHEDULER_JOBS: readonly SchedulerJobDefinition[] = [
  {
    key: 'bulk-jobs.drain',
    everyMinutes: 1,
    leaseMinutes: 30,
    // Shares the in-process drain chain with the enqueue kicks. It logs and
    // swallows its own errors, so a failed drain records as `ok`.
    run: async () => {
      await kickDrainBulkJobs()
      return { status: 'ok' }
    },
  },
  {
    key: 'mail.drain',
    everyMinutes: 1,
    leaseMinutes: 10,
    run: async () => {
      const result = await drainOutbox({ limit: 50 })
      return { status: result.configured ? 'ok' : 'skipped', result }
    },
  },
  {
    key: 'mail.scan-defects',
    everyMinutes: 5,
    leaseMinutes: 15,
    run: () => runImapScan((config) => scanDefectIntake(config)),
  },
  {
    key: 'mail.scan-replies',
    everyMinutes: 15,
    leaseMinutes: 15,
    run: () => runImapScan((config) => scanReplies(config)),
  },
  {
    key: 'mail.scan-bounces',
    everyMinutes: 60,
    leaseMinutes: 15,
    run: () => runImapScan((config) => scanBounces(config)),
  },
  {
    key: 'mail.password-expiry',
    everyMinutes: 1440,
    leaseMinutes: 30,
    run: async () => ({ status: 'ok', result: await scanPasswordExpiryWarnings() }),
  },
  {
    key: 'import-reports.cleanup',
    everyMinutes: 1440,
    leaseMinutes: 30,
    run: async () => ({ status: 'ok', result: await cleanupImportReports() }),
  },
  {
    // WI-39: due schedules create their runs on the server, once per slot.
    key: 'scheduled-runs.fire',
    everyMinutes: 1,
    leaseMinutes: 30,
    run: async () => ({ status: 'ok', result: await fireDueScheduledRuns({ trigger: 'scheduler' }) }),
  },
  {
    // WI-158b (B4): automated runs older than their retention period go to the Recycle Bin, pinned ones stay.
    // `skipped` while no org or source has a period set (Off is the default).
    key: 'automation.retention',
    everyMinutes: 1440,
    leaseMinutes: 30,
    run: () => runAutomationRetention({ limit: 500 }),
  },
  {
    // N-WI-12: copy the Testlane book's pages tagged `testlane-help` (and their images and videos) into Help. `skipped`
    // while the BOOKSTACK_* variables are unset. The lease covers a slow sync of videos and renews after each page;
    // a Super Admin's Sync now claims the same lease (services/HelpService.ts).
    key: HELP_SYNC_JOB_KEY,
    everyMinutes: 60,
    leaseMinutes: HELP_SYNC_LEASE_MINUTES,
    run: runScheduledHelpSync,
  },
  {
    // PRJA-4345: milestone report files are deleted 7 days after they finished (the row says Expired), rows 90 days
    // after they were made.
    key: 'milestone-reports.cleanup',
    everyMinutes: 60,
    leaseMinutes: 10,
    run: async () => ({ status: 'ok', result: await cleanupMilestoneReports() }),
  },
  {
    // N-WI-22: resolved support tickets close themselves 7 calendar days after Resolved, up to 500 a run. getTicket
    // and listTickets close due tickets too, so tickets close even where the tick doesn't run. Lease < interval.
    key: 'support.auto-close',
    everyMinutes: 60,
    leaseMinutes: 10,
    run: async () => ({ status: 'ok', result: await closeDueResolvedTickets({ limit: 500 }) }),
  },
]
