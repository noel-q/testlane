'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  MilestoneReportApiError,
  previewMilestoneReport,
  type MilestoneReportConfig,
  type MilestoneReportPreview,
} from '@/lib/testlane/milestone-report-client'

export const PREVIEW_DEBOUNCE_MS = 400

export interface MilestoneReportPreviewState {
  /** The last good answer, kept while a newer one loads (so the pane doesn't flicker). */
  preview: MilestoneReportPreview | null
  loading: boolean
  error: string | null
  /** The server's error code for `error` (RUN_NOT_IN_MILESTONE shows on the run picker). */
  errorCode: string | null
  /** The server answered 403: the caller closes the dialog. */
  forbidden: boolean
  retry: () => void
}

/**
 * PRJA-4345: the dialog's live preview. Debounced 400 ms; the last request wins: each new config aborts the one
 * before (its AbortController), and an answer whose controller was aborted is dropped. `testlaneFetch` sets its own
 * timeout signal, so the HTTP request itself runs to the end; only its answer is ignored.
 */
export function useMilestoneReportPreview(
  projectId: string,
  /** The chosen milestone (the config is null while the options are incomplete; this isn't). */
  milestoneId: string,
  config: MilestoneReportConfig | null,
): MilestoneReportPreviewState {
  const [preview, setPreview] = useState<MilestoneReportPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [forbidden, setForbidden] = useState(false)
  const [nonce, setNonce] = useState(0)
  const controllerRef = useRef<AbortController | null>(null)
  const key = config ? JSON.stringify(config) : null

  useEffect(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    if (!key) {
      // No request while the options are incomplete (a filter row being filled in): keep the last good answer
      // so the pane doesn't flicker. A new milestone clears it (below); no milestone or runs shows the empty state.
      setLoading(false)
      return
    }
    const body = JSON.parse(key) as MilestoneReportConfig
    const controller = new AbortController()
    controllerRef.current = controller
    setForbidden(false)
    setLoading(true)
    const timer = setTimeout(() => {
      previewMilestoneReport(projectId, body)
        .then((answer) => {
          if (controller.signal.aborted) return
          setPreview(answer)
          setError(null)
          setErrorCode(null)
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return
          if (err instanceof MilestoneReportApiError && err.status === 403) {
            setForbidden(true)
            return
          }
          setError(err instanceof Error && err.message ? err.message : "Couldn't build the preview.")
          setErrorCode(err instanceof MilestoneReportApiError ? err.code : null)
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false)
        })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [projectId, key, nonce])

  // A different milestone's answer must not linger as "the last good one".
  useEffect(() => {
    setPreview(null)
    setError(null)
    setErrorCode(null)
    setForbidden(false)
  }, [milestoneId])

  const retry = useCallback(() => setNonce((n) => n + 1), [])
  return { preview, loading, error, errorCode, forbidden, retry }
}
