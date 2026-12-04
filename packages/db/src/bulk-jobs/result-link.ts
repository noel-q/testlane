/**
 * BUG-231: where a finished copy, move or rollback job's Open link goes. Pure, so the job
 * list and the notification agree. The result folder is the copied or moved top folder
 * (`progress_payload.transfer.topFolderId`) when the job copied or moved a folder, else the
 * destination folder (`payload.folderId`); with neither (Unfiled, or a same-project Clone
 * into each case's own folder) it is Test Cases in the result project, no folder selected.
 * The result project is `payload.targetProjectId`, else the job's own. A project clone (BUG-274) opens Test Cases
 * in the new project (`result_entity_id`), no folder.
 */
export interface JobResultFields {
  jobType: string
  action: string | null
  projectId: string
  targetProjectId: string | null
  payloadFolderId: string | null
  topFolderId: string | null
  /** project_clone: the new project. */
  resultEntityId?: string | null
}

export function jobResultTarget(job: JobResultFields): { projectId: string; folderId: string | null } | null {
  if (job.jobType === 'import_rollback') return { projectId: job.projectId, folderId: null }
  if (job.jobType === 'project_clone') return job.resultEntityId ? { projectId: job.resultEntityId, folderId: null } : null
  if (job.jobType !== 'bulk_cases' || (job.action !== 'copy' && job.action !== 'move')) return null
  return { projectId: job.targetProjectId ?? job.projectId, folderId: job.topFolderId ?? job.payloadFolderId ?? null }
}
