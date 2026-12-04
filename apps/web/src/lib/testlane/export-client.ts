/**
 * export-client.ts
 *
 * Generate-then-fetch-by-id (SRV-02 / SN-18). The POST returns an id; GET
 * streams the artifact. Mail Phase 3 will reference the same handle.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { ExportEntryPoint, ExportFormatChoice, ExportReportScope, ExportSectionKey } from '@/fresh/data/demo-model'
import type { PlanReportOptions, RunReportOptions } from '@/fresh/data/report-options'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export interface RealExportArtifactMeta {
  id: string
  kind: 'csv' | 'html'
  fileName: string
  byteLength: number
  createdAt: string
}

export async function generateRealExport(
  projectId: string,
  body: {
    entry: Exclude<ExportEntryPoint, 'audit'>
    format: ExportFormatChoice
    sections: ExportSectionKey[]
    scopeLabel: string
    fileStem: string
    runId?: string
    caseIds?: string[]
    /** WI-160: the PDF report's options (a run's or a plan's PDF). */
    reportOptions?: RunReportOptions | PlanReportOptions
    /** WI-160: the plan report's plan and chosen runs (entry 'plan'). */
    planId?: string
    runIds?: string[]
    /** WI-160: the viewer's IANA time zone for the PDF's dates. */
    timeZone?: string
    /** BUG-580: the Reports screen's scope and range (entry 'reports' only). */
    reportScope?: ExportReportScope
  },
): Promise<RealExportArtifactMeta> {
  return parseResponse<RealExportArtifactMeta>(
    await testlaneFetch(`/api/projects/${projectId}/exports`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function fetchRealExportContent(
  projectId: string,
  artifactId: string,
): Promise<string> {
  const res = await testlaneFetch(`/api/projects/${projectId}/exports/${artifactId}`, {
    credentials: 'same-origin',
  })
  if (!res.ok) {
    let code = 'UNKNOWN'
    let message = res.statusText
    try {
      const json = (await res.json()) as ApiErrorBody
      if ('error' in json) {
        code = json.error.code
        message = json.error.message
      }
    } catch {
      // not JSON
    }
    throw new TestlaneApiError(code, message)
  }
  return res.text()
}
