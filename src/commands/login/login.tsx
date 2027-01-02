import { feature } from 'bun:bundle'
import * as React from 'react'
import { resetCostState } from '../../bootstrap/state.js'
import {
  clearTrustedDeviceToken,
  enrollTrustedDevice,
} from '../../bridge/trustedDevice.js'
import type { LocalJSXCommandContext } from '../../commands.js'
import { ConfigurableShortcutHint } from '../../components/ConfigurableShortcutHint.js'
import { ConsoleOAuthFlow } from '../../components/ConsoleOAuthFlow.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import {
  MODAL_PANE_PADDING_X,
  PANE_PADDING_X,
} from '../../components/design-system/Pane.js'
import { useIsInsideModal } from '../../context/modalContext.js'
import { useMainLoopModel } from '../../hooks/useMainLoopModel.js'
import { refreshGrowthBookAfterAuthChange } from '../../services/analytics/growthbook.js'
import { refreshPolicyLimits } from '../../services/policyLimits/index.js'
import { refreshRemoteManagedSettings } from '../../services/remoteManagedSettings/index.js'
import { getPermissionContext } from '../../utils/contextLayers.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { stripSignatureBlocks } from '../../utils/messages.js'
import {
  checkAndDisableAutoModeIfNeeded,
  checkAndDisableBypassPermissionsIfNeeded,
  resetAutoModeGateCheck,
  resetBypassPermissionsCheck,
} from '../../utils/permissions/bypassPermissionsKillswitch.js'
import { resetUserCache } from '../../utils/user.js'

/**
 * What follows a sign-in started from a command. `awaitEnrollment` waits for
 * the trusted device enrollment to finish.
 */
export async function runPostLoginHooks(
  context: LocalJSXCommandContext,
  success: boolean,
  opts?: { awaitEnrollment?: boolean },
): Promise<void> {
  context.onChangeAPIKey()
  // Signature-bearing blocks (thinking, connector_text) are bound to the API key —
  // strip them so the new key doesn't reject stale signatures.
  context.applyMessageOp({
    type: 'update',
    updater: stripSignatureBlocks,
  })
  if (!success) return
  // Post-login refresh logic. Keep in sync with onboarding in src/interactiveHelpers.tsx
  // Reset cost state when switching accounts
  resetCostState()
  // Refresh remotely managed settings after login (non-blocking)
  void refreshRemoteManagedSettings()
  // Refresh policy limits after login (non-blocking)
  void refreshPolicyLimits()
  // Clear user data cache BEFORE GrowthBook refresh so it picks up fresh credentials
  resetUserCache()
  // Refresh GrowthBook after login to get updated feature flags (e.g., for claude.ai MCPs)
  refreshGrowthBookAfterAuthChange()
  // Clear any stale trusted device token from a previous account before
  // re-enrolling — prevents sending the old token on bridge calls while
  // the async enrollTrustedDevice() is in-flight.
  clearTrustedDeviceToken()
  // Enroll as a trusted device for Remote Control (10-min fresh-session window)
  const enrollment = enrollTrustedDevice()
  if (opts?.awaitEnrollment) await enrollment
  // Reset killswitch gate checks and re-run with new org
  resetBypassPermissionsCheck()
  const appState = context.getAppState()
  void checkAndDisableBypassPermissionsIfNeeded(
    getPermissionContext(context),
    context.setToolPermissionContext,
  )
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    resetAutoModeGateCheck()
    void checkAndDisableAutoModeIfNeeded(
      getPermissionContext(context),
      context.setAppState,
      appState.fastMode,
    )
  }
  // Increment authVersion to trigger re-fetching of auth-dependent data in hooks (e.g., MCP servers)
  context.setAppState(prev => ({
    ...prev,
    authVersion: prev.authVersion + 1,
  }))
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): Promise<React.ReactNode> {
  return (
    <Login
      onDone={async success => {
        await runPostLoginHooks(context, success)
        onDone(success ? 'Login successful' : 'Login interrupted')
      }}
    />
  )
}

export function Login(props: {
  onDone: (success: boolean, mainLoopModel: string) => void
  startingMessage?: string
}): React.ReactNode {
  const mainLoopModel = useMainLoopModel()
  const isInsideModal = useIsInsideModal()

  return (
    <Dialog
      title="Login"
      onCancel={() => props.onDone(false, mainLoopModel)}
      color="permission"
      inputGuide={
        <ConfigurableShortcutHint
          action="confirm:no"
          context="Confirmation"
          fallback="Esc"
          description="cancel"
        />
      }
    >
      <ConsoleOAuthFlow
        onDone={() => props.onDone(true, mainLoopModel)}
        startingMessage={props.startingMessage}
        // Pull the OAuth URL out past the surrounding Pane's padding.
        urlOutdent={isInsideModal ? MODAL_PANE_PADDING_X : PANE_PADDING_X}
      />
    </Dialog>
  )
}
