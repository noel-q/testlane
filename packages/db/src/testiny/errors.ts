/**
 * Errors of the Testiny import (WI-141). A message never carries the API key, the request headers or more than
 * 300 characters of a Testiny response body.
 */

export type TestinyErrorCode =
  /** `TESTINY_ALLOWED_HOSTS` is unset or empty: the Testiny routes answer 404. */
  | 'TESTINY_DISABLED'
  /** The address isn't an HTTPS origin Testlane accepts (http, an IP literal, a user name, another port). */
  | 'TESTINY_INVALID_ADDRESS'
  /** The address is fine but its host isn't in `TESTINY_ALLOWED_HOSTS`. */
  | 'TESTINY_HOST_NOT_ALLOWED'
  /** Testiny refused the key (a JSON 401 or 403), or `account/me` says the key isn't signed in. Never retried. */
  | 'TESTINY_AUTH_FAILED'
  /** BUG-386: a 401 or 403 that isn't Testiny's JSON (a firewall, proxy or login page), so the key was never checked. */
  | 'TESTINY_ACCESS_BLOCKED'
  /** BUG-388: Testiny's `API_ACCESS_DENIED`: the key is signed in but may not read one record (a project, a user). */
  | 'TESTINY_READ_DENIED'
  /** Still 429 after 20 waits in a row. */
  | 'TESTINY_RATE_LIMITED'
  /** Network error, timeout, or 502/503/504 after 3 retries. */
  | 'TESTINY_UNAVAILABLE'
  /** A redirect, a 404, or a body that isn't the JSON Testlane expects. */
  | 'TESTINY_UNEXPECTED_RESPONSE'
  /** Any other non-2xx answer. */
  | 'TESTINY_REQUEST_FAILED'
  /** BUG-388: Testiny won't list a project-limited key's projects; Connect asks for the project's key or ID. */
  | 'TESTINY_PROJECT_REQUIRED'
  /** Start, or Connect with a project: the key can't see the Testiny project asked for. */
  | 'TESTINY_PROJECT_NOT_FOUND'
  /**
   * Start (D2), until WI-176: the Testlane project holds cases other than an earlier Testiny import's. No longer thrown;
   * kept for old clients that read it.
   */
  | 'PROJECT_NOT_EMPTY'
  /** BUG-430: the project holds an in-app import from another Testiny host, or another organisation on the same host. */
  | 'TESTINY_SOURCE_MISMATCH'
  /** WI-176: the start's `targetFolderId` isn't a live folder of the project. */
  | 'FOLDER_NOT_FOUND'
  /** WI-177 (D3): a field mapping names an unknown source, a field not on the project, or one that can't hold the values. */
  | 'FIELD_MAPPING_INVALID'
  /** Start (D1): `MAIL_SETTINGS_ENCRYPTION_KEY` is missing or not a 32-byte base64 key; nothing is queued. */
  | 'TESTINY_ENCRYPTION_KEY_INVALID'
  /** WI-185: Testiny's own 403, 404 or 410 for one file the import downloads; that file is skipped with a warning. */
  | 'TESTINY_FILE_REFUSED'
  /** WI-185: a downloaded file ran past the size the import can store; that file is skipped with a warning. */
  | 'TESTINY_FILE_TOO_LARGE'

/**
 * BUG-391: why an error was raised, where its code alone doesn't say. For Testlane's own code only: never sent in an API
 * answer, a log line or the import report. `NO_TOTAL`: an `omitForbidden` find whose first page carried no numeric
 * `meta.totalCount`.
 */
export type TestinyErrorReason = 'NO_TOTAL'

export class TestinyError extends Error {
  constructor(
    public readonly code: TestinyErrorCode,
    message: string,
    /** Testiny's HTTP status, when the error came from a response. */
    public readonly upstreamStatus?: number,
    /** BUG-391: see `TestinyErrorReason`. */
    public readonly reason?: TestinyErrorReason,
  ) {
    super(message)
    this.name = 'TestinyError'
  }
}
