import { and, eq } from 'drizzle-orm'
import { roleDefinitions } from '../../schema'
import { db } from '../index'
import type { AdminUserRole } from './permissions'

/**
 * Resolve a built-in `role_definitions.id` by name in an org.
 * Used when an insert needs a representative built-in (project create,
 * clone). Not an authorization check.
 */
export async function lookupBuiltinRoleDefinitionId(
  orgId: string,
  name: AdminUserRole,
): Promise<string> {
  const [row] = await db
    .select({ id: roleDefinitions.id })
    .from(roleDefinitions)
    .where(
      and(
        eq(roleDefinitions.orgId, orgId),
        eq(roleDefinitions.name, name),
        eq(roleDefinitions.isBuiltIn, true),
      ),
    )
    .limit(1)
  if (!row) {
    throw new Error(`Built-in role "${name}" is missing for organisation ${orgId}`)
  }
  return row.id
}
