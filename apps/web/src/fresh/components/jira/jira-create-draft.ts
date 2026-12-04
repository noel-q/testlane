/**
 * WI-147: the shared Jira panel's Create form, as a draft the unsaved-changes guard can compare. Pure: no React.
 * The hosts that close the panel (Defects, Requirements, Reports) scope their prompts to `JIRA_LINK_CREATE_GUARD_ID`.
 * The Jira project is not part of the draft: it defaults to the first project the server returns.
 */

export const JIRA_LINK_CREATE_GUARD_ID = 'jira-link-create'

export type JiraCreateItemType = 'requirements' | 'defects'

export interface JiraCreateCaseContext {
  caseId: string
  caseKey?: string
  title: string
  backLink?: string
  /** SN-06: the words before the back link (`Testlane case` unless given; `Testlane test run case` from a run case). */
  backLinkLabel?: string
  /** SN-06: the case's steps as `jiraStepsText` gives them; '' or absent means no "Add test steps" box. */
  stepsText?: string
}

export interface JiraCreateDraft {
  /** The chosen Jira issue type's id (BUG-385). */
  issueType: string
  summary: string
  description: string
  extraLabels: string
  dueDate: string
  /** SN-06: "Add test steps to description" (unticked when the form opens). */
  addSteps: boolean
}

/**
 * SN-06: the longest description the Create routes accept (`z.string().max(10000)` in
 * `app/api/projects/[projectId]/jira/defects/route.ts:37` and `…/jira/requirements/route.ts:32`), in JavaScript string
 * length, as zod counts it.
 */
export const JIRA_DESCRIPTION_MAX = 10000

const STEPS_CUT_NOTE = '… (test steps cut to fit the 10,000-character description limit)'

/** SN-06: a case's steps, from the saved case or a run's snapshot, normalised by the host (no nulls). */
export interface JiraStepsSource {
  /** `text`: one Steps block and one Expected result block; anything else (or absent): step rows. */
  template?: string
  steps: Array<{ action: string; expected: string }>
  stepsText?: string | null
  expectedResultText?: string | null
}

const clean = (value: string | null | undefined): string => (value ?? '').replace(/\r\n?/g, '\n').trim()
/** Later lines of a multi-line value, indented three spaces. */
const indentRest = (value: string): string => value.split('\n').join('\n   ')

/**
 * SN-06: the "Add test steps to description" text, plain and as stored (Testlane's Markdown subset goes unconverted).
 * Step rows: `Test steps:`, then `1. <action>` and `   Expected: <expected>` for each row with an action or an expected
 * result, numbered in order. Text template: `Test steps:` and its block, a blank line, `Expected result:` and its block,
 * each only when it has text. '' when there is nothing to add.
 */
export function jiraStepsText(source: JiraStepsSource): string {
  if (source.template === 'text') {
    const steps = clean(source.stepsText)
    const expected = clean(source.expectedResultText)
    return [steps ? `Test steps:\n${steps}` : '', expected ? `Expected result:\n${expected}` : ''].filter(Boolean).join('\n\n')
  }
  const rows = source.steps
    .map((step) => ({ action: clean(step.action), expected: clean(step.expected) }))
    .filter((step) => step.action || step.expected)
  if (rows.length === 0) return ''
  const lines = rows.map((step, i) => {
    const head = `${i + 1}.${step.action ? ` ${indentRest(step.action)}` : ''}`
    return step.expected ? `${head}\n   Expected: ${indentRest(step.expected)}` : head
  })
  return ['Test steps:', ...lines].join('\n')
}

/**
 * SN-06: the description sent on Create. With the box ticked and steps to add: the typed description, a blank line,
 * then the steps; cut to fit `JIRA_DESCRIPTION_MAX`, ending with a note, when it would pass it. A typed description
 * already over the limit is sent as it is (the server refuses it, as before).
 */
export function jiraCreateDescription(input: { description: string; addSteps: boolean; stepsText?: string }): string {
  const { description, addSteps } = input
  const steps = input.stepsText ?? ''
  if (!addSteps || !steps) return description
  const head = description ? `${description}\n\n` : ''
  const joined = `${head}${steps}`
  if (joined.length <= JIRA_DESCRIPTION_MAX) return joined
  const room = JIRA_DESCRIPTION_MAX - head.length - STEPS_CUT_NOTE.length - 1
  // No room for any step text: the note alone, if it fits; else the description as typed.
  if (room <= 0) return head.length + STEPS_CUT_NOTE.length <= JIRA_DESCRIPTION_MAX ? `${head}${STEPS_CUT_NOTE}` : description
  let kept = steps.slice(0, room)
  // Never end on half of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1)
  return `${head}${kept.replace(/\s+$/, '')}\n${STEPS_CUT_NOTE}`
}

/**
 * SN-06: a Testlane link that Jira can open. A path (`/DP/testcases/tc/12`) is joined to `origin` (the address the person
 * is using); a value that is already `http://` or `https://` is kept; with no origin, or a value that isn't a path, it
 * comes back unchanged.
 */
export function testlaneAbsoluteUrl(pathOrUrl: string, origin: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl
  if (!origin || !pathOrUrl.startsWith('/')) return pathOrUrl
  return `${origin.replace(/\/+$/, '')}${pathOrUrl}`
}

/**
 * BUG-385: the type the Create form opens on, from the Jira project's own offered types: Bug for a defect, Story for
 * a requirement (by name, any case; names are English since BUG-384), else the first type; '' with none.
 */
export function defaultIssueTypeId(itemType: JiraCreateItemType, types: Array<{ id: string; name: string }>): string {
  const wanted = itemType === 'defects' ? 'bug' : 'story'
  return (types.find((t) => t.name.trim().toLowerCase() === wanted) ?? types[0])?.id ?? ''
}

/**
 * What the Create form opens with: the project's default type id (`''` until its types load, BUG-385), and the
 * case's prefill when it is opened from a case. `issueType` holds a type id.
 */
export function jiraCreateBaseline(
  itemType: JiraCreateItemType,
  caseContext?: JiraCreateCaseContext,
  defaultTypeId = '',
): JiraCreateDraft {
  return {
    issueType: defaultTypeId,
    summary: caseContext ? `[Testlane] ${caseContext.caseKey ?? caseContext.caseId}: ${caseContext.title}` : '',
    description: caseContext
      ? [
          caseContext.backLink ? `${caseContext.backLinkLabel ?? 'Testlane case'}: ${caseContext.backLink}` : undefined,
          'Created from Testlane.',
        ]
          .filter(Boolean)
          .join('\n')
      : '',
    extraLabels: '',
    dueDate: '',
    addSteps: false,
  }
}

/** Any field differing from the baseline, whitespace included: it is typed text. */
export function isJiraCreateDraftDirty(draft: JiraCreateDraft, baseline: JiraCreateDraft): boolean {
  return (
    draft.issueType !== baseline.issueType ||
    draft.summary !== baseline.summary ||
    draft.description !== baseline.description ||
    draft.extraLabels !== baseline.extraLabels ||
    draft.dueDate !== baseline.dueDate ||
    draft.addSteps !== baseline.addSteps
  )
}
