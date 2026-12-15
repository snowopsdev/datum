'use client'

import { useField } from '@payloadcms/ui'
import type { SelectFieldClientComponent } from 'payload'
import './settings.css'

/** Optional single-value settings. Native labels, selection and clearing work from the keyboard. */
export const SettingsSelect: SelectFieldClientComponent = ({
  field,
  path: fieldPath,
  readOnly,
}) => {
  const { path, setValue, value, disabled, errorMessage, showError } = useField<string | null>({
    potentiallyStalePath: fieldPath,
  })
  const id = `setting-${path}`
  return (
    <div className="field-type datum-setting">
      <label htmlFor={id}>{String(field.label || field.name)}</label>
      <select
        id={id}
        name={path}
        disabled={disabled || readOnly}
        value={value ?? ''}
        aria-invalid={showError || undefined}
        aria-describedby={`${id}-help`}
        onChange={(event) => setValue(event.target.value || null)}
      >
        <option value="">Use default</option>
        {field.options.map((opt) =>
          typeof opt === 'string' ? (
            <option key={opt}>{opt}</option>
          ) : (
            <option key={opt.value} value={opt.value}>
              {String(opt.label)}
            </option>
          ),
        )}
      </select>
      <div id={`${id}-help`}>{String(field.admin?.description ?? '')}</div>
      {showError && <div role="alert">{errorMessage}</div>}
    </div>
  )
}
