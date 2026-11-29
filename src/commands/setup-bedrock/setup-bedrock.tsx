import * as React from 'react'
import { useState } from 'react'
import { BedrockSetupWizard } from '../../components/BedrockSetup/BedrockSetupWizard.js'
import { Box, Text, useApp } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  logEvent('tengu_bedrock_setup_started', {})
  return <SetupBedrock onDone={onDone} />
}

function SetupBedrock({
  onDone,
}: {
  onDone: LocalJSXCommandOnDone
}): React.ReactNode {
  const app = useApp()
  const [message, setMessage] = useState<string | null>(null)

  useKeybinding(
    'confirm:yes',
    () => {
      app.exit()
      void import('../../utils/execRelaunch.js').then(m => m.execRelaunch())
    },
    { context: 'Confirmation', isActive: message !== null },
  )

  if (message !== null) {
    return (
      <Box flexDirection="column" gap={1} marginTop={1}>
        <Text color="success">{message}</Text>
        <Text dimColor>
          Press <Text bold>Enter</Text> to restart Claude Code.
        </Text>
      </Box>
    )
  }

  return (
    <BedrockSetupWizard
      onComplete={message => setMessage(message)}
      onCancel={() => {
        logEvent('tengu_bedrock_setup_cancelled', {})
        onDone()
      }}
    />
  )
}
