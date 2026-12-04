/**
 * Writes the ROLE-UNIFY-01 data-backfill SQL (rename Owner → Super Admin,
 * stamp built-in `level` values, backfill `role_definition_id`).
 *
 * Repeatable — re-run after changing BUILTIN_ROLE_LEVELS / the mapping.
 * Idempotent SQL: re-applying does not duplicate or change settled values.
 *
 * The ALTER TABLE for `role_definitions.level` is produced by `pnpm db:generate`.
 * This script emits only the data statements, which are appended onto that
 * generated migration (see the SENTINEL below).
 *
 * Usage:
 *   pnpm --filter @testlane/db exec tsx src/scripts/generate-0048-role-level-backfill.ts [path-to-0048.sql]
 * If no path is given, writes packages/db/drizzle/0048_role_level_and_backfill.data.sql
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILTIN_ROLE_LEVELS, CUSTOM_ROLE_LEVEL_PLACEHOLDER } from '../rbac/permissions'

const SENTINEL = '-- ROLE-UNIFY-01 data backfill'

export function buildRoleLevelBackfillSql(): string {
  const levelUpdates = Object.entries(BUILTIN_ROLE_LEVELS).map(
    ([name, level]) =>
      `UPDATE \`role_definitions\` SET \`level\` = ${level} WHERE \`is_built_in\` = 1 AND \`name\` = '${name}';`,
  )

  return [
    SENTINEL,
    '-- Rename Owner → Super Admin. Idempotent: WHERE name = \'Owner\' is a no-op on re-run.',
    'UPDATE `role_definitions` SET `name` = \'Super Admin\' WHERE `name` = \'Owner\';',
    '--> statement-breakpoint',
    '-- Stamp built-in levels (lowest number = highest access). Custom rows stay at the',
    `-- column default (${CUSTOM_ROLE_LEVEL_PLACEHOLDER} = Editor-tier placeholder; GAP-02).`,
    ...levelUpdates.flatMap((stmt, i) =>
      i === 0 ? [stmt] : ['--> statement-breakpoint', stmt],
    ),
    '--> statement-breakpoint',
    `UPDATE \`role_definitions\` SET \`level\` = ${CUSTOM_ROLE_LEVEL_PLACEHOLDER} WHERE \`is_built_in\` = 0;`,
    '--> statement-breakpoint',
    '-- Backfill users.role_definition_id from global_role → representative built-in name.',
    '-- contributor → Editor (existing GLOBAL_TO_ADMIN_ROLE representative). NULL FKs only.',
    'UPDATE `users` u',
    'INNER JOIN `role_definitions` rd',
    '  ON rd.`org_id` = u.`org_id`',
    '  AND rd.`name` = CASE u.`global_role`',
    '    WHEN \'super_admin\' THEN \'Super Admin\'',
    '    WHEN \'admin\' THEN \'Administrator\'',
    '    WHEN \'contributor\' THEN \'Editor\'',
    '    WHEN \'viewer\' THEN \'Viewer\'',
    '  END',
    'SET u.`role_definition_id` = rd.`id`',
    'WHERE u.`role_definition_id` IS NULL;',
    '--> statement-breakpoint',
    '-- Same mapping for project_roles.role (no super_admin at project scope).',
    'UPDATE `project_roles` pr',
    'INNER JOIN `projects` p ON p.`id` = pr.`project_id`',
    'INNER JOIN `role_definitions` rd',
    '  ON rd.`org_id` = p.`org_id`',
    '  AND rd.`name` = CASE pr.`role`',
    '    WHEN \'admin\' THEN \'Administrator\'',
    '    WHEN \'contributor\' THEN \'Editor\'',
    '    WHEN \'viewer\' THEN \'Viewer\'',
    '  END',
    'SET pr.`role_definition_id` = rd.`id`',
    'WHERE pr.`role_definition_id` IS NULL;',
    '',
  ].join('\n')
}

function appendOrWrite(targetPath: string, dataSql: string): void {
  if (!existsSync(targetPath)) {
    writeFileSync(targetPath, dataSql)
    return
  }
  const existing = readFileSync(targetPath, 'utf8')
  const sentinelAt = existing.indexOf(SENTINEL)
  const base = sentinelAt >= 0 ? existing.slice(0, sentinelAt).trimEnd() + '\n' : existing.trimEnd() + '\n--> statement-breakpoint\n'
  writeFileSync(targetPath, `${base}${dataSql}`)
}

const here = dirname(fileURLToPath(import.meta.url))
const defaultOut = resolve(here, '../../drizzle/0048_role_level_and_backfill.data.sql')
const target = process.argv[2] ? resolve(process.argv[2]) : defaultOut
appendOrWrite(target, buildRoleLevelBackfillSql())
console.log(`Wrote ROLE-UNIFY-01 data backfill to ${target}`)
