/**
 * The Testiny records the import reads (WI-141), from Testiny's CLI 1.42.2 model (`internal notes
 * testiny-api-import/testiny-api-notes.md`). Every field is optional: The source runs Server v1.31.0, which may differ.
 */

/** `GET api/v1/account/me`. */
export interface TestinyAccountMe {
  loggedIn?: boolean
  /** True when the caller signed in with an API key (seen on a self-hosted Testiny, 2026-11-04). */
  isApiKey?: boolean
  email?: string
  /** The organisation; seen as an object with a name, typed loosely because Server may differ. */
  tenant?: { id?: number | string; name?: string; display_name?: string } | string | null
  apiLimits?: { items?: { read?: number; write?: number } } | null
}

export interface TestinyProject {
  id?: number
  name?: string
  project_key?: string
  is_archived?: boolean
}

export interface TestinyTestCaseFolder {
  id?: number
  title?: string
  description?: unknown
  testcase_folder_parent_id?: number | null
  sort_index?: number
  project_id?: number
}

export type TestinyTemplate = 'STEPS' | 'TEXT' | 'BDD'

export interface TestinyTestCase {
  id?: number
  project_id?: number
  title?: string
  template?: TestinyTemplate | string
  precondition_text?: unknown
  content_text?: unknown
  steps_text?: unknown
  expected_result_text?: unknown
  bdd_scenarios_text?: unknown
  description?: unknown
  priority?: number | null
  testcase_type?: string | null
  owner_user_id?: number | null
  /** The owner's display name, which a self-hosted Testiny Server sends on every case (no email). */
  $owner_name?: string | null
  sort_index?: number
  /** WI-186 task-03: Testiny's built-in Status and Estimate (CLI names; not on the samples of 2026-10-29). */
  status?: unknown
  estimate?: unknown
  created_at?: string
  created_by?: number | null
  modified_at?: string
  modified_by?: number | null
  /** Custom fields arrive as `cf__<name>`. */
  [customField: `cf__${string}`]: unknown
}

export interface TestinyCustomField {
  table?: string
  name?: string
  display_name?: string
  type?: string
  is_builtin?: boolean
  options?: {
    projectIds?: number[]
    required?: boolean
    visible?: boolean
    includeByDefault?: boolean
    allowCustomValues?: boolean
    description?: string
    /** Dropdown values, where Testiny lists them (assumed shape). */
    values?: unknown[]
    /** The values a field allows, as a self-hosted Testiny Server lists them: `[{ value, displayValue? }]`. */
    fixedValues?: Array<{ value?: unknown; displayValue?: string | null }> | null
    defaultValue?: unknown
  } | null
}

/** `GET api/v1/custom-field/all` on a self-hosted Testiny Server answers `{ fields: [...] }`. */
export interface TestinyCustomFieldList {
  fields?: TestinyCustomField[]
}

/** A `POST api/v1/<entity>/find` answer. */
export interface TestinyFindResult<T> {
  data?: T[]
  meta?: { totalCount?: number; limit?: number; [key: string]: unknown }
}

/** The body of a find (DataReadParams); only what the import sends. */
export interface TestinyFindBody {
  filter?: Record<string, unknown>
  pagination?: { offset?: number; limit?: number }
  order?: Array<{ column: string; order: 'asc' | 'desc' }>
  includeTotalCount?: boolean
  idOnly?: boolean
  omitLargeValues?: boolean
  map?: Record<string, unknown>
  /**
   * BUG-388: Testiny leaves out records the key can't read, after paging (a page can be empty with readable rows
   * later). Top level, beside `pagination`; `findAll` pages such a read by the window to Testiny's total.
   */
  omitForbidden?: boolean
  /**
   * BUG-389: include deleted records (owners of old cases may be deleted users). Top level; seen in Testiny's web app as
   * a GET `q` parameter, unverified in a POST find body, so the users read retries without it on a 400.
   */
  includeDeleted?: boolean
}

/**
 * BUG-389: a `user-profile/find` row. a self-hosted Testiny Server has no `user/find` (404); its web app reads user profiles
 * (`GET user-profile?q={"includeDeleted":true,"filter":{"user_id":265}}`). `id` is the profile's own id; `user_id` is the
 * user id cases carry (`owner_user_id`, `created_by`). Name fields on a self-hosted Testiny Server are unverified, so all are optional.
 */
export interface TestinyUserProfile {
  id?: number
  user_id?: number
  email?: string | null
  first_name?: string | null
  last_name?: string | null
  display_name?: string | null
  name?: string | null
}
