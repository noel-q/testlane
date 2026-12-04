'use client'

import { useState } from 'react'
import { composerModeAfterSend, composerSendLabel, DEFAULT_COMPOSER_MODE, type ComposerMode } from './desk-rules'

/**
 * N-WI-22: the composer. **Note is the default, every time**: it opens as a note and goes back to a
 * note after each send, so nothing reaches the reporter by mistake. No remembered mode and no
 * keyboard shortcut that sends.
 */
export function TicketComposer({
  canReply,
  canNote,
  busy,
  onSend,
}: {
  canReply: boolean
  canNote: boolean
  busy: boolean
  onSend: (mode: ComposerMode, body: string) => Promise<boolean>
}) {
  const [mode, setMode] = useState<ComposerMode>(DEFAULT_COMPOSER_MODE)
  const [body, setBody] = useState('')
  const modes: { id: ComposerMode; label: string; on: boolean }[] = [
    { id: 'note', label: 'Internal note', on: canNote },
    { id: 'reply', label: 'Reply to reporter', on: canReply },
    { id: 'rca', label: 'RCA draft', on: canNote },
  ]

  async function send() {
    const text = body.trim()
    if (!text || busy) return
    if (await onSend(mode, text)) {
      setBody('')
      setMode(composerModeAfterSend(mode))
    }
  }

  return (
    <div className={`composer composer-${mode}`} data-mode={mode}>
      <div className="composer-modes" role="radiogroup" aria-label="What to send">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={mode === m.id}
            className={`composer-mode${mode === m.id ? ' on' : ''}`}
            disabled={!m.on || busy}
            onClick={() => setMode(m.id)}
          >
            {m.id === 'note' || m.id === 'rca' ? <i className="ti ti-lock" aria-hidden /> : <i className="ti ti-send" aria-hidden />}
            {m.label}
          </button>
        ))}
      </div>
      <textarea
        aria-label={mode === 'reply' ? 'Reply to the reporter' : mode === 'rca' ? 'RCA draft' : 'Internal note'}
        className="composer-text"
        rows={4}
        maxLength={20000}
        placeholder={
          mode === 'reply'
            ? 'The reporter will see this and get an email.'
            : mode === 'rca'
              ? 'Root cause and corrective action. A lead approves it before the reporter sees it.'
              : 'Only support sees notes.'
        }
        value={body}
        disabled={busy}
        onChange={(e) => setBody(e.target.value)}
      />
      <div className="composer-foot">
        <span className="composer-hint">
          {mode === 'reply' ? 'Visible to the reporter' : 'Internal: the reporter never sees this'}
        </span>
        <button type="button" className={`btn ${mode === 'reply' ? 'btn-p' : 'btn-warn'}`} disabled={busy || !body.trim()} onClick={() => void send()}>
          {composerSendLabel(mode)}
        </button>
      </div>
    </div>
  )
}
