import { homedir } from 'os'
import { join } from 'path'
import React, { type ReactNode, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Byline } from '../design-system/Byline.js'
import { ErrorText } from '../design-system/ErrorText.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import TextInput from '../TextInput.js'
import { useWizard } from '../wizard/index.js'
import { WizardDialogLayout } from '../wizard/WizardDialogLayout.js'
import { VERTEX_STEP, type VertexWizardData } from './steps.js'

export function ServiceAccountStep(): ReactNode {
  const { goBack, goToStep, updateWizardData, wizardData } =
    useWizard<VertexWizardData>()
  const [value, setValue] = useState(wizardData.keyFile ?? '')
  const [cursorOffset, setCursorOffset] = useState(value.length)
  const [error, setError] = useState<string | null>(null)

  useKeybinding('confirm:no', goBack, { context: 'Settings' })

  const handleSubmit = (): void => {
    const trimmed = value.trim()
    if (!trimmed) {
      setError('Path is required')
      return
    }
    setError(null)
    const keyFile =
      trimmed === '~' || trimmed.startsWith('~/')
        ? join(homedir(), trimmed.slice(1))
        : trimmed
    updateWizardData({ keyFile })
    goToStep(VERTEX_STEP.PROJECT)
  }

  return (
    <WizardDialogLayout
      subtitle="Service account key"
      footerText={
        <Byline>
          <KeyboardShortcutHint chord="enter" action="continue" />
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Settings"
            fallback="Esc"
            description="go back"
          />
        </Byline>
      }
    >
      <Box flexDirection="column">
        <Text>Path to the service account JSON key file.</Text>
        <Text dimColor>
          Download one from the GCP console under IAM → Service Accounts → Keys
          → Add key.
        </Text>
        <Box marginTop={1}>
          <TextInput
            value={value}
            onChange={setValue}
            onSubmit={handleSubmit}
            placeholder="~/keys/my-project-vertex.json"
            columns={60}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            focus
            showCursor
          />
        </Box>
        {error && (
          <Box marginTop={1}>
            <ErrorText error={error} />
          </Box>
        )}
      </Box>
    </WizardDialogLayout>
  )
}
