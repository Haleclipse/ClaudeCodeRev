import { basename } from 'path'
import * as React from 'react'
import { useEffect, useState } from 'react'
import { getOriginalCwd } from '../bootstrap/state.js'
import {
  buildActiveFooterText,
  buildIdleFooterText,
  REPL_FAILED_FOOTER_TEXT,
  getBridgeStatus,
} from '../bridge/bridgeStatusUtil.js'
import {
  BRIDGE_FAILED_INDICATOR,
  BRIDGE_READY_INDICATOR,
} from '../constants/figures.js'
import { useRegisterOverlay } from '../context/overlayContext.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import { Box, Text } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import { getBranch } from '../utils/git.js'
import { setUserSetting } from '../utils/settings/configSettings.js'
import { Byline } from './design-system/Byline.js'
import { Dialog } from './design-system/Dialog.js'
import { ErrorText } from './design-system/ErrorText.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'

type Props = {
  onDone: () => void
}

export function BridgeDialog({ onDone }: Props): React.ReactNode {
  'use no memo'
  useRegisterOverlay('bridge-dialog')

  const connected = useAppState(s => s.replBridgeConnected)
  const sessionActive = useAppState(s => s.replBridgeSessionActive)
  const reconnecting = useAppState(s => s.replBridgeReconnecting)
  const connectUrl = useAppState(s => s.replBridgeConnectUrl)
  const sessionUrl = useAppState(s => s.replBridgeSessionUrl)
  const error = useAppState(s => s.replBridgeError)
  const explicit = useAppState(s => s.replBridgeExplicit)
  const environmentId = useAppState(s => s.replBridgeEnvironmentId)
  const sessionId = useAppState(s => s.replBridgeSessionId)
  const verbose = useAppState(s => s.verbose)
  const setAppState = useSetAppState()

  const [showQR, setShowQR] = useState(false)
  const [qrText, setQrText] = useState('')
  const [branchName, setBranchName] = useState('')

  const repoName = basename(getOriginalCwd())

  // Fetch branch name on mount
  useEffect(() => {
    getBranch()
      .then(setBranchName)
      .catch(() => {})
  }, [])

  // The URL to display/QR: session URL when connected, connect URL when ready
  const displayUrl = sessionActive ? sessionUrl : connectUrl

  // Generate QR code when URL changes or QR is toggled on; the QR library is
  // loaded on first use
  useEffect(() => {
    if (!showQR || !displayUrl) {
      setQrText('')
      return
    }
    import('qrcode')
      .then(({ toString }) =>
        toString(displayUrl, {
          type: 'utf8',
          errorCorrectionLevel: 'L',
          small: true,
        }),
      )
      .then(setQrText)
      .catch(() => setQrText(''))
  }, [showQR, displayUrl])

  useKeybindings(
    {
      'confirm:yes': onDone,
      'confirm:toggle': () => {
        setShowQR(prev => !prev)
      },
    },
    { context: 'Confirmation' },
  )

  // Raw 'd' key for disconnect, not a configurable keybinding action
  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'd' && !e.ctrl && !e.meta) {
      e.preventDefault()
      // Persist opt-out only for CLI-flag/command-activated bridge.
      // Config-driven and GB-auto-connect users get session-only disconnect
      // — writing false would silently undo a Settings choice or opt a
      // GB-rollout user out permanently.
      if (explicit) {
        setUserSetting('remoteControlAtStartup', false)
      }
      setAppState(prev => {
        if (!prev.replBridgeEnabled) return prev
        return { ...prev, replBridgeEnabled: false }
      })
      onDone()
    }
  }

  const { label: statusLabel, color: statusColor } = getBridgeStatus({
    error,
    connected,
    sessionActive,
    reconnecting,
  })
  const indicator = error ? BRIDGE_FAILED_INDICATOR : BRIDGE_READY_INDICATOR
  const qrLines = qrText ? qrText.split('\n').filter(l => l.length > 0) : []

  // Build suffix with repo and branch (matches standalone bridge format)
  const contextParts: string[] = []
  if (repoName) contextParts.push(repoName)
  if (branchName) contextParts.push(branchName)
  const contextSuffix =
    contextParts.length > 0 ? ' \u00b7 ' + contextParts.join(' \u00b7 ') : ''

  // Idle and active footers match standalone bridge; the failed footer is the
  // REPL one ("Run /remote-control to retry")
  const footerText = error
    ? REPL_FAILED_FOOTER_TEXT
    : displayUrl
      ? sessionActive
        ? buildActiveFooterText(displayUrl)
        : buildIdleFooterText(displayUrl)
      : undefined

  return (
    <Dialog title="Remote Control" onCancel={onDone} hideInputGuide>
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Box flexDirection="column">
          <Text>
            <Text color={statusColor}>
              {indicator} {statusLabel}
            </Text>
            <Text dimColor>{contextSuffix}</Text>
          </Text>
          <ErrorText error={error} />
          {verbose && environmentId && (
            <Text dimColor>Environment: {environmentId}</Text>
          )}
          {verbose && sessionId && <Text dimColor>Session: {sessionId}</Text>}
        </Box>
        {showQR && qrLines.length > 0 && (
          <Box flexDirection="column">
            {qrLines.map((line, i) => (
              <Text key={i}>{line}</Text>
            ))}
          </Box>
        )}
        {footerText && <Text dimColor>{footerText}</Text>}
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint chord="d" action="disconnect" />
            <Text>space for QR code</Text>
            <KeyboardShortcutHint chord={['enter', 'escape']} action="close" />
          </Byline>
        </Text>
      </Box>
    </Dialog>
  )
}
