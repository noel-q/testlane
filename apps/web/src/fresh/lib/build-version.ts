/**
 * The running build's version as people see it: `v<version>`, or "dev build" outside the deploy
 * pipeline (testlane-shared.mdc §11). The profile menu and Admin > About both use this, so the two
 * can't disagree (WI-27).
 */
export function appBuildVersionLabel(): string {
  const version = process.env.NEXT_PUBLIC_APP_BUILD_VERSION
  return version ? `v${version}` : 'dev build'
}
