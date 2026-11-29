import React, { type ReactNode } from 'react'
import { Box, Text } from '../../ink.js'
import { Select } from '../CustomSelect/select.js'
import { useWizard } from '../wizard/index.js'
import { WizardDialogLayout } from '../wizard/WizardDialogLayout.js'
import {
  VERTEX_STEP,
  type VertexAuthMethod,
  type VertexWizardData,
} from './steps.js'

export function AuthMethodStep(): ReactNode {
  const { goBack, goToStep, updateWizardData, wizardData } =
    useWizard<VertexWizardData>()

  const options = [
    {
      label: 'Application Default Credentials (gcloud auth)',
      value: 'adc' as const,
    },
    { label: 'Service account key file', value: 'serviceAccount' as const },
    {
      label: 'Use credentials already in my environment',
      value: 'environment' as const,
    },
  ]

  const nextStep: Record<VertexAuthMethod, number> = {
    adc: VERTEX_STEP.PROJECT,
    serviceAccount: VERTEX_STEP.SERVICE_ACCOUNT,
    environment: VERTEX_STEP.PROJECT,
  }

  const handleChange = (value: string): void => {
    const authMethod = value as VertexAuthMethod
    updateWizardData({ authMethod })
    goToStep(nextStep[authMethod])
  }

  return (
    <WizardDialogLayout subtitle="How do you authenticate to Google Cloud?">
      <Box flexDirection="column" gap={1}>
        <Text dimColor>
          Claude Code uses the standard GCP credential chain. Pick the method
          you already use with gcloud or in your deployment.
        </Text>
        <Select
          options={options}
          defaultValue={wizardData.authMethod}
          onChange={handleChange}
          onCancel={goBack}
        />
      </Box>
    </WizardDialogLayout>
  )
}
