/**
 * VF-40 (Automated results ingestion API): the ingest's limits and identifiers, shared by the route and the
 * service. Pure: no database imports.
 */

/** Tests handled in the request; a larger report is refused until the background job lands (task-03). */
export const AUTOMATION_SYNC_MAX_TESTS = 500
/** Tests in one report, at most. */
export const AUTOMATION_MAX_TESTS = 10_000

/** `external_source` of the folders and cases the ingest creates; the Testiny importer writes `testiny`. */
export const AUTOMATION_EXTERNAL_SOURCE = 'automation'
/** `external_id` of the top-level "Automated" folder; a source's folder is `folder:<source>`. */
export const AUTOMATION_ROOT_FOLDER_ID = 'folder'
export const AUTOMATION_ROOT_FOLDER_NAME = 'Automated'

/** `source`: the pipeline's name, also its folder's name (`my-api-tests`). */
export const AUTOMATION_SOURCE_PATTERN = /^[a-z0-9_-]{1,32}$/
/** `field.<name>`: an environment field's name (`env_name`, `aut_version`). */
export const AUTOMATION_FIELD_NAME_PATTERN = /^[a-z0-9_]{1,32}$/
export const AUTOMATION_FIELD_VALUE_MAX = 255
export const AUTOMATION_MAX_FIELDS = 20
/** `run`: the run title to reuse or create. */
export const AUTOMATION_RUN_NAME_MAX = 500
/** The field that also becomes the run's Environment (cut to the column's 100 characters). */
export const AUTOMATION_ENVIRONMENT_FIELD = 'env_name'
export const RUN_ENVIRONMENT_MAX = 100

/** WI-158a (A1, A5, A11): the JSON body's limits. */
export const JSON_MAX_RESULTS = AUTOMATION_MAX_TESTS
export const JSON_KEY_MAX = 100
export const JSON_TITLE_MAX = 500
export const JSON_PATH_MAX_ITEMS = 20
export const JSON_PATH_ITEM_MAX = 255
export const JSON_ERROR_MAX = 2_000
export const JSON_DETAIL_MAX = 100_000
/** The comment column is TEXT (65,535 bytes); a JSON result's comment is cut to this many UTF-8 bytes. */
export const JSON_COMMENT_MAX_BYTES = 65_000
export const JSON_ATTACHMENTS_PER_RESULT = 20
export const JSON_ATTACHMENTS_PER_POST = 1_000
/** A duration is stored in an INT UNSIGNED. */
export const DURATION_MS_MAX = 4_294_967_295
