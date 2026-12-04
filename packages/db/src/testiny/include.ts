/**
 * WI-177 (task-01 D7; Riley, 2026-11-13: "allow the UI to give the user options on what they bring over so it's not all
 * or nothing"): the parts of a Testiny import the user can leave out. Case fields (status, estimate, order), folders and
 * custom fields always come across and have no switch. Pure, so the route's schema and the dialog share the list.
 */

export const TESTINY_INCLUDE_PARTS = ['comments', 'links', 'plans', 'milestones', 'attachments', 'history'] as const

export type TestinyIncludePart = (typeof TESTINY_INCLUDE_PARTS)[number]

/** The start's `options.include`: a missing key keeps that part's default. */
export type TestinyInclude = Partial<Record<TestinyIncludePart, boolean>>

/**
 * Every part on, Edit history included (D-F, Riley 2026-11-12: edit history on by default). A job with no `include`
 * (started before it, or without it) imports what it always did.
 */
export const TESTINY_INCLUDE_DEFAULTS: Readonly<Record<TestinyIncludePart, boolean>> = {
  comments: true,
  links: true,
  plans: true,
  milestones: true,
  attachments: true,
  history: true,
}

/** Whether a job brings `part` over: the start's choice, else the default. Every phase that can be left out asks here. */
export function importIncludes(payload: { options?: { include?: TestinyInclude } } | null | undefined, part: TestinyIncludePart): boolean {
  return payload?.options?.include?.[part] ?? TESTINY_INCLUDE_DEFAULTS[part]
}
