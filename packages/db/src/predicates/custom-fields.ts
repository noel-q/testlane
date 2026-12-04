/**
 * Map a project's active custom-field definitions onto FilterFieldDef so they
 * append to the same flat Cases registry. No React, no provider imports.
 */

import { OPERATORS_BY_TYPE } from './registry'
import type { FilterFieldDef, FilterFieldType, FilterOperator } from './types'

/** The subset of a custom-field definition this mapper reads. */
export interface CustomFieldInput {
  id: string
  name: string
  type: string
  values?: string[]
  asDropdown?: boolean
}

function def(
  id: string,
  label: string,
  type: FilterFieldType,
  valueSource: FilterFieldDef['valueSource'],
  operators: FilterOperator[],
): FilterFieldDef {
  for (const op of operators) {
    if (!OPERATORS_BY_TYPE[type].includes(op)) {
      throw new Error(`Operator ${op} is not allowed on field type ${type}`)
    }
  }
  return { id, label, type, valueSource, operators }
}

/**
 * One custom field → one FilterFieldDef. Field `id` is the public URL id.
 * Date / Date & Time fall through to free-text `contains` — `between` is deferred.
 */
export function customFieldToFilterDef(field: CustomFieldInput): FilterFieldDef {
  const id = field.id
  const label = field.name

  if (field.type === 'Multi-Select') {
    return def(id, label, 'multiEnum', { kind: 'customField', fieldId: id }, OPERATORS_BY_TYPE.multiEnum)
  }
  if (field.type === 'Boolean') {
    return def(
      id,
      label,
      'enum',
      {
        kind: 'static',
        choices: [
          { value: 'true', label: 'Yes' },
          { value: 'false', label: 'No' },
        ],
      },
      OPERATORS_BY_TYPE.enum,
    )
  }
  if (field.type === 'Text' && field.asDropdown) {
    return def(id, label, 'enum', { kind: 'customField', fieldId: id }, OPERATORS_BY_TYPE.enum)
  }
  if (field.type === 'Number (integer)' || field.type === 'Number (float)') {
    return def(id, label, 'text', { kind: 'none' }, ['equals', 'not_equals'])
  }
  return def(id, label, 'text', { kind: 'none' }, OPERATORS_BY_TYPE.text)
}

export function customFieldsToFilterDefs(fields: CustomFieldInput[]): FilterFieldDef[] {
  return fields.map(customFieldToFilterDef)
}
