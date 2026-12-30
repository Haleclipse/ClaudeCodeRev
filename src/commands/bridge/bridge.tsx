import { toString as qrToString } from 'qrcode'
import * as React from 'react'
import { useEffect, useState } from 'react'
import { getBridgeAccessToken } from '../../bridge/bridgeConfig.js'
import { getBridgeDisabledReason } from '../../bridge/bridgeEnabled.js'
import { checkReplBridgeMinVersion } from '../../bridge/replBridgeConfig.js'
import {
  enrollTrustedDeviceIfNeeded,
  isProactiveEnrollmentDisabled,
  isTrustedDeviceUnenrolled,
  PROACTIVE_ENROLLMENT_DISABLED_MESSAGE,
} from '../../bridge/trustedDevice.js'
import {
  BRIDGE_LOGIN_INSTRUCTION,
  REMOTE_CONTROL_DISCONNECTED_MSG,
} from '../../bridge/types.js'
import { Byline } from '../../components/design-system/Byline.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { ListItem } from '../../components/design-system/ListItem.js'
import { shouldShowRemoteCallout } from '../../components/RemoteCallout.js'
import { useRegisterOverlay } from '../../context/overlayContext.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { markRemoteControlUsed } from '../../services/tips/remoteControlUpsell.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { logForDebugging } from '../../utils/debug.js'
import { Login, runPostLoginHooks } from '../login/login.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  name?: string
  context?: ToolUseContext & LocalJSXCommandContext
}

type PrerequisiteFailure =
  | { kind: 'error'; message: string }
  | { kind: 'unenrolled-trusted-device' }

/**
 * /remote-control command — manages the bidirectional bridge connection.
 *
 * When enabled, sets replBridgeEnabled in AppState, which triggers
 * useReplBridge in REPL.tsx to initialize the bridge connection.
 * The bridge registers an environment, creates a session with the current
 * conversation, polls for work, and connects an ingress WebSocket for
 * bidirectional messaging between the CLI and claude.ai.
 *
 * Running /remote-control when already connected shows a dialog with the session
 * URL and options to disconnect or continue.
 */
function BridgeToggle({ onDone, name, context }: Props): React.ReactNode {
  const setAppState = useSetAppState()
  const replBridgeConnected = useAppState(s => s.replBridgeConnected)
  const replBridgeEnabled = useAppState(s => s.replBridgeEnabled)
  const replBridgeOutboundOnly = useAppState(s => s.replBridgeOutboundOnly)
  const [showDisconnectDialog, setShowDisconnectDialog] = useState(false)
  // The device has to be enrolled through a sign-in before connecting
  const [needsEnrollment, setNeedsEnrollment] = useState(false)

  function enableBridge(): void {
    markRemoteControlUsed()

    // Show first-time remote dialog if not yet seen.
    // Store the name now so it's in AppState when the callout handler later
    // enables the bridge (the handler only sets replBridgeEnabled, not the name).
    if (shouldShowRemoteCallout()) {
      setAppState(prev => {
        if (prev.showRemoteCallout) return prev
        return {
          ...prev,
          showRemoteCallout: true,
          replBridgeInitialName: name,
        }
      })
      onDone('', { display: 'system' })
      return
    }

    // Enable the bridge — useReplBridge in REPL.tsx handles the rest:
    // registers environment, creates session with conversation, connects WebSocket
    logEvent('tengu_bridge_command', {
      action:
        'connect' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    setAppState(prev => {
      if (prev.replBridgeEnabled && !prev.replBridgeOutboundOnly) return prev
      return {
        ...prev,
        replBridgeEnabled: true,
        replBridgeExplicit: true,
        replBridgeOutboundOnly: false,
        replBridgeInitialName: name,
      }
    })
    onDone('Remote Control connecting\u2026', {
      display: 'system',
    })
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: bridge starts once, should not restart on state changes
  useEffect(() => {
    // If already connected or enabled in full bidirectional mode, show
    // disconnect confirmation. Outbound-only (CCR mirror) doesn't count —
    // /remote-control upgrades it to full RC instead.
    if ((replBridgeConnected || replBridgeEnabled) && !replBridgeOutboundOnly) {
      setShowDisconnectDialog(true)
      return
    }

    let cancelled = false
    void (async () => {
      // Pre-flight checks before enabling (awaits GrowthBook init if disk
      // cache is stale — so Max users don't get a false "not enabled" error)
      const failure = await checkBridgePrerequisites()
      if (cancelled) return
      if (failure?.kind === 'error') {
        logEvent('tengu_bridge_command', {
          action:
            'preflight_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        onDone(failure.message, { display: 'system' })
        return
      }
      if (failure?.kind === 'unenrolled-trusted-device') {
        logEvent('tengu_bridge_command', {
          action:
            'preflight_login_for_enrollment' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        setNeedsEnrollment(true)
        return
      }
      enableBridge()
    })()

    return () => {
      cancelled = true
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps -- run once on mount

  if (showDisconnectDialog) {
    return <BridgeDisconnectDialog onDone={onDone} />
  }

  if (needsEnrollment) {
    if (!context) {
      onDone(
        'Your organization requires Trusted Devices for Remote Control, but this device is not enrolled. Please run `/login` in Claude Code to enroll this device.',
        { display: 'system' },
      )
      return null
    }
    return (
      <Login
        startingMessage="Sign in to enroll this device for Remote Control."
        onDone={async success => {
          await runPostLoginHooks(context, success, { awaitEnrollment: true })
          if (!success) {
            logEvent('tengu_bridge_command', {
              action:
                'preflight_login_canceled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            onDone(
              'Sign-in canceled. Run /remote-control after enrolling this device.',
              { display: 'system' },
            )
            return
          }
          const failure = await checkBridgePrerequisites()
          if (failure?.kind === 'error') {
            onDone(failure.message, { display: 'system' })
            return
          }
          if (failure?.kind === 'unenrolled-trusted-device') {
            logEvent('tengu_bridge_command', {
              action:
                'preflight_enrollment_did_not_complete' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            onDone(
              "Signed in, but device enrollment didn't complete. Run /remote-control again, or check the debug log for [trusted-device] messages.",
              { display: 'system' },
            )
            return
          }
          enableBridge()
        }}
      />
    )
  }

  return null
}

/**
 * Dialog shown when /remote-control is used while the bridge is already connected.
 * Shows the session URL and lets the user disconnect or continue.
 */
function BridgeDisconnectDialog({ onDone }: Props): React.ReactNode {
  useRegisterOverlay('bridge-disconnect-dialog')
  const setAppState = useSetAppState()
  const sessionUrl = useAppState(s => s.replBridgeSessionUrl)
  const connectUrl = useAppState(s => s.replBridgeConnectUrl)
  const sessionActive = useAppState(s => s.replBridgeSessionActive)
  const [focusIndex, setFocusIndex] = useState(2)
  const [showQR, setShowQR] = useState(false)
  const [qrText, setQrText] = useState('')

  const displayUrl = sessionActive ? sessionUrl : connectUrl

  // Generate QR code when URL changes or QR is toggled on
  useEffect(() => {
    if (!showQR || !displayUrl) {
      setQrText('')
      return
    }
    qrToString(displayUrl, {
      type: 'utf8',
      errorCorrectionLevel: 'L',
      small: true,
    })
      .then(setQrText)
      .catch(() => setQrText(''))
  }, [showQR, displayUrl])

  function handleDisconnect(): void {
    setAppState(prev => {
      if (!prev.replBridgeEnabled) return prev
      return {
        ...prev,
        replBridgeEnabled: false,
        replBridgeExplicit: false,
        replBridgeOutboundOnly: false,
      }
    })
    logEvent('tengu_bridge_command', {
      action:
        'disconnect' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    onDone(REMOTE_CONTROL_DISCONNECTED_MSG, { display: 'system' })
  }

  function handleShowQR(): void {
    setShowQR(prev => !prev)
  }

  function handleContinue(): void {
    onDone(undefined, { display: 'skip' })
  }

  const ITEM_COUNT = 3

  useKeybindings(
    {
      'select:next': () => setFocusIndex(i => (i + 1) % ITEM_COUNT),
      'select:previous': () =>
        setFocusIndex(i => (i - 1 + ITEM_COUNT) % ITEM_COUNT),
      'select:accept': () => {
        if (focusIndex === 0) {
          handleDisconnect()
        } else if (focusIndex === 1) {
          handleShowQR()
        } else {
          handleContinue()
        }
      },
    },
    { context: 'Select' },
  )

  const qrLines = qrText ? qrText.split('\n').filter(l => l.length > 0) : []

  return (
    <Dialog title="Remote Control" onCancel={handleContinue} hideInputGuide>
      <Box flexDirection="column" gap={1}>
        <Text>
          This session is available in the Claude mobile app
          {displayUrl ? ` and at ${displayUrl}` : ' and claude.ai/code'}.
        </Text>
        {showQR && qrLines.length > 0 && (
          <Box flexDirection="column">
            {qrLines.map((line, i) => (
              <Text key={i}>{line}</Text>
            ))}
          </Box>
        )}
        <Box flexDirection="column">
          <ListItem isFocused={focusIndex === 0}>
            <Text>Disconnect this session</Text>
          </ListItem>
          <ListItem isFocused={focusIndex === 1}>
            <Text>
              {showQR ? 'Hide QR code' : 'Show QR code'}
              {!showQR && (
                <Text dimColor>{'  Scan with your phone to open this session'}</Text>
              )}
            </Text>
          </ListItem>
          <ListItem isFocused={focusIndex === 2}>
            <Text>Continue</Text>
          </ListItem>
        </Box>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint chord="enter" action="select" />
            <KeyboardShortcutHint chord="escape" action="continue" />
          </Byline>
        </Text>
      </Box>
    </Dialog>
  )
}

/**
 * Check bridge prerequisites. Returns null if all checks pass, an error message
 * if a precondition fails, or `unenrolled-trusted-device` when signing in
 * would enroll this device. Awaits GrowthBook init if the disk cache is stale,
 * so a user who just became entitled (e.g. upgraded to Max, or the flag just
 * launched) gets an accurate result on the first try.
 */
async function checkBridgePrerequisites(): Promise<PrerequisiteFailure | null> {
  // Check organization policy — remote control may be disabled
  const { waitForPolicyLimitsToLoad, isPolicyAllowed } = await import(
    '../../services/policyLimits/index.js'
  )
  await waitForPolicyLimitsToLoad()
  if (!isPolicyAllowed('allow_remote_control')) {
    return {
      kind: 'error',
      message: "Remote Control is disabled by your organization's policy.",
    }
  }

  const disabledReason = await getBridgeDisabledReason()
  if (disabledReason) {
    return { kind: 'error', message: disabledReason }
  }

  const versionError = await checkReplBridgeMinVersion()
  if (versionError) {
    return { kind: 'error', message: versionError }
  }

  if (!getBridgeAccessToken()) {
    return { kind: 'error', message: BRIDGE_LOGIN_INSTRUCTION }
  }

  await enrollTrustedDeviceIfNeeded()
  if (await isTrustedDeviceUnenrolled()) {
    if (isProactiveEnrollmentDisabled()) {
      return { kind: 'error', message: PROACTIVE_ENROLLMENT_DISABLED_MESSAGE }
    }
    return { kind: 'unenrolled-trusted-device' }
  }

  logForDebugging('[bridge] Prerequisites passed, enabling bridge')
  return null
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> {
  const name = args.trim() || undefined
  return <BridgeToggle onDone={onDone} name={name} context={context} />
}
