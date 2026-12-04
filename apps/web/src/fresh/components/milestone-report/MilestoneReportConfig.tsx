'use client'

import { formatCount } from '../../data/bulk-cases'
import type { ReportFilterCondition, RunReportOptions } from '../../data/report-options'
import { ReportContentOptions } from '../CreateReportDialog'
import { ReportFilterRows, type ReportFilterSources } from '../ReportFilterRows'
import {
  MILESTONE_REPORT_FORMAT_INFO,
  MILESTONE_REPORT_FORMATS,
  type MilestoneReportFormat,
} from '@/lib/testlane/milestone-report-client'
import { MILESTONE_REPORT_RUNS_MAX, type MilestoneOption, type MilestoneRunOption } from '@/lib/testlane/milestone-report-sources'

const RUN_STATUS_LABEL: Record<MilestoneRunOption['status'], string> = { active: 'Active', sealed: 'Closed', archived: 'Archived' }

export interface MilestoneReportConfigState {
  milestoneId: string
  runIds: Set<string>
  options: RunReportOptions
  filtered: boolean
  conditions: ReportFilterCondition[]
  additionalOn: boolean
  additionalText: string
  fieldsOn: boolean
  format: MilestoneReportFormat
}

/**
 * PRJA-4345: the dialog's left column. Milestone, its runs (all ticked), Include (all results or a filter, WI-160's
 * filter rows), WI-160's content options, and the format.
 */
export function MilestoneReportConfig({
  milestones,
  milestonesLoading,
  milestonesError,
  runs,
  runsLoading,
  runsError,
  state,
  onMilestoneChange,
  patch,
  sources,
  runsFieldError = null,
}: {
  milestones: MilestoneOption[]
  milestonesLoading: boolean
  milestonesError: string | null
  runs: MilestoneRunOption[]
  runsLoading: boolean
  runsError: string | null
  state: MilestoneReportConfigState
  onMilestoneChange: (id: string) => void
  patch: (p: Partial<MilestoneReportConfigState>) => void
  sources: ReportFilterSources
  /** The server's RUN_NOT_IN_MILESTONE message, shown under the run picker. */
  runsFieldError?: string | null
}) {
  const allTicked = runs.length > 0 && runs.every((r) => state.runIds.has(r.id))
  const toggleRun = (id: string) => {
    const next = new Set(state.runIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    patch({ runIds: next })
  }
  // Each format's result limit is the server's: the preview's `capExceeded` (and POST's 422) carries the number,
  // so nothing here hard-codes it.
  const capNote = state.options.caseDetails
    ? 'Each format has a limit on the results it lists; the preview says if this report is over it.'
    : 'With Test case details off the report is summaries only, with no result limit.'

  return (
    <div className="mr-config">
      <div className="exd-sec">
        <label className="exd-sec-lbl" htmlFor="mr-milestone">
          Milestone
        </label>
        {milestonesLoading ? (
          <div className="exd-dim">Loading milestones…</div>
        ) : milestonesError ? (
          <div className="exd-error mr-inline-error" role="alert">
            {milestonesError}
          </div>
        ) : milestones.length === 0 ? (
          <div className="mr-empty">This project has no milestones yet.</div>
        ) : (
          <select
            id="mr-milestone"
            className="crd-in mr-select"
            value={state.milestoneId}
            onChange={(e) => onMilestoneChange(e.target.value)}
          >
            <option value="">Choose a milestone…</option>
            {milestones.map((m) => (
              <option key={m.id} value={m.id} disabled={m.runCount === 0}>
                {m.ref} — {m.title}
                {m.status === 'closed' ? ' (Closed)' : ''}
                {m.runCount === 0 ? ' · No runs' : ''}
              </option>
            ))}
          </select>
        )}
      </div>

      {state.milestoneId ? (
        <div className="exd-sec">
          <div className="exd-sec-lbl">Test runs</div>
          {runsLoading ? (
            <div className="exd-dim">Loading runs…</div>
          ) : runsError ? (
            <div className="exd-error mr-inline-error" role="alert">
              {runsError}
            </div>
          ) : runs.length === 0 ? (
            <div className="mr-empty">This milestone has no runs to report on.</div>
          ) : (
            <>
              <div className={`crd-runs-wrap${runsFieldError ? ' mr-field-invalid' : ''}`} aria-invalid={runsFieldError ? true : undefined} aria-describedby={runsFieldError ? 'mr-runs-error' : undefined}>
                <table className="crd-runs">
                  <thead>
                    <tr>
                      <th style={{ width: 24 }}>
                        <input
                          type="checkbox"
                          aria-label="Select all test runs"
                          checked={allTicked}
                          onChange={() => patch({ runIds: allTicked ? new Set() : new Set(runs.map((r) => r.id)) })}
                        />
                      </th>
                      <th>ID</th>
                      <th>Title</th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Results</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Include ${r.runRef}`}
                            checked={state.runIds.has(r.id)}
                            onChange={() => toggleRun(r.id)}
                          />
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>{r.runRef}</td>
                        <td>{r.title}</td>
                        <td>{RUN_STATUS_LABEL[r.status]}</td>
                        <td style={{ textAlign: 'right' }}>{formatCount(r.resultCount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {runsFieldError ? (
                <div id="mr-runs-error" className="exd-error mr-inline-error" role="alert">
                  {runsFieldError}
                </div>
              ) : null}
              <div className="exd-dim">
                {formatCount(state.runIds.size)} of {formatCount(runs.length)} runs chosen
                {state.runIds.size > MILESTONE_REPORT_RUNS_MAX ? ` · at most ${MILESTONE_REPORT_RUNS_MAX} per report` : ''}
              </div>
            </>
          )}
        </div>
      ) : null}

      <div className="exd-sec">
        <div className="exd-sec-lbl">Include</div>
        <label className="exd-radio">
          <input type="radio" name="mr-include" checked={!state.filtered} onChange={() => patch({ filtered: false })} />
          <span>All results</span>
        </label>
        <label className="exd-radio">
          <input
            type="radio"
            name="mr-include"
            checked={state.filtered}
            onChange={() =>
              patch({
                filtered: true,
                conditions: state.conditions.length === 0 ? [{ field: 'result', op: 'eq', value: '' }] : state.conditions,
              })
            }
          />
          <span>Only results matching a filter</span>
        </label>
        {state.filtered ? (
          <ReportFilterRows conditions={state.conditions} onChange={(conditions) => patch({ conditions })} sources={sources} />
        ) : null}
      </div>

      <ReportContentOptions
        options={state.options}
        setOptions={(options) => patch({ options })}
        additionalOn={state.additionalOn}
        setAdditionalOn={(additionalOn) => patch({ additionalOn })}
        additionalText={state.additionalText}
        setAdditionalText={(additionalText) => patch({ additionalText })}
        fieldsOn={state.fieldsOn}
        setFieldsOn={(fieldsOn) => patch({ fieldsOn })}
        customFields={sources.customFields}
        runDescriptionLabel="Test run descriptions"
      />

      <div className="exd-sec">
        <div className="exd-sec-lbl" id="mr-format-lbl">
          Format
        </div>
        <div className="exd-seg mr-format" role="radiogroup" aria-labelledby="mr-format-lbl">
          {MILESTONE_REPORT_FORMATS.map((f) => (
            <label key={f} className={`exd-seg-btn mr-format-opt${state.format === f ? ' on' : ''}`}>
              <input
                type="radio"
                name="mr-format"
                className="mr-sr-only"
                value={f}
                checked={state.format === f}
                onChange={() => patch({ format: f })}
              />
              {MILESTONE_REPORT_FORMAT_INFO[f].label}
            </label>
          ))}
        </div>
        <div className="exd-dim">{MILESTONE_REPORT_FORMAT_INFO[state.format].description}</div>
        <div className="exd-dim">{capNote}</div>
      </div>
    </div>
  )
}
