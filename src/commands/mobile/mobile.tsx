import { toString as qrToString } from 'qrcode'
import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { Byline } from '../../components/design-system/Byline.js'
import { ExitHint } from '../../components/design-system/ExitHint.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { Pane } from '../../components/design-system/Pane.js'
import { Tab, Tabs } from '../../components/design-system/Tabs.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'

type Platform = 'ios' | 'android'

type Props = {
  onDone: () => void
}

const PLATFORMS: Record<Platform, { url: string }> = {
  ios: {
    url: 'https://apps.apple.com/app/claude-by-anthropic/id6473753684',
  },
  android: {
    url: 'https://play.google.com/store/apps/details?id=com.anthropic.claude',
  },
}

function MobileQRCode({ onDone }: Props): React.ReactNode {
  const [qrCodes, setQrCodes] = useState<Record<Platform, string>>({
    ios: '',
    android: '',
  })

  // Generate both QR codes upfront to avoid flicker when switching
  useEffect(() => {
    async function generateQRCodes(): Promise<void> {
      const [ios, android] = await Promise.all([
        qrToString(PLATFORMS.ios.url, {
          type: 'utf8',
          errorCorrectionLevel: 'L',
          margin: 2,
        }),
        qrToString(PLATFORMS.android.url, {
          type: 'utf8',
          errorCorrectionLevel: 'L',
          margin: 2,
        }),
      ])
      setQrCodes({ ios, android })
    }
    generateQRCodes().catch(() => {
      // QR generation failed, leave empty
    })
  }, [])

  const handleClose = useCallback(() => {
    onDone()
  }, [onDone])

  useKeybinding('confirm:no', handleClose, { context: 'Confirmation' })

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'q' && !e.ctrl && !e.meta) {
      e.preventDefault()
      onDone()
    }
  }

  return (
    <Pane>
      <Box flexDirection="column" onKeyDown={handleKeyDown}>
        <Tabs title="Mobile">
          <Tab title="iOS" id="ios">
            <PlatformQRCode qrCode={qrCodes.ios} url={PLATFORMS.ios.url} />
          </Tab>
          <Tab title="Android" id="android">
            <PlatformQRCode
              qrCode={qrCodes.android}
              url={PLATFORMS.android.url}
            />
          </Tab>
        </Tabs>

        {/* Controls */}
        <ExitHint>
          <Byline>
            <KeyboardShortcutHint chord={['left', 'right']} action="switch" />
            <KeyboardShortcutHint chord="escape" action="close" />
          </Byline>
        </ExitHint>
      </Box>
    </Pane>
  )
}

function PlatformQRCode({
  qrCode,
  url,
}: {
  qrCode: string
  url: string
}): React.ReactNode {
  const lines = qrCode.split('\n').filter(line => line.length > 0)

  return (
    <Box flexDirection="column">
      {lines.map((line, i) => (
        <Text key={i}>{line}</Text>
      ))}
      <Text dimColor>{url}</Text>
    </Box>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  return <MobileQRCode onDone={onDone} />
}
