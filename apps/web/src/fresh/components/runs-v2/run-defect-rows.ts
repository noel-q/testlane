import type { Defect } from '../../data/demo-model'
import type { RealRunDefectRef } from '@/lib/testlane/run-client'
import { defectToLinkedRow, type LinkedJiraIssueRow } from '../LinkedJiraIssuesTable'

export function runDefectToLinkedRow(
  link: RealRunDefectRef,
  projectKey: string,
  defect: Defect | undefined,
  extras?: { linkedToHref?: string; linkedBy?: string | null },
): LinkedJiraIssueRow {
  const linkedTo = link.caseRef && extras?.linkedToHref
    ? { label: link.caseRef, href: extras.linkedToHref }
    : extras?.linkedToHref
      ? { label: 'Open case', href: extras.linkedToHref }
      : undefined
  if (defect) {
    return {
      ...defectToLinkedRow(defect, projectKey, { linkedBy: extras?.linkedBy }),
      id: link.id,
      linkedTo,
    }
  }
  return {
    id: link.id,
    key: link.defectRef,
    summary: link.title ?? 'Linked defect',
    status: link.status,
    issueType: link.issueType,
    jiraUrl: link.defectUrl,
    testlaneHref: `/${projectKey}/defects`,
    linkedTo,
  }
}
