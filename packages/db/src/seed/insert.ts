import bcryptjs from 'bcryptjs'
import { sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  folders,
  organisations,
  projectRoles,
  projects,
  testCaseSteps,
  testCases,
  testPlanCases,
  testPlans,
  users,
} from '../../schema'
import type * as schema from '../../schema'
import { createId } from '../utils/id'
import { generatePassword } from '../auth/generate-password'
import { isLocalDatabaseUrl } from '../database-url'
import {
  assertProductionDemoPasswordSafe,
  LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT,
} from '../auth/demo-password-guard'
import { ids, SEED_ORG_SLUG } from './ids'
import { loadOrCreateLocalSeedCredentials } from './local-credentials'

export { LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT } from '../auth/demo-password-guard'

function resolveDemoAdminPassword(): string {
  assertProductionDemoPasswordSafe()
  const fromEnv = process.env.DEMO_USER_PASSWORD
  if (fromEnv && fromEnv.length > 0) return fromEnv
  if (isLocalDatabaseUrl(process.env.DATABASE_URL ?? '')) return LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT
  const generated = generatePassword()
  console.warn(
    '[seed] DEMO_USER_PASSWORD is unset on a remote database. Testlane Admin (demo@example.com) was given a random unknown password. Set DEMO_USER_PASSWORD and reseed before relying on break-glass login.',
  )
  return generated
}
import { demoProjectRefCounterRows, insertDemoProjectSeed } from './demo-project-seed'
import { insertBuiltinRoleDefinitions, SEED_ROLE_DEFINITION_ID } from './admin-seed'
import { insertRequirementsDefectsSeed } from './requirements-defects-seed'
import { insertAuditBackfillSeed } from './audit-backfill-seed'

/** All seed account emails — used for per-account local credential generation. */
export const SEED_EMAILS = [
  'noel.quadri@example.com',
  'riley.chen@example.com',
  'elena.voss@example.com',
  'devon.reyes@example.com',
  'owen.marsh@example.com',
  'sam.okafor@example.com',
  'hana.lindqvist@example.com',
  'tom.bright@example.com',
  'grace.holloway@example.com',
  'isaac.brandt@example.com',
] as const

export async function insertSeedData(
  db: MySql2Database<typeof schema>,
): Promise<Record<string, string>> {
  // BUG-169: upserts, so a full Workspace Reset that kept the org row and seed users (their audit rows stay
  // attached) puts them back as the seed sets them. On an empty database these are plain inserts.
  await db
    .insert(organisations)
    .values({
      id: ids.org,
      slug: SEED_ORG_SLUG,
      name: 'Testlane Development Organisation',
      isActive: true,
    })
    .onDuplicateKeyUpdate({ set: { slug: SEED_ORG_SLUG, name: 'Testlane Development Organisation', isActive: true } })

  await insertBuiltinRoleDefinitions(db)

  const seedPasswords = loadOrCreateLocalSeedCredentials([...SEED_EMAILS])
  const demoAdminPassword = resolveDemoAdminPassword()

  await db.insert(users).values([
    {
      id: ids.users.noel,
      orgId: ids.org,
      email: 'noel.quadri@example.com',
      name: 'Noel Quadri',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.super_admin,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['noel.quadri@example.com']!, 12),
    },
    {
      id: ids.users.riley,
      orgId: ids.org,
      email: 'riley.chen@example.com',
      name: 'Riley Chen',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.super_admin,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['riley.chen@example.com']!, 12),
    },
    {
      id: ids.users.elena,
      orgId: ids.org,
      email: 'elena.voss@example.com',
      name: 'Elena Voss',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['elena.voss@example.com']!, 12),
    },
    {
      id: ids.users.devon,
      orgId: ids.org,
      email: 'devon.reyes@example.com',
      name: 'Devon Reyes',
      // Run Executor (frontend admin role) -> contributor. Was 'admin'; downgraded
      // to match the "Run Executor" designation from Riley's 2026-07-09 role pass.
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['devon.reyes@example.com']!, 12),
    },
    {
      id: ids.users.owen,
      orgId: ids.org,
      email: 'owen.marsh@example.com',
      name: 'Owen Marsh',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['owen.marsh@example.com']!, 12),
    },
    {
      id: ids.users.sam,
      orgId: ids.org,
      email: 'sam.okafor@example.com',
      name: 'Sam Okafor',
      // Editor (frontend admin role) -> contributor. Was 'viewer'; upgraded to
      // match the "Editor" designation from Riley's 2026-07-09 role pass.
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['sam.okafor@example.com']!, 12),
    },
    {
      id: ids.users.hana,
      orgId: ids.org,
      email: 'hana.lindqvist@example.com',
      name: 'Hana Lindqvist',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.viewer,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['hana.lindqvist@example.com']!, 12),
    },
    {
      id: ids.users.tom,
      orgId: ids.org,
      email: 'tom.bright@example.com',
      name: 'Tom Bright',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['tom.bright@example.com']!, 12),
    },
    {
      id: ids.users.grace,
      orgId: ids.org,
      email: 'grace.holloway@example.com',
      name: 'Grace Holloway',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['grace.holloway@example.com']!, 12),
    },
    {
      id: ids.users.demoAdmin,
      orgId: ids.org,
      email: 'demo@example.com',
      name: 'Testlane Admin',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.super_admin,
      isActive: true,
      passwordHash: bcryptjs.hashSync(demoAdminPassword, 12),
    },
    {
      id: ids.users.isaac,
      orgId: ids.org,
      email: 'isaac.brandt@example.com',
      name: 'Isaac Brandt',
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      isActive: true,
      passwordHash: bcryptjs.hashSync(seedPasswords['isaac.brandt@example.com']!, 12),
    },
  ]).onDuplicateKeyUpdate({
    set: {
      orgId: sql.raw('values(`org_id`)'),
      email: sql.raw('values(`email`)'),
      name: sql.raw('values(`name`)'),
      roleDefinitionId: sql.raw('values(`role_definition_id`)'),
      isActive: sql.raw('values(`is_active`)'),
      passwordHash: sql.raw('values(`password_hash`)'),
    },
  })

  // Default workspace roster (reset baseline): Demo Project (richly seeded,
  // via insertDemoProjectSeed below) plus five EMPTY projects — no cases,
  // plans, or runs. Riley's 2026-07-10 spec: DP, Web App, Mobile App, Admin Portal,
  // Payments API, Billing.
  await db.insert(projects).values([
    {
      id: ids.projects.web,
      orgId: ids.org,
      slug: 'web',
      name: 'Web App',
      description: 'Web application QA module',
      status: 'active',
      createdBy: ids.users.noel,
    },
    {
      id: ids.projects.mobile,
      orgId: ids.org,
      slug: 'mobile',
      name: 'Mobile App',
      description: 'Mobile application module',
      status: 'active',
      createdBy: ids.users.noel,
    },
    {
      id: ids.projects.portal,
      orgId: ids.org,
      slug: 'portal',
      name: 'Admin Portal',
      description: 'Back-office administration portal',
      status: 'active',
      createdBy: ids.users.noel,
    },
    {
      id: ids.projects.payments,
      orgId: ids.org,
      slug: 'payments',
      name: 'Payments API',
      description: 'Payments service API',
      status: 'active',
      createdBy: ids.users.noel,
    },
    {
      id: ids.projects.billing,
      orgId: ids.org,
      slug: 'billing',
      name: 'Billing',
      description: 'Billing and invoicing',
      status: 'active',
      createdBy: ids.users.noel,
    },
  ])

  await db.insert(projectRoles).values([
    {
      id: ids.projectRoles.rileyWeb,
      projectId: ids.projects.web,
      userId: ids.users.riley,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: ids.projectRoles.elenaWeb,
      projectId: ids.projects.web,
      userId: ids.users.elena,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.web,
      userId: ids.users.grace,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.web,
      userId: ids.users.demoAdmin,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: ids.projectRoles.owenMobile,
      projectId: ids.projects.mobile,
      userId: ids.users.owen,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.noel,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.riley,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.grace,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.demoAdmin,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.isaac,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.elena,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.devon,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.owen,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.sam,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.hana,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.viewer,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.portal,
      userId: ids.users.tom,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.noel,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.riley,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.grace,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.demoAdmin,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.isaac,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.elena,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.devon,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.owen,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.sam,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.hana,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.viewer,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.payments,
      userId: ids.users.tom,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.noel,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.riley,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.grace,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.demoAdmin,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.admin,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.isaac,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.elena,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.devon,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.owen,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.sam,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.hana,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.viewer,
      grantedBy: ids.users.noel,
    },
    {
      id: createId(),
      projectId: ids.projects.billing,
      userId: ids.users.tom,
      roleDefinitionId: SEED_ROLE_DEFINITION_ID.contributor,
      grantedBy: ids.users.noel,
    },
  ])

  await insertDemoProjectSeed(db)

  // BE-01/Task 1 seed backfill: requirements + defects + audit_log for the
  // Demo Project (see file header) — must run after insertDemoProjectSeed
  // since it looks up that project's cases by title to link against.
  await insertRequirementsDefectsSeed(db)

  // AUDIT-02/Task 8: backfill folder/case/plan/run creation audit_log rows
  // for the Demo Project — must run after insertDemoProjectSeed, which it
  // reads back from.
  await insertAuditBackfillSeed(db)

  // No demo API keys: the Admin panel showed them as if they were real (WI-22).

  await ensureRefCountersTable(db)
  await seedRefCounters(db)

  return { ...seedPasswords, 'demo@example.com': demoAdminPassword }
}

/**
 * BUG-09 / SCHEMA-01 hardening: `ref_counters` is now a real, migrated table
 * (see drizzle/0014_ref_counters_schema_checkpoint.sql + schema.ts's
 * `refCounters`). This function is a defensive fallback only, for any DB
 * that runs `pnpm db:seed` without first running the migration — it
 * idempotently ensures the table exists and its `entity_type` enum is fully
 * widened, so a stale pre-migration DB can't resurface the old "Data
 * truncated for column 'entity_type'" failure on requirement/defect create.
 */
export async function ensureRefCountersTable(
  db: MySql2Database<typeof schema>,
): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ref_counters (
      project_id VARCHAR(26) NOT NULL,
      entity_type ENUM('case', 'run', 'plan', 'requirement', 'defect', 'milestone') NOT NULL,
      next_value INT UNSIGNED NOT NULL DEFAULT 1,
      PRIMARY KEY (project_id, entity_type)
    )
  `)
  // Widen enum on older local DBs that were created with case/run/plan only
  // (requirement/defect minting needs these values — S2-04 / BUG-06). Keep it in step with schema.ts's
  // refCounters list: N-BUG-75, it dropped 0095's 'milestone' and broke milestone creation after a seed or a reset.
  await db.execute(sql`
    ALTER TABLE ref_counters
    MODIFY COLUMN entity_type ENUM('case', 'run', 'plan', 'requirement', 'defect', 'milestone') NOT NULL
  `)
}

export async function seedRefCounters(db: MySql2Database<typeof schema>): Promise<void> {
  type RefCounterRow = {
    projectId: string
    entityType: 'case' | 'run' | 'plan' | 'requirement' | 'defect' | 'milestone'
    nextValue: number
  }
  const emptyProjectIds = [
    ids.projects.web,
    ids.projects.mobile,
    ids.projects.portal,
    ids.projects.payments,
    ids.projects.billing,
  ]
  const entityTypes: RefCounterRow['entityType'][] = [
    'case',
    'run',
    'plan',
    'requirement',
    'defect',
    // BUG-591: milestones mint MS-<n> from ref_counters too (0095).
    'milestone',
  ]
  const rows: RefCounterRow[] = [
    ...emptyProjectIds.flatMap((projectId) =>
      entityTypes.map((entityType) => ({ projectId, entityType, nextValue: 1 })),
    ),
    ...demoProjectRefCounterRows(),
  ]

  for (const row of rows) {
    await db.execute(sql`
      INSERT INTO ref_counters (project_id, entity_type, next_value)
      VALUES (${row.projectId}, ${row.entityType}, ${row.nextValue})
      ON DUPLICATE KEY UPDATE next_value = ${row.nextValue}
    `)
  }
}
