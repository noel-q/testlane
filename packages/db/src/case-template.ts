/**
 * WI-135: a test case's template. 'steps' = the case's content is its step rows (every case created
 * before the column); 'text' = one free-text Steps block and one Expected result block (Testiny's
 * Text template). No imports, so the browser bundle can take it (zod enums, the case editor).
 */
export const CASE_TEMPLATES = ['steps', 'text'] as const
export type CaseTemplate = (typeof CASE_TEMPLATES)[number]
