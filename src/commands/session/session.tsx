import { toString as qrToString } from 'qrcode'
import * as React from 'react'
import { useEffect, useState } from 'react'
import { ExitHint } from '../../components/design-system/ExitHint.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { Pane } from '../../components/design-system/Pane.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { logForDebugging } from '../../utils/debug.js'

type Props = {
  onDone: () => void
}

function SessionInfo({ onDone }: Props): React.ReactNode {
  const remoteSessionUrl = useAppState(s => s.remoteSessionUrl)
  const [qrCode, setQrCode] = useState<string>('')

  // Generate QR code when URL is available
  useEffect(() => {
    if (!remoteSessionUrl) return

    const url = remoteSessionUrl
    async function generateQRCode(): Promise<void> {
      const qr = await qrToString(url, {
        type: 'utf8',
        errorCorrectionLevel: 'L',
        margin: 0,
      })
      setQrCode(qr)
    }
    // Intentionally silent fail - URL is still shown so QR is non-critical
    generateQRCode().catch(e => {
      logForDebugging('QR code generation failed', e)
    })
  }, [remoteSessionUrl])

  // Handle ESC to dismiss
  useKeybinding('confirm:no', onDone, { context: 'Confirmation' })

  // Not in remote mode
  if (!remoteSessionUrl) {
    return (
      <Pane>
        <Box marginBottom={1}>
          <Text bold>Remote session</Text>
        </Box>
        <Text color="warning">
          Not in remote mode. Start with `claude --remote` to use this command.
        </Text>
        <Box marginTop={1}>
          <ExitHint>
            <KeyboardShortcutHint chord="escape" action="close" />
          </ExitHint>
        </Box>
      </Pane>
    )
  }

  const lines = qrCode.split('\n').filter(line => line.length > 0)
  const isLoading = lines.length === 0

  return (
    <Pane>
      <Box marginBottom={1}>
        <Text bold>Remote session</Text>
      </Box>

      {/* URL */}
      <Box>
        <Text dimColor>Open in browser: </Text>
        <Text color="ide">{remoteSessionUrl}</Text>
      </Box>

      <Box marginBottom={1}>
        <ExitHint>
          <KeyboardShortcutHint chord="escape" action="cancel" parens />
        </ExitHint>
      </Box>

      {/* QR Code - silently fails if generation errors, URL is still shown */}
      {isLoading ? (
        <Text dimColor>Generating QR code…</Text>
      ) : (
        lines.map((line, i) => <Text key={i}>{line}</Text>)
      )}
    </Pane>
  )
}

export const call: LocalJSXCommandCall = async onDone => {
  return <SessionInfo onDone={onDone} />
}
