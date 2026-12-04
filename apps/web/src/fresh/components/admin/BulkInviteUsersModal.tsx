'use client'

/**
 * WI-111: Admin › Users, Invite from CSV. Three steps in one modal, the Test Cases import's shape: upload a CSV
 * (or download the template), preview every row's status as the server answers it (`validateOnly`), then invite
 * the rows that passed in chunks of 25 and show one outcome per row, with the failed rows and (silent invites)
 * the one-time passwords as downloads. The browser only reads the file; every rule is the server's.
 */

import { useCallback, useRef, useState } from 'react'
import Papa from 'papaparse'
import { csvCell } from '@testlane/db/utils/csv'
import { useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import {
  bulkInviteRealUsers,
  type BulkInviteItem,
  type BulkInviteRowInput,
} from '@/lib/testlane/user-client'
import { AdminModal, AdminTable } from './admin-ui'

const GUARD_ID = 'admin-bulk-invite'
/** Silent-invite passwords not yet downloaded: they can't be shown again. */
const PASSWORDS_GUARD_ID = 'admin-bulk-invite-passwords'
/** Rows one upload may hold; the server validates up to this many in one request. */
const MAX_FILE_ROWS = 500
/** Rows per invite request (the server takes up to 50): bcrypt makes each row about ¼ s. */
const CHUNK_SIZE = 25
const TEMPLATE_HEADERS = ['email', 'first name', 'last name', 'role', 'projects']
const TEMPLATE_EXAMPLE = ['jane.smith@example.com', 'Jane', 'Smith', 'Editor', 'DP;QA']

type Field = 'email' | 'firstName' | 'lastName' | 'role' | 'projects'
/** Header matching ignores case, spaces and underscores (`First Name`, `first_name`, `firstname`). */
const HEADER_FIELDS: Record<string, Field> = {
  email: 'email',
  firstname: 'firstName',
  lastname: 'lastName',
  role: 'role',
  projects: 'projects',
}

interface FileRow {
  /** The row's number in the file: the header is row 1. */
  index: number
  cells: string[]
  input: BulkInviteRowInput
  /** The projects cell as written, for the table. */
  projectsText: string
}

interface ParsedFile {
  name: string
  headers: string[]
  rows: FileRow[]
}

/** A row's outcome on screen: the server's item, or a chunk that never reached it. */
type RowOutcome = BulkInviteItem | { index: number; status: 'not_sent'; message: string }

/** The results file: cells through the shared writer (`@testlane/db/utils/csv`, BUG-221), formula cells guarded. */
function buildCsv(header: string[], rows: string[][]): string {
  return [header, ...rows].map((cells) => cells.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

function downloadCsv(fileName: string, content: string): void {
  // A BOM so Excel reads the file as UTF-8.
  const blob = new Blob(['﻿', content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  URL.revokeObjectURL(url)
}

function normalizeHeader(header: string): string {
  return header.replace(/^﻿/, '').trim().toLowerCase().replace(/[\s_]+/g, '')
}

/** The file's rows, or the reason the file is refused before anything is sent. */
function readFile(name: string, data: string[][]): ParsedFile | { error: string } {
  const [rawHeaders, ...body] = data
  if (!rawHeaders) return { error: 'The file is empty. It needs a header row and at least one row.' }
  const headers = rawHeaders.map((h, i) => (i === 0 ? h.replace(/^﻿/, '') : h).trim())
  const columns = new Map<Field, number>()
  headers.forEach((header, i) => {
    const field = HEADER_FIELDS[normalizeHeader(header)]
    if (field && !columns.has(field)) columns.set(field, i)
  })
  if (!columns.has('email')) return { error: 'The file needs an `email` column.' }
  if (body.length === 0) return { error: 'The file has a header row but no rows to invite.' }
  if (body.length > MAX_FILE_ROWS) {
    return {
      error: `This file has ${body.length} rows; the limit is ${MAX_FILE_ROWS} per upload. Split it and upload each part.`,
    }
  }
  const cell = (cells: string[], field: Field) => {
    const i = columns.get(field)
    return i === undefined ? '' : (cells[i] ?? '').trim()
  }
  const rows = body.map((raw, i): FileRow => {
    const cells = raw.map((c) => (c ?? '').trim())
    const projectsText = cell(cells, 'projects')
    const projects = projectsText
      .split(';')
      .map((key) => key.trim())
      .filter((key) => key.length > 0)
    const role = cell(cells, 'role')
    return {
      index: i + 2,
      cells,
      projectsText,
      input: {
        index: i + 2,
        email: cell(cells, 'email'),
        firstName: cell(cells, 'firstName'),
        lastName: cell(cells, 'lastName'),
        ...(role ? { role } : {}),
        ...(projects.length > 0 ? { projects } : {}),
      },
    }
  })
  return { name, headers, rows }
}

function errorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'The request failed.'
}

/** A results row's status line. Passwords are never shown, only said to be in the download. */
function outcomeText(outcome: RowOutcome | undefined): { tone: 'ok' | 'error' | 'muted'; text: string } {
  if (!outcome) return { tone: 'muted', text: 'Waiting…' }
  if (outcome.status === 'not_sent') return { tone: 'error', text: `Not sent: ${outcome.message}` }
  if (outcome.status === 'error') return { tone: 'error', text: outcome.message ?? 'Refused.' }
  if (outcome.status === 'ok') return { tone: 'muted', text: 'Ready' }
  if (outcome.projectErrors && outcome.projectErrors.length > 0) {
    return { tone: 'error', text: `Created, project access failed: ${outcome.projectErrors.map((e) => e.key).join(', ')}` }
  }
  if (outcome.temporaryPassword) return { tone: 'ok', text: 'Created, password in the download' }
  if (outcome.inviteEmail === 'queued') return { tone: 'ok', text: 'Invited' }
  return { tone: 'ok', text: 'Created, no email' }
}

export function BulkInviteUsersModal({
  open,
  onClose,
  onInvited,
}: {
  open: boolean
  onClose: () => void
  /** After the last chunk: reload the list and say what happened. */
  onInvited: (summary: { invited: number; failed: number }) => void
}) {
  const [step, setStep] = useState<'upload' | 'preview' | 'results'>('upload')
  const [file, setFile] = useState<ParsedFile | null>(null)
  const [fileError, setFileError] = useState('')
  const [silentInvite, setSilentInvite] = useState(false)
  const [checking, setChecking] = useState(false)
  const [preview, setPreview] = useState<Map<number, BulkInviteItem>>(() => new Map())
  const [outcomes, setOutcomes] = useState<Map<number, RowOutcome>>(() => new Map())
  const [sent, setSent] = useState(0)
  const [inviting, setInviting] = useState(false)
  const [resultsDownloaded, setResultsDownloaded] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  /** Bumped on every reset or new file, so a Check rows answer that lands afterwards is dropped. */
  const checkSeq = useRef(0)
  /** Bumped on every reset or new file, so a file read that finishes afterwards is dropped (BUG-296). */
  const parseSeq = useRef(0)

  const readyRows = file ? file.rows.filter((row) => preview.get(row.index)?.status === 'ok') : []
  const problemRows = file ? file.rows.filter((row) => preview.get(row.index)?.status === 'error') : []
  const finished = step === 'results' && !inviting

  const reset = useCallback(() => {
    checkSeq.current += 1
    parseSeq.current += 1
    setStep('upload')
    setFile(null)
    setFileError('')
    setSilentInvite(false)
    setChecking(false)
    setPreview(new Map())
    setOutcomes(new Map())
    setSent(0)
    setInviting(false)
    setResultsDownloaded(false)
  }, [])

  const close = useCallback(() => {
    reset()
    onClose()
  }, [reset, onClose])

  // Before the invite starts, a loaded file is work the admin would lose.
  useUnsavedGuard({ id: GUARD_ID, label: 'Invite from CSV', dirty: open && step !== 'results' && file !== null })
  const guardedClose = useGuardedClose(close, GUARD_ID)
  // While inviting, nothing closes the modal; once the results are in, only Done does.
  const onModalClose = step === 'results' ? () => {} : guardedClose
  const passwordsPending =
    open && finished && !resultsDownloaded && [...outcomes.values()].some((o) => o.status === 'created' && Boolean(o.temporaryPassword))
  useUnsavedGuard({ id: PASSWORDS_GUARD_ID, label: 'the one-time passwords', dirty: passwordsPending })
  const guardedDone = useGuardedClose(close, PASSWORDS_GUARD_ID, {
    title: 'Passwords not downloaded',
    message: "The one-time passwords are only in Download results, and you haven't downloaded it. Close anyway?",
    subMessage: "They can't be shown again; you would have to set new passwords from each user's row.",
    cancelLabel: 'Keep open',
    confirmLabel: 'Close without them',
  })

  function chooseFile(chosen: File) {
    checkSeq.current += 1
    setChecking(false)
    setFileError('')
    setFile(null)
    setPreview(new Map())
    const seq = ++parseSeq.current
    Papa.parse<string[]>(chosen, {
      skipEmptyLines: 'greedy',
      complete: (results) => {
        // Cancelled, closed or another file chosen while it was read: drop it.
        if (seq !== parseSeq.current) return
        const parsed = readFile(chosen.name, results.data)
        if ('error' in parsed) setFileError(parsed.error)
        else setFile(parsed)
      },
      error: (err) => {
        if (seq !== parseSeq.current) return
        setFileError(`The file couldn't be read: ${err.message}`)
      },
    })
  }

  function downloadTemplate() {
    downloadCsv('bulk-invite-template.csv', buildCsv(TEMPLATE_HEADERS, [TEMPLATE_EXAMPLE]))
  }

  async function checkRows() {
    if (!file) return
    const seq = ++checkSeq.current
    setChecking(true)
    setFileError('')
    try {
      const result = await bulkInviteRealUsers({ validateOnly: true, silentInvite, rows: file.rows.map((r) => r.input) })
      // Cancelled, closed or another file chosen while it ran: the answer is for a dialog that's gone.
      if (seq !== checkSeq.current) return
      setPreview(new Map(result.items.map((item) => [item.index, item])))
      setStep('preview')
    } catch (err) {
      if (seq !== checkSeq.current) return
      setFileError(`The file couldn't be checked: ${errorMessage(err)}`)
    } finally {
      if (seq === checkSeq.current) setChecking(false)
    }
  }

  async function invite() {
    const rows = readyRows
    if (rows.length === 0) return
    setStep('results')
    setInviting(true)
    setSent(0)
    const next = new Map<number, RowOutcome>()
    setOutcomes(new Map(next))
    for (let start = 0; start < rows.length; start += CHUNK_SIZE) {
      const chunk = rows.slice(start, start + CHUNK_SIZE)
      try {
        // One chunk after another, never in parallel: the server hashes a password per row.
        const result = await bulkInviteRealUsers({ silentInvite, rows: chunk.map((r) => r.input) })
        for (const item of result.items) next.set(item.index, item)
      } catch (err) {
        const message = errorMessage(err)
        for (const row of rows.slice(start)) next.set(row.index, { index: row.index, status: 'not_sent', message })
        setOutcomes(new Map(next))
        break
      }
      setSent(Math.min(start + chunk.length, rows.length))
      setOutcomes(new Map(next))
    }
    setInviting(false)
    const invited = [...next.values()].filter((o) => o.status === 'created').length
    onInvited({ invited, failed: rows.length - invited })
  }

  /** The rows to fix, with the file's own columns plus `error`, ready to re-upload. */
  function downloadRows(fileName: string, rows: FileRow[], messageFor: (row: FileRow) => string) {
    if (!file) return
    downloadCsv(fileName, buildCsv([...file.headers, 'error'], rows.map((row) => [...file.headers.map((_, i) => row.cells[i] ?? ''), messageFor(row)])))
  }

  function downloadProblems() {
    downloadRows('bulk-invite-problems.csv', problemRows, (row) => preview.get(row.index)?.message ?? '')
  }

  const failedRows = readyRows.filter((row) => {
    const outcome = outcomes.get(row.index)
    return outcome?.status === 'error' || outcome?.status === 'not_sent'
  })

  function downloadFailed() {
    downloadRows('bulk-invite-failed-rows.csv', failedRows, (row) => {
      const outcome = outcomes.get(row.index)
      return outcome?.status === 'not_sent' ? `Not sent: ${outcome.message}` : outcome?.message ?? ''
    })
  }

  function downloadResults() {
    const items = readyRows.map((row) => ({ row, outcome: outcomes.get(row.index) }))
    const withPasswords = items.some(({ outcome }) => outcome?.status === 'created' && outcome.temporaryPassword)
    const header = ['row', 'email', 'name', 'role', 'projects', 'status', 'message', ...(withPasswords ? ['temporary password'] : [])]
    const lines = items.map(({ row, outcome }) => {
      const item = outcome && outcome.status !== 'not_sent' ? outcome : undefined
      const status = outcome?.status === 'created' ? 'created' : outcome?.status === 'not_sent' ? 'not sent' : outcome ? 'error' : 'not sent'
      return [
        String(row.index),
        item?.email ?? row.input.email,
        item?.name ?? `${row.input.firstName} ${row.input.lastName}`.trim(),
        item?.roleName ?? row.input.role ?? '',
        item ? item.projectKeys.join(';') : row.projectsText,
        status,
        outcomeText(outcome).text,
        ...(withPasswords ? [item?.temporaryPassword ?? ''] : []),
      ]
    })
    downloadCsv('bulk-invite-results.csv', buildCsv(header, lines))
    setResultsDownloaded(true)
  }

  const invitedCount = [...outcomes.values()].filter((o) => o.status === 'created').length
  const tableRows = step === 'results' ? readyRows : file?.rows ?? []
  const percent = readyRows.length > 0 ? Math.round((sent / readyRows.length) * 100) : 0

  const footer =
    step === 'upload' ? (
      <>
        <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
        <button type="button" className="btn btn-p" disabled={!file || checking} onClick={() => void checkRows()}>
          {checking ? 'Checking…' : 'Check rows'}
        </button>
      </>
    ) : step === 'preview' ? (
      <>
        <button type="button" className="btn" onClick={() => setStep('upload')}>Back</button>
        <button type="button" className="btn btn-p" disabled={readyRows.length === 0} onClick={() => void invite()}>
          Invite {readyRows.length} {readyRows.length === 1 ? 'user' : 'users'}
        </button>
      </>
    ) : inviting ? (
      <span className="admin-muted">Inviting… don&apos;t close this window</span>
    ) : (
      <button type="button" className="btn btn-p" onClick={guardedDone}>Done</button>
    )

  return (
    <AdminModal open={open} title="Invite from CSV" onClose={onModalClose} footer={footer}>
      {step === 'upload' ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <p className="admin-field-desc">
            One person per row. Columns: <strong>email</strong> (required), <strong>first name</strong>,{' '}
            <strong>last name</strong>, <strong>role</strong> (blank: Editor) and <strong>projects</strong> (project
            keys separated by <code>;</code>, <code>*</code> for every project, blank for none; ignored for
            Administrators). Up to {MAX_FILE_ROWS} rows. From Excel, use Save as → CSV UTF-8.
          </p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-p admin-btn-fit" onClick={() => fileInputRef.current?.click()}>
              {file ? 'Choose another file' : 'Choose file'}
            </button>
            <button type="button" className="btn admin-btn-fit" onClick={downloadTemplate}>
              Download template
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              hidden
              aria-label="CSV file"
              onChange={(event) => {
                const chosen = event.target.files?.[0]
                if (chosen) chooseFile(chosen)
                event.target.value = ''
              }}
            />
          </div>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12 }}>
            <input
              type="checkbox"
              checked={silentInvite}
              disabled={checking}
              onChange={(event) => setSilentInvite(event.target.checked)}
            />
            Silent invite (no email — creates dummy/internal account immediately), for every row in the file
          </label>
          {file ? (
            <p className="admin-saved" role="status" style={{ marginLeft: 0 }}>
              {file.name}: {file.rows.length} {file.rows.length === 1 ? 'row' : 'rows'} found
            </p>
          ) : null}
          {fileError ? <div className="admin-form-error" role="alert">{fileError}</div> : null}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 10 }}>
          {step === 'preview' ? (
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <strong role="status">
                {readyRows.length} {readyRows.length === 1 ? 'row' : 'rows'} ready · {problemRows.length} with problems
              </strong>
              {problemRows.length > 0 ? (
                <button type="button" className="btn admin-btn-fit" onClick={downloadProblems}>
                  Download problems
                </button>
              ) : null}
              {silentInvite ? <span className="admin-muted">Silent invite: no emails will be sent.</span> : null}
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              <div
                role="progressbar"
                aria-label="Invite progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                style={{ height: 8, borderRadius: 'var(--r-pill)', background: 'var(--border)', overflow: 'hidden' }}
              >
                <div style={{ height: '100%', width: `${percent}%`, background: 'var(--accent)', transition: 'width 160ms ease' }} />
              </div>
              {inviting ? (
                <span role="status">Inviting {sent} of {readyRows.length}…</span>
              ) : (
                <>
                  <strong role="status">
                    {invitedCount} invited · {readyRows.length - invitedCount} failed
                  </strong>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    {failedRows.length > 0 ? (
                      <button type="button" className="btn admin-btn-fit" onClick={downloadFailed}>
                        Download failed rows
                      </button>
                    ) : null}
                    <button type="button" className="btn admin-btn-fit" onClick={downloadResults}>
                      Download results
                    </button>
                  </div>
                  {silentInvite ? (
                    <span className="admin-field-desc">
                      The one-time passwords are in Download results and can&apos;t be shown again. Give them to
                      each person yourself.
                    </span>
                  ) : null}
                </>
              )}
            </div>
          )}
          {/* The table scrolls, not the dialog: up to 500 rows would push the footer off the screen. */}
          <div style={{ maxHeight: '45vh', overflow: 'auto' }}>
          <AdminTable>
            <thead>
              <tr>
                <th>Row</th>
                <th>Email</th>
                <th>Name</th>
                <th>Role</th>
                <th>Projects</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {tableRows.map((row) => {
                const item = preview.get(row.index)
                const shown = step === 'results' ? outcomeText(outcomes.get(row.index)) : outcomeText(item)
                const note = step === 'preview' && item?.status === 'ok' && item.projectsIgnored ? 'Project access: all' : null
                return (
                  <tr key={row.index}>
                    <td>{row.index}</td>
                    <td>{item?.email ?? row.input.email}</td>
                    <td>{item?.name ?? `${row.input.firstName} ${row.input.lastName}`.trim()}</td>
                    <td>{item?.roleName ?? row.input.role ?? ''}</td>
                    <td>{row.projectsText}</td>
                    <td>
                      <span className={shown.tone === 'error' ? 'admin-form-error' : shown.tone === 'ok' ? 'admin-saved' : undefined} style={shown.tone === 'muted' ? undefined : { marginLeft: 0, marginTop: 0 }}>
                        {step === 'preview' && item?.status === 'error' ? 'Problem' : shown.text}
                      </span>
                      {step === 'preview' && item?.status === 'error' ? (
                        <div className="admin-form-error">{item.message}</div>
                      ) : null}
                      {note ? <div className="admin-muted">{note}</div> : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </AdminTable>
          </div>
        </div>
      )}
    </AdminModal>
  )
}
