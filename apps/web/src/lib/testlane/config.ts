/** Seeded Demo Project — local / legacy `/runs/api` default (matches `seedRefs`). */
export const TESTLANE_PROJECT_ID = '01SEED00000000000000000016'

/** Demo Project critical-path plan — default plan for legacy `/runs/api` create. */
export const TESTLANE_TEST_PLAN_ID = '01SEED00000000000000000410'

/** Sam Okafor (viewer) — read-only; mutations return 403 from API. */
export const TESTLANE_VIEWER_ACTOR_ID = '01SEED00000000000000000007'

/** Elena Voss (contributor) — read runs and update results. Override via NEXT_PUBLIC_TESTLANE_USER_ID. */
export const TESTLANE_DEV_ACTOR_ID =
  process.env.NEXT_PUBLIC_TESTLANE_USER_ID ?? '01SEED00000000000000000004'

/** Riley Chen (admin) — spawn runs (POST /api/runs requires admin+). */
export const TESTLANE_CREATE_ACTOR_ID = '01SEED00000000000000000003'

export const TESTLANE_USER_HEADER = 'x-testlane-user-id'

/** Local dev: contributor/admin can mutate; viewer cannot. */
export function testlaneCanMutate(actorId: string): boolean {
  return actorId !== TESTLANE_VIEWER_ACTOR_ID
}
