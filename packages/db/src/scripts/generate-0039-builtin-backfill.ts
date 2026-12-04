/**
 * Writes packages/db/drizzle/0040_builtin_role_permission_backfill.sql
 * from BUILTIN_ROLE_PERMISSIONS. Repeatable — re-run after changing the seed.
 */
import { writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILTIN_ROLE_PERMISSIONS } from '../rbac/permissions'

const out = resolve(dirname(fileURLToPath(import.meta.url)), '../../drizzle/0040_builtin_role_permission_backfill.sql')

const statements = Object.entries(BUILTIN_ROLE_PERMISSIONS).map(([name, permissions]) => {
  const json = JSON.stringify(permissions).replace(/\\/g, '\\\\').replace(/'/g, "''")
  return `UPDATE \`role_definitions\` SET \`permissions\` = CAST('${json}' AS JSON) WHERE \`is_built_in\` = 1 AND \`name\` = '${name}';`
})

const sql = [
  '-- Epic 12 / Task 06: replace leftover 16-key decorative matrices on the',
  '-- seven built-in role_definitions rows with the hierarchy-equivalent',
  '-- Option A maps from packages/db/src/rbac/permissions.ts.',
  '-- Remap-on-read stays for custom / mixed blobs; this backfill is what',
  '-- makes assigning a built-in via role_definition_id match null-FK fallback.',
  '-- Idempotent: re-applying sets the same JSON.',
  statements.join('\n--> statement-breakpoint\n'),
  '',
].join('\n')

writeFileSync(out, sql)
