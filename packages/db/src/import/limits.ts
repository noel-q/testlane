/** Per-request bounds for case import. Total import size is unbounded. */
export const IMPORT_BATCH_MAX_ROWS = 200
export const IMPORT_BATCH_MAX_BYTES = 512 * 1024

/** Pass-1 preview slice kept in React state — never the full matrix. */
export const IMPORT_PREVIEW_ROW_LIMIT = 100

/** In-memory import sessions expire like report artifacts. */
export const IMPORT_SESSION_TTL_MS = 30 * 60 * 1000

/** Folder names are `varchar(255)` on utf8mb4: a limit in characters (code points), not bytes. */
export const FOLDER_NAME_MAX = 255

/**
 * WI-51: at most this many steps per case, on every route that takes steps (create, update, import, imported
 * step results) and in the editor. `test_case_steps.position` and `run_case_step_snapshots.position` are
 * `smallint unsigned` (up to 65,535), so this is the product limit, not the column's (Testiny's maximum is 74).
 * Safe to import from client code: constants only.
 */
export const MAX_CASE_STEPS = 500

/** The 400 message, and the editor's tooltip, when a case would pass MAX_CASE_STEPS. */
export const MAX_CASE_STEPS_MESSAGE = `A case can have at most ${MAX_CASE_STEPS} steps.`
