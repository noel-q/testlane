import { sql, type SQL } from 'drizzle-orm'

/**
 * Single fields out of bulk_jobs.payload / progress_payload, so list and
 * notification queries never select those (potentially megabyte) columns whole.
 */

/** JSON string field, with a JSON null read as SQL NULL. */
export function jsonText(column: unknown, path: string): SQL<string | null> {
  return sql<string | null>`NULLIF(JSON_UNQUOTE(JSON_EXTRACT(${column}, ${path})), 'null')`
}

/** JSON number field as a signed integer, or NULL when absent. */
export function jsonNumber(column: unknown, path: string): SQL<number | null> {
  return sql<number | null>`CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(${column}, ${path})), 'null') AS SIGNED)`.mapWith(
    (v: unknown) => (v === null || v === undefined ? null : Number(v)),
  )
}
