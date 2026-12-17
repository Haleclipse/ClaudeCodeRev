import React, { type ReactNode, useState } from 'react'
import { Box, Text } from '../../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { shortenHomePath } from '../../utils/path.js'
import {
  getSettingsFilePathForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'
import { Select } from '../CustomSelect/select.js'
import { StatusIcon } from '../design-system/StatusIcon.js'
import { useWizard } from '../wizard/index.js'
import { WizardDialogLayout } from '../wizard/WizardDialogLayout.js'
import type { VertexWizardData } from './steps.js'

function buildVertexEnv(
  data: VertexWizardData,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_FOUNDRY: undefined,
    CLAUDE_CODE_USE_ANTHROPIC_AWS: undefined,
    ANTHROPIC_VERTEX_PROJECT_ID: data.projectId,
    CLOUD_ML_REGION: data.region,
    GOOGLE_APPLICATION_CREDENTIALS: undefined,
    ANTHROPIC_DEFAULT_SONNET_MODEL: undefined,
    ANTHROPIC_DEFAULT_OPUS_MODEL: undefined,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: undefined,
    ANTHROPIC_SMALL_FAST_MODEL: undefined,
  }
  if (data.authMethod === 'serviceAccount')
    env.GOOGLE_APPLICATION_CREDENTIALS = data.keyFile
  if (data.pinSonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = data.pinSonnet
  if (data.pinOpus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = data.pinOpus
  if (data.pinHaiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = data.pinHaiku
  return env
}

export function ConfirmStep({
  onComplete,
}: {
  onComplete: (message: string) => void
}): ReactNode {
  const { goBack, wizardData } = useWizard<VertexWizardData>()
  const [error, setError] = useState<string | null>(null)
  const settingsPath = shortenHomePath(
    getSettingsFilePathForSource('userSettings') ?? '~/.claude/settings.json',
  )

  const env = buildVertexEnv(wizardData)
  const entries = Object.entries(env).filter(entry => entry[1] !== undefined)

  const handleSave = (): void => {
    const { error: saveError } = updateSettingsForSource('userSettings', {
      env,
    })
    if (saveError) {
      setError(saveError.message)
      return
    }
    logEvent('tengu_vertex_setup_complete', {
      auth_method:
        wizardData.authMethod as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      pinned_models: String(
        Boolean(
          wizardData.pinSonnet || wizardData.pinOpus || wizardData.pinHaiku,
        ),
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      verified: String(
        Boolean(wizardData.verifiedIdentity),
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    onComplete(
      `Vertex AI configuration saved to ${settingsPath}.${wizardData.authMethod === 'adc' ? ' When your ADC token expires, run `gcloud auth application-default login` — Claude Code picks up refreshed credentials automatically.' : ''}`,
    )
  }

  return (
    <WizardDialogLayout subtitle="Confirm and save">
      <Box flexDirection="column" gap={1}>
        <Text>These will be written to {settingsPath} under env:</Text>
        <Box flexDirection="column">
          {entries.map(([key, value]) => (
            <Text key={key}>
              {'  '}
              <Text color="suggestion">{key}</Text> = {value}
            </Text>
          ))}
        </Box>
        {wizardData.verifiedIdentity && (
          <Text dimColor>
            <StatusIcon status="success" withSpace />
            Verified as {wizardData.verifiedIdentity}
          </Text>
        )}
        {error && <Text color="error">{error}</Text>}
        <Select
          options={[
            { label: 'Save', value: 'save' },
            { label: 'Cancel', value: 'cancel' },
          ]}
          onChange={value => {
            if (value === 'save') handleSave()
            else goBack()
          }}
          onCancel={goBack}
        />
      </Box>
    </WizardDialogLayout>
  )
}
