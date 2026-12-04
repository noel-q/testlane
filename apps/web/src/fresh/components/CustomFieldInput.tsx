'use client'

import { useId } from 'react'
import type { AdminCustomField } from '../data/demo-model'
import { isRequiredValueMissing } from '../lib/required-fields'

/**
 * Numeric-type input validation (2026-09-17): before this, `CustomFieldInput`
 * relied entirely on native `<input type="number">` keystroke filtering,
 * which is inconsistent across browsers, does not block a decimal value in
 * an integer field (e.g. "1.5"), and never surfaces an inline error -- a bad
 * value only ever failed at save time, server-side, in
 * `CustomFieldService.toValueRow`. This mirrors that exact server check
 * (`Number(value)` + `Number.isFinite` / `Number.isInteger`) so a case editor
 * gets the same answer the server would give, without a round trip. Both
 * Create Case and the case-detail edit form call this to gate Save and show
 * an inline error, consistent with the CSV-import numeric safeguard.
 */
export function isValidCustomFieldValue(
  field: Pick<AdminCustomField, 'type'>,
  value: string | boolean | string[] | undefined,
): boolean {
  if (field.type !== 'Number (integer)' && field.type !== 'Number (float)') return true
  if (value === undefined || value === null || value === '') return true
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '') return true
  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric)) return false
  if (field.type === 'Number (integer)' && !Number.isInteger(numeric)) return false
  return true
}

export function numericFieldErrorMessage(field: Pick<AdminCustomField, 'type'>): string {
  return field.type === 'Number (integer)' ? 'Enter a whole number.' : 'Enter a valid number.'
}

export function CustomFieldInput({
  field,
  value,
  onChange,
  invalid,
  id,
  labelId,
  ariaInvalid,
}: {
  field: AdminCustomField
  value: string | boolean | string[] | undefined
  onChange: (value: string | boolean | string[]) => void
  invalid?: boolean
  /** The control's id, for a `<label htmlFor>` (a single control only). */
  id?: string
  /** The row label's id: names the Multi-Select option group. */
  labelId?: string
  /** WI-172: an empty required field. */
  ariaInvalid?: boolean
}) {
  const invalidClass = invalid ? 'cf-invalid' : undefined
  const a11y = { id, 'aria-invalid': ariaInvalid ? true : undefined }
  if (field.type === 'Boolean') {
    return (
      <select
        {...a11y}
        className={invalidClass}
        value={value === undefined && field.required ? '' : String(value ?? false)}
        onChange={(event) => onChange(event.target.value === 'true')}
      >
        {field.required ? <option value="" disabled>Select…</option> : null}
        <option value="false">No</option>
        <option value="true">Yes</option>
      </select>
    )
  }
  if (field.type === 'Multi-Line Text') {
    return (
      <textarea
        {...a11y}
        rows={3}
        className={['dp-edit-area', invalidClass].filter(Boolean).join(' ')}
        value={String(value ?? '')}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  }
  if (field.type === 'Multi-Select') {
    const selected = Array.isArray(value) ? value : []
    if ((field.values ?? []).length === 0) {
      return <div className="custom-field-empty">No options configured for this field.</div>
    }
    return (
      <div
        className={['custom-field-options', invalidClass].filter(Boolean).join(' ')}
        role="group"
        aria-labelledby={labelId}
        aria-invalid={ariaInvalid ? true : undefined}
      >
        {(field.values ?? []).map((option) => (
          <label key={option} className="custom-field-option">
            <input
              type="checkbox"
              checked={selected.includes(option)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, option]
                    : selected.filter((item) => item !== option),
                )
              }
            />
            {option}
          </label>
        ))}
      </div>
    )
  }
  if (field.type === 'Text' && field.asDropdown) {
    return (
      <select
        {...a11y}
        className={invalidClass}
        value={String(value ?? '')}
        onChange={(event) => onChange(event.target.value)}
      >
        {field.required ? (
          <option value="" disabled>Select…</option>
        ) : (
          <option value="">—</option>
        )}
        {(field.values ?? []).map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    )
  }

  const inputProps =
    field.type === 'Date'
      ? { type: 'date' }
      : field.type === 'Date & Time'
        ? { type: 'datetime-local' }
        : field.type === 'URL'
          ? { type: 'url', placeholder: 'https://…' }
          : field.type === 'Number (float)'
            ? { type: 'number', step: 'any' }
            : field.type === 'Number (integer)'
              ? { type: 'number', step: '1' }
              : field.type === 'Duration'
                ? { type: 'text', placeholder: 'e.g. 2h 30m' }
                : { type: 'text' }

  return (
    <input
      {...inputProps}
      {...a11y}
      className={invalidClass}
      value={String(value ?? '')}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

/**
 * WI-172: one custom-field row of a case form (Edit case, Create test case): the label with ` *` for a required
 * field, the input, and the error line. With `showRequired`, an empty required field shows its label and border
 * in `--fail` from the start, and turns back the moment it is filled. "This field is required." still comes only
 * after a Save attempt (`requiredError`).
 */
export function CustomFieldFormRow({
  field,
  value,
  onChange,
  showRequired,
  requiredError,
  invalidNumber,
}: {
  field: AdminCustomField
  value: string | boolean | string[] | undefined
  onChange: (value: string | boolean | string[]) => void
  showRequired?: boolean
  requiredError?: boolean
  invalidNumber?: boolean
}) {
  const baseId = useId()
  const missing = !!showRequired && isRequiredValueMissing(field, value)
  // A single control takes the label's htmlFor; the Multi-Select options are a group named by the label.
  const multi = field.type === 'Multi-Select'
  const controlId = multi ? undefined : `${baseId}-control`
  const labelId = `${baseId}-label`
  return (
    <div
      className={['form-field', missing ? 'cf-required-missing' : undefined].filter(Boolean).join(' ')}
      style={{ gridColumn: field.type === 'Multi-Line Text' || multi ? 'span 2' : undefined }}
    >
      <label id={labelId} htmlFor={controlId}>
        {field.name}
        {field.required ? ' *' : ''}
      </label>
      <CustomFieldInput
        field={field}
        value={value}
        onChange={onChange}
        invalid={missing || !!requiredError || !!invalidNumber}
        id={controlId}
        labelId={labelId}
        ariaInvalid={missing}
      />
      {requiredError ? (
        <div className="admin-form-error">This field is required.</div>
      ) : invalidNumber ? (
        <div className="admin-form-error">{numericFieldErrorMessage(field)}</div>
      ) : null}
    </div>
  )
}
