/**
 * The pure rule behind the custom-field org-wide gate (WI-167, WI-202): which before/after pairs an actor
 * without Manage custom fields for all projects may not make. No database.
 * Run from packages/db:
 *   node --import tsx --test services/custom-field-org-wide-rule.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  IN_NEW_PROJECTS_REFUSAL,
  orgWideFieldSettingsRefusal,
  REQUIRED_ON_ALL_PROJECTS_REFUSAL,
  type OrgWideFieldSettings,
} from './CustomFieldService'

const states: OrgWideFieldSettings[] = []
for (const inNewProjects of [false, true]) {
  for (const required of [false, true]) {
    for (const coversEveryProject of [false, true]) {
      states.push({ inNewProjects, required, coversEveryProject })
    }
  }
}
const requiredOnAll = (s: OrgWideFieldSettings) => s.required && s.coversEveryProject
const label = (s: OrgWideFieldSettings | null) =>
  s ? `inNew=${s.inNewProjects} required=${s.required} all=${s.coversEveryProject}` : 'none'

describe('orgWideFieldSettingsRefusal', () => {
  it('uses the two messages word for word', () => {
    assert.equal(IN_NEW_PROJECTS_REFUSAL, 'Changing "Add automatically in new projects" needs the Manage custom fields for all projects permission.')
    assert.equal(
      REQUIRED_ON_ALL_PROJECTS_REFUSAL,
      'Making a field required on all active projects, or changing one that is, needs the Manage custom fields for all projects permission.',
    )
  })

  it('refuses exactly the pairs that change Add automatically or required on all projects', () => {
    for (const before of [null, ...states]) {
      for (const after of states) {
        const inNewBefore = before?.inNewProjects ?? false
        const allBefore = before ? requiredOnAll(before) : false
        const expected =
          inNewBefore !== after.inNewProjects
            ? IN_NEW_PROJECTS_REFUSAL
            : allBefore !== requiredOnAll(after)
              ? REQUIRED_ON_ALL_PROJECTS_REFUSAL
              : null
        assert.equal(orgWideFieldSettingsRefusal(before, after), expected, `${label(before)} -> ${label(after)}`)
      }
    }
  })

  it('checks Add automatically first when both change', () => {
    assert.equal(
      orgWideFieldSettingsRefusal(null, { inNewProjects: true, required: true, coversEveryProject: true }),
      IN_NEW_PROJECTS_REFUSAL,
    )
  })

  it('allows a required field on chosen projects, and an unchanged org-wide field', () => {
    assert.equal(orgWideFieldSettingsRefusal(null, { inNewProjects: false, required: true, coversEveryProject: false }), null)
    assert.equal(orgWideFieldSettingsRefusal(null, { inNewProjects: false, required: false, coversEveryProject: true }), null)
    const orgWide = { inNewProjects: true, required: true, coversEveryProject: true }
    assert.equal(orgWideFieldSettingsRefusal(orgWide, { ...orgWide }), null)
  })

  it('refuses narrowing, unticking Required and widening a required field', () => {
    const orgWide = { inNewProjects: false, required: true, coversEveryProject: true }
    assert.equal(orgWideFieldSettingsRefusal(orgWide, { ...orgWide, coversEveryProject: false }), REQUIRED_ON_ALL_PROJECTS_REFUSAL)
    assert.equal(orgWideFieldSettingsRefusal(orgWide, { ...orgWide, required: false }), REQUIRED_ON_ALL_PROJECTS_REFUSAL)
    const chosen = { inNewProjects: false, required: true, coversEveryProject: false }
    assert.equal(orgWideFieldSettingsRefusal(chosen, { ...chosen, coversEveryProject: true }), REQUIRED_ON_ALL_PROJECTS_REFUSAL)
  })
})
