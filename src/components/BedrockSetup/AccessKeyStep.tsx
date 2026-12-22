import React, { type ReactNode, useState } from 'react'
import {
  type FormField,
  MultiFieldForm,
} from '../design-system/MultiFieldForm.js'
import { useWizard } from '../wizard/index.js'
import type { BedrockWizardData } from './steps.js'

const FIELDS: FormField[] = [
  {
    type: 'text',
    key: 'accessKeyId',
    label: 'Access key ID',
    placeholder: 'AKIA…',
    required: true,
  },
  {
    type: 'text',
    key: 'secretAccessKey',
    label: 'Secret access key',
    mask: '*',
    required: true,
  },
  {
    type: 'text',
    key: 'sessionToken',
    label: 'Session token',
    mask: '*',
    hint: () =>
      'Only needed for temporary credentials from STS. Leave empty for long-lived keys.',
  },
]

export function AccessKeyStep(): ReactNode {
  const { goBack, goNext, updateWizardData, wizardData, title } =
    useWizard<BedrockWizardData>()
  const [values, setValues] = useState({
    accessKeyId: wizardData.accessKeyId ?? '',
    secretAccessKey: wizardData.secretAccessKey ?? '',
    sessionToken: wizardData.sessionToken ?? '',
  })

  const handleSubmit = (): void => {
    updateWizardData({
      accessKeyId: values.accessKeyId.trim(),
      secretAccessKey: values.secretAccessKey.trim(),
      sessionToken: values.sessionToken.trim() || undefined,
    })
    goNext()
  }

  return (
    <MultiFieldForm
      title={title ?? 'Set up AWS Bedrock'}
      subtitle="AWS access keys"
      fields={FIELDS}
      values={values}
      onChange={(key, value) => setValues(prev => ({ ...prev, [key]: value }))}
      onSubmit={handleSubmit}
      onCancel={goBack}
      submitLabel="Continue"
    />
  )
}
