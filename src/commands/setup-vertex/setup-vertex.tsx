import * as React from 'react'
import { useState } from 'react'
import { VertexSetupWizard } from '../../components/VertexSetup/VertexSetupWizard.js'
import { Box, Text, useApp } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  logEvent('tengu_vertex_setup_started', {})
  return <SetupVertex onDone={onDone} />
}

function SetupVertex({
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
    <VertexSetupWizard
      onComplete={message => setMessage(message)}
      onCancel={() => {
        logEvent('tengu_vertex_setup_cancelled', {})
        onDone()
      }}
    />
  )
}
