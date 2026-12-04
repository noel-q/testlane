import { eq } from 'drizzle-orm'
import { roleDefinitions, users } from '../../schema'
import { getDb } from '../index'

export async function resolveUserById(userId: string): Promise<{
  id: string
  name: string
  roleName: string
} | null> {
  const [user] = await getDb()
    .select({
      id: users.id,
      name: users.name,
      roleName: roleDefinitions.name,
      isActive: users.isActive,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.id, userId))
    .limit(1)

  if (!user?.isActive) return null
  return { id: user.id, name: user.name, roleName: user.roleName }
}
