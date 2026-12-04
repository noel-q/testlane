'use client'

/**
 * Shared attachments panel for case detail + defect detail (Task 12).
 * Upload / list / preview / delete against AttachmentService (WI-92: files in
 * S3, uploaded through pre-signed URLs and read from the content route).
 */

import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type MutableRefObject } from 'react'
import {
  attachmentContentUrl,
  attachmentPreviewKind,
  deleteRealAttachment,
  fetchRealAttachments,
  formatAttachmentSize,
  type RealAttachment,
  type RealAttachmentEntityType,
  uploadRealAttachment,
} from '@/lib/testlane/attachment-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { ConfirmDialog } from './ConfirmDialog'
import { useDialog } from './useDialog'

/** A tile's icon: a photo for a previewable image, a play icon for a video (WI-158b), else a file. */
function tileIcon(contentType: string): string {
  const kind = attachmentPreviewKind(contentType)
  return kind === 'video' ? 'ti-player-play' : kind === 'image' ? 'ti-photo' : 'ti-file'
}

/** The browser's Fullscreen API is there and allowed (it isn't in some embedded views). */
function canFullscreen(): boolean {
  return typeof document !== 'undefined' && document.fullscreenEnabled === true
}

/** The server's limit as the panel words it: "100 MB", not "100.0 MB". */
function formatLimit(bytes: number): string {
  return formatAttachmentSize(bytes).replace(/\.0 (KB|MB)$/, ' $1')
}

export function EntityAttachmentsPanel({
  projectId,
  entityType,
  entityId,
  emptyHint = 'Drag and drop files here, or click to upload.',
  compact = false,
  readOnly = false,
  hideCompactAdd = false,
  inlineRow = false,
  openPickerRef,
  onCountChange,
}: {
  projectId: string
  entityType: RealAttachmentEntityType
  entityId: string
  emptyHint?: string
  /**
   * Step-evidence layout (Task 9 extension): small thumbnail strip instead of
   * the full list panel, plus paste-from-clipboard support. Reuses the same
   * upload/list/preview/delete calls as the case/defect panel — no second
   * attachment implementation.
   */
  compact?: boolean
  /** Viewing only — hides add/remove/paste/drop (e.g. a sealed run). Existing evidence stays visible/openable. */
  readOnly?: boolean
  /** Hide the 44px compact “+” control; the parent supplies an icon that calls `openPickerRef`. */
  hideCompactAdd?: boolean
  /**
   * The compact strip sits inside a labelled row (the execution panel's result Attachments row, WI-96): no
   * indent under a step number, and the panel fills the row, so paste and drop work there before the first file.
   */
  inlineRow?: boolean
  openPickerRef?: MutableRefObject<(() => void) | null>
  onCountChange?: (count: number) => void
}) {
  const [items, setItems] = useState<RealAttachment[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  /** The server's upload limit; unknown until the first list, and then the server's 413 is the check. */
  const [maxBytes, setMaxBytes] = useState<number | null>(null)
  const [preview, setPreview] = useState<{
    filename: string
    contentType: string
    /** WI-158b: an image (SVG included, through `<img>` only) or a video (MP4, WebM). */
    kind: 'image' | 'video'
    url: string
    downloadUrl: string
  } | null>(null)
  /** The previewed image or video, for the Fullscreen button (the browser's Fullscreen API). */
  const previewMediaRef = useRef<HTMLImageElement | HTMLVideoElement | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [removeTarget, setRemoveTarget] = useState<RealAttachment | null>(null)
  /** N-BUG-61: image thumbnails that failed to load (deleted object, expired URL) fall back to the photo icon. */
  const [failedThumbs, setFailedThumbs] = useState<ReadonlySet<string>>(() => new Set())
  // WI-104: the image preview is a shared dialog: Escape closes it (and only it: the capture-phase listener stops the
  // key reaching the panel underneath), focus stays inside while open and returns to the thumbnail on close.
  const previewDialog = useDialog({ open: preview != null, onClose: () => setPreview(null) })

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const list = await fetchRealAttachments(projectId, entityType, entityId)
      setItems(list.attachments)
      setMaxBytes(list.maxBytes)
    } catch (err) {
      setError(err instanceof TestlaneApiError ? err.message : 'Failed to load attachments.')
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [projectId, entityType, entityId])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (!openPickerRef) return
    openPickerRef.current = () => inputRef.current?.click()
    return () => {
      openPickerRef.current = null
    }
  }, [openPickerRef])

  useEffect(() => {
    onCountChange?.(items.length)
  }, [items.length, onCountChange])

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files)
    if (list.length === 0) return
    setBusy(true)
    setError(null)
    try {
      let refused: string | null = null
      let uploaded = 0
      for (const file of list) {
        if (maxBytes !== null && file.size > maxBytes) {
          refused = `"${file.name}" is too large. Maximum is ${formatLimit(maxBytes)}.`
          continue
        }
        await uploadRealAttachment(projectId, file, { entityType, entityId })
        uploaded += 1
      }
      // reload() clears the error, so the refusal is shown after it (it used to vanish).
      if (uploaded > 0) await reload()
      if (refused) setError(refused)
    } catch (err) {
      setError(err instanceof TestlaneApiError ? err.message : 'Upload failed.')
    } finally {
      setBusy(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  async function onRemove(id: string) {
    setBusy(true)
    setError(null)
    try {
      await deleteRealAttachment(projectId, id)
      setItems((prev) => prev.filter((a) => a.id !== id))
    } catch (err) {
      setError(err instanceof TestlaneApiError ? err.message : 'Failed to remove attachment.')
    } finally {
      setBusy(false)
    }
  }

  function onOpen(att: RealAttachment) {
    setError(null)
    const kind = attachmentPreviewKind(att.contentType)
    if (kind) {
      setPreview({
        filename: att.filename,
        contentType: att.contentType,
        kind,
        url: attachmentContentUrl(att.id, { inline: true }),
        downloadUrl: attachmentContentUrl(att.id),
      })
      return
    }
    // Same-origin link; the route redirects to S3 with Content-Disposition: attachment.
    const a = document.createElement('a')
    a.href = attachmentContentUrl(att.id)
    a.download = att.filename
    a.click()
  }

  function onPasteCapture(e: ClipboardEvent<HTMLDivElement>) {
    const files: File[] = []
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length) {
      e.preventDefault()
      void uploadFiles(files)
    }
  }

  return (
    <div
      style={inlineRow ? { padding: 0, flex: '1 1 0', minWidth: 0, minHeight: 28 } : { padding: compact ? 0 : '12px 14px' }}
      tabIndex={compact && !readOnly ? 0 : undefined}
      onPaste={compact && !readOnly ? onPasteCapture : undefined}
      onDragOver={
        readOnly
          ? undefined
          : (e) => {
              e.preventDefault()
              setDragOver(true)
            }
      }
      onDragLeave={readOnly ? undefined : () => setDragOver(false)}
      onDrop={
        readOnly
          ? undefined
          : (e) => {
              e.preventDefault()
              setDragOver(false)
              if (e.dataTransfer.files?.length) void uploadFiles(e.dataTransfer.files)
            }
      }
    >
      {error ? (
        <div
          role="alert"
          style={{
            marginBottom: 10,
            padding: '8px 10px',
            borderRadius: 6,
            background: 'var(--danger-soft, #fde8e8)',
            color: 'var(--danger, #b42318)',
            fontSize: 12,
          }}
        >
          {error}
        </div>
      ) : null}

      <input
        ref={inputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) void uploadFiles(e.target.files)
        }}
      />

      {compact ? (
        hideCompactAdd && items.length === 0 && !inlineRow ? null : (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 6,
            padding: inlineRow ? 2 : hideCompactAdd ? '2px 8px 4px 30px' : 6,
            minHeight: inlineRow ? 34 : undefined,
            alignItems: inlineRow ? 'center' : undefined,
            borderRadius: 8,
            border: dragOver ? '1px dashed var(--accent)' : '1px dashed transparent',
            background: dragOver ? 'var(--surface2)' : undefined,
          }}
          title={inlineRow
            ? 'Paste (Cmd/Ctrl+V), drag a file here, or click the paperclip to attach a screenshot'
            : 'Paste (Cmd/Ctrl+V), drag a file here, or click + to attach a screenshot'}
        >
          {loading ? (
            <div style={{ fontSize: 11, color: 'var(--text2)' }}>Loading evidence…</div>
          ) : (
            items.map((att) => {
              const kind = attachmentPreviewKind(att.contentType)
              const isImage = kind === 'image'
              const thumbUrl = isImage ? attachmentContentUrl(att.id, { inline: true }) : null
              return (
                <div key={att.id} style={{ position: 'relative', flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => onOpen(att)}
                    disabled={busy}
                    title={att.filename}
                    aria-label={`Open ${att.filename}`}
                    style={{
                      border: '1px solid var(--border)',
                      backgroundColor: 'var(--surface2)',
                      backgroundImage: thumbUrl ? `url(${JSON.stringify(thumbUrl)})` : undefined,
                      backgroundSize: 'cover',
                      backgroundPosition: 'center',
                      width: hideCompactAdd ? 28 : 44,
                      height: hideCompactAdd ? 28 : 44,
                      borderRadius: 6,
                      display: 'grid',
                      placeItems: 'center',
                      cursor: 'pointer',
                      color: 'var(--text2)',
                      padding: 0,
                    }}
                  >
                    {!thumbUrl ? (
                      <i className={`ti ${tileIcon(att.contentType)}`} style={{ fontSize: 16 }} />
                    ) : null}
                  </button>
                  {readOnly ? null : (
                    <button
                      type="button"
                      onClick={() => setRemoveTarget(att)}
                      disabled={busy}
                      aria-label={`Remove ${att.filename}`}
                      style={{
                        position: 'absolute',
                        top: -6,
                        right: -6,
                        width: 16,
                        height: 16,
                        borderRadius: '50%',
                        border: '1px solid var(--border)',
                        background: 'var(--surface)',
                        color: 'var(--danger, #b42318)',
                        display: 'grid',
                        placeItems: 'center',
                        cursor: 'pointer',
                        padding: 0,
                        lineHeight: 1,
                      }}
                    >
                      <i className="ti ti-x" style={{ fontSize: 9 }} />
                    </button>
                  )}
                </div>
              )
            })
          )}
          {readOnly || hideCompactAdd ? null : (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => inputRef.current?.click()}
              aria-label="Attach a screenshot"
              title="Attach a screenshot (or paste/drag one in)"
              style={{
                width: 44,
                height: 44,
                borderRadius: 6,
                border: '1px dashed var(--border)',
                background: 'transparent',
                display: 'grid',
                placeItems: 'center',
                cursor: 'pointer',
                color: 'var(--text3)',
                flexShrink: 0,
              }}
            >
              <i className="ti ti-plus" style={{ fontSize: 16 }} />
            </button>
          )}
        </div>
        )
      ) : loading ? (
        <div style={{ fontSize: 12, color: 'var(--text2)' }}>Loading attachments…</div>
      ) : items.length === 0 ? (
        <div
          className="dp-empty-tab"
          style={{
            border: dragOver ? '1px dashed var(--accent)' : undefined,
            borderRadius: 8,
            padding: dragOver ? 16 : undefined,
          }}
        >
          <i className="ti ti-paperclip" style={{ fontSize: 28, color: 'var(--text3)', marginBottom: 8 }} />
          <div style={{ fontWeight: 600, fontSize: 13 }}>No attachments</div>
          {/* BUG-316: read-only shows no upload hint, limit or Add attachment in the full layout too. */}
          {readOnly ? null : (
            <>
              <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 4 }}>{emptyHint}</div>
              {maxBytes !== null ? (
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Max {formatLimit(maxBytes)} per file.</div>
              ) : null}
              <button
                type="button"
                className="btn"
                style={{ marginTop: 10, fontSize: 12 }}
                disabled={busy}
                onClick={() => inputRef.current?.click()}
              >
                <i className="ti ti-upload" style={{ fontSize: 12 }} /> Add attachment
              </button>
            </>
          )}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>
              {items.length} attachment{items.length === 1 ? '' : 's'}
              {maxBytes !== null ? ` · max ${formatLimit(maxBytes)} each` : null}
            </div>
            {readOnly ? null : (
              <button
                type="button"
                className="btn"
                style={{ fontSize: 12 }}
                disabled={busy}
                onClick={() => inputRef.current?.click()}
              >
                <i className="ti ti-upload" style={{ fontSize: 12 }} /> Add
              </button>
            )}
          </div>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {items.map((att) => {
              const thumb = attachmentPreviewKind(att.contentType) === 'image' && !failedThumbs.has(att.id)
              return (
                <li
                  key={att.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 10px',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    background: dragOver ? 'var(--surface2)' : 'var(--surface)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onOpen(att)}
                    disabled={busy}
                    style={{
                      border: 'none',
                      background: 'var(--surface2)',
                      width: thumb ? 64 : 40,
                      height: thumb ? 64 : 40,
                      borderRadius: 6,
                      display: 'grid',
                      placeItems: 'center',
                      cursor: 'pointer',
                      flexShrink: 0,
                      color: 'var(--text2)',
                      padding: 0,
                      overflow: 'hidden',
                    }}
                    aria-label={`Open ${att.filename}`}
                  >
                    {thumb ? (
                      // N-BUG-61: the image itself, through the inline content route (the id is the only input).
                      <img
                        src={attachmentContentUrl(att.id, { inline: true })}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        onError={() => setFailedThumbs((prev) => new Set(prev).add(att.id))}
                      />
                    ) : (
                      <i className={`ti ${tileIcon(att.contentType)}`} style={{ fontSize: 18 }} />
                    )}
                  </button>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <button
                      type="button"
                      onClick={() => onOpen(att)}
                      disabled={busy}
                      style={{
                        border: 'none',
                        background: 'none',
                        padding: 0,
                        fontWeight: 600,
                        fontSize: 12.5,
                        color: 'var(--text)',
                        cursor: 'pointer',
                        textAlign: 'left',
                        maxWidth: '100%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {att.filename}
                    </button>
                    <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                      {formatAttachmentSize(att.sizeBytes)} · {att.contentType}
                    </div>
                  </div>
                  {readOnly ? null : (
                    <button
                      type="button"
                      className="btn"
                      style={{ fontSize: 11 }}
                      disabled={busy}
                      onClick={() => setRemoveTarget(att)}
                      aria-label={`Remove ${att.filename}`}
                    >
                      <i className="ti ti-trash" style={{ fontSize: 12 }} />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}

      {preview ? (
        <div
          {...previewDialog.getBackdropProps()}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.65)',
            zIndex: 1000,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
          }}
        >
          <div
            {...previewDialog.getDialogProps()}
            style={{
              background: 'var(--surface)',
              borderRadius: 10,
              maxWidth: 'min(900px, 100%)',
              maxHeight: '90vh',
              overflow: 'auto',
              padding: 12,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 12 }}>
              <div id={previewDialog.titleId} style={{ fontWeight: 600, fontSize: 13 }}>{preview.filename}</div>
              <span style={{ display: 'flex', gap: 6 }}>
                {canFullscreen() ? (
                  <button
                    type="button"
                    className="btn"
                    style={{ fontSize: 12 }}
                    onClick={() => void previewMediaRef.current?.requestFullscreen?.().catch(() => {})}
                  >
                    <i className="ti ti-maximize" style={{ fontSize: 12 }} aria-hidden /> Fullscreen
                  </button>
                ) : null}
                <button type="button" className="btn" style={{ fontSize: 12 }} onClick={() => setPreview(null)}>
                  Close
                </button>
              </span>
            </div>
            {preview.kind === 'video' ? (
              <video
                ref={(el) => {
                  previewMediaRef.current = el
                }}
                key={preview.url}
                src={preview.url}
                controls
                preload="metadata"
                aria-label={preview.filename}
                style={{ width: 900, maxWidth: '100%', maxHeight: '75vh', display: 'block', borderRadius: 6, background: '#000' }}
              />
            ) : (
              // SVG only ever renders through <img>, which never runs its scripts (Riley, 2026-11-14).
              // eslint-disable-next-line @next/next/no-img-element
              <img
                ref={(el) => {
                  previewMediaRef.current = el
                }}
                src={preview.url}
                alt={preview.filename}
                style={{ maxWidth: '100%', maxHeight: '75vh', display: 'block', borderRadius: 6, background: 'var(--surface)' }}
              />
            )}
            <div style={{ marginTop: 8, fontSize: 12 }}>
              <a href={preview.downloadUrl} download={preview.filename}>
                <i className="ti ti-download" style={{ fontSize: 12 }} aria-hidden /> Download
              </a>
            </div>
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={removeTarget != null}
        title="Remove attachment"
        message={`Remove “${removeTarget?.filename ?? 'this attachment'}”?`}
        confirmLabel="Remove"
        severity="danger"
        onConfirm={() => {
          const id = removeTarget?.id
          setRemoveTarget(null)
          if (id) void onRemove(id)
        }}
        onCancel={() => setRemoveTarget(null)}
      />
    </div>
  )
}
