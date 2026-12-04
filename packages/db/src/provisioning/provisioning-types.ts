/**
 * IAM outbound event contract (draft — RAD confirmation pending).
 *
 * Deviations from the Project Hub guide, kept here so a later field-name
 * change is isolated:
 * - `user.name` is a single string (Testlane `users.name` is not first/last).
 * - `scope` is optional and omitted until ProjectService wiring exists.
 * - `actorEmail` is optional and omitted (UserService only has actorId).
 */

export type ProvisioningAction = 'access.granted' | 'access.updated' | 'access.revoked'

export type ProvisioningUser = {
  id: string
  email: string
  name: string
}

export type ProvisioningEvent = {
  version: string
  action: ProvisioningAction
  user: ProvisioningUser
  role?: string
  scope?: { projectIds?: string[] }
  actorEmail?: string
  source: string
  occurredAt: string
}

export type ProvisioningPublishInput = Omit<
  ProvisioningEvent,
  'version' | 'source' | 'occurredAt'
>

export function actionForUserUpdate(becomingDisabled: boolean): ProvisioningAction {
  return becomingDisabled ? 'access.revoked' : 'access.updated'
}
