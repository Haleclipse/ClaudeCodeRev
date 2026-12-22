import React, { useState } from 'react'
import {
  type FormField,
  MultiFieldForm,
} from '../../components/design-system/MultiFieldForm.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import type {
  PluginOptionSchema,
  PluginOptionValues,
} from '../../utils/plugins/pluginOptionsStorage.js'

/**
 * Build the onSave payload from collected string inputs.
 *
 * Sensitive fields are never prepopulated in the text buffer (security), so
 * an untouched sensitive field contains '' in collected. To avoid silently
 * wiping saved secrets on reconfigure: if a sensitive field is '' AND
 * initialValues has a value for it, OMIT the key entirely. savePluginOptions
 * only writes keys it receives, so omitting = keep existing.
 *
 * Exported for unit testing.
 */
export function buildFinalValues(
  fields: string[],
  collected: Record<string, string>,
  configSchema: PluginOptionSchema,
  initialValues: PluginOptionValues | undefined,
): PluginOptionValues {
  const finalValues: PluginOptionValues = {}
  for (const fieldKey of fields) {
    const schema = configSchema[fieldKey]
    const firstLine =
      (collected[fieldKey] ?? '').split(/\r\n|\r|\n/, 1)[0] ?? ''
    const value = firstLine.trim()

    if (
      schema?.sensitive === true &&
      value === '' &&
      initialValues?.[fieldKey] !== undefined
    ) {
      continue
    }

    if (schema?.type === 'number') {
      // Number('') returns 0, not NaN — omit blank number inputs so
      // validateUserConfig's required check actually catches them.
      if (value === '') continue
      const num = Number(value)
      finalValues[fieldKey] = Number.isNaN(num) ? value : num
    } else if (schema?.type === 'boolean') {
      finalValues[fieldKey] = isEnvTruthy(value)
    } else {
      finalValues[fieldKey] = value
    }
  }
  return finalValues
}

type Props = {
  title: string
  subtitle: string
  configSchema: PluginOptionSchema
  /** Pre-fill fields when reconfiguring. Sensitive fields are not prepopulated. */
  initialValues?: PluginOptionValues
  onSave: (config: PluginOptionValues) => void
  onCancel: () => void
}

export function PluginOptionsDialog({
  title,
  subtitle,
  configSchema,
  initialValues,
  onSave,
  onCancel,
}: Props): React.ReactNode {
  const fields = Object.keys(configSchema)
  // Prepopulate from initialValues but skip sensitive fields — we don't
  // want to echo secrets back into the text buffer.
  const [values, setValues] = useState(() => {
    const initial: Record<string, string> = {}
    for (const key of fields) {
      const v =
        configSchema[key]?.sensitive === true ? undefined : initialValues?.[key]
      initial[key] = v === undefined ? '' : String(v)
    }
    return initial
  })
  const formFields = fields.map((key): FormField => {
    const schema = configSchema[key]
    const isSensitive = schema?.sensitive === true
    const hasSavedSecret = isSensitive && initialValues?.[key] !== undefined
    return {
      type: 'text',
      key,
      label: schema?.title || key,
      required: schema?.required === true && !hasSavedSecret,
      mask: isSensitive ? '*' : undefined,
      placeholder: hasSavedSecret ? '(unchanged)' : undefined,
      hint: () => schema?.description,
    }
  })

  if (fields.length === 0) {
    return null
  }

  return (
    <MultiFieldForm
      title={title}
      subtitle={subtitle}
      fields={formFields}
      values={values}
      onChange={(key, value) => setValues(prev => ({ ...prev, [key]: value }))}
      onSubmit={() =>
        onSave(buildFinalValues(fields, values, configSchema, initialValues))
      }
      onCancel={onCancel}
      submitLabel="Save configuration"
    />
  )
}
