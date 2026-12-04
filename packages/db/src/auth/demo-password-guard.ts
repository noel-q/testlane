/** Must match `.env.example`. Local-only fallback when DEMO_USER_PASSWORD is unset. */
export const LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT = 'testlane-demo-admin-local'

/**
 * Reject the documented local-dev literal when NODE_ENV=production.
 * Covers seed and app boot — operator diligence is not sufficient for this guarantee.
 */
export function assertProductionDemoPasswordSafe(): void {
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.DEMO_USER_PASSWORD === LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT
  ) {
    throw new Error(
      'DEMO_USER_PASSWORD cannot be the local-dev default (testlane-demo-admin-local) when NODE_ENV=production.',
    )
  }
}
