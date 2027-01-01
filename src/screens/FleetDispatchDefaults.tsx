import React from 'react'
import { Byline } from '../components/design-system/Byline.js'
import { Text } from '../ink.js'
import type { DispatchDefaults } from '../jobs/fleetViewDefaultAgent.js'
import { getGlobalConfig } from '../utils/config.js'
import { isEffortLevel } from '../utils/effort.js'
import {
  getModeColor,
  type PermissionMode,
  permissionModeFromString,
  permissionModeSymbol,
  permissionModeTitle,
} from '../utils/permissions/PermissionMode.js'
import {
  hasAutoModeOptIn,
  hasSkipDangerousModePermissionPrompt,
} from '../utils/settings/settings.js'

/** The dispatch defaults with the permission mode and effort validated. */
export type FleetDispatchDefaults = {
  permissionMode?: PermissionMode
  model?: string
  effort?: string
  allowBypass?: boolean
}

/**
 * Normalize the `claude agents` dispatch defaults. bypassPermissions and
 * allowBypass are dropped until the dangerous mode confirmation was accepted,
 * auto until auto mode was opted into, and an effort that is not a level is
 * ignored. Undefined when nothing is left.
 */
export function normalizeDispatchDefaults(
  dispatchDefaults: DispatchDefaults | undefined,
): FleetDispatchDefaults | undefined {
  if (!dispatchDefaults) return
  const mode = dispatchDefaults.permissionMode
      ? permissionModeFromString(dispatchDefaults.permissionMode)
      : undefined,
    acceptedBypass =
      hasSkipDangerousModePermissionPrompt() ||
      Boolean(getGlobalConfig().bypassPermissionsModeAccepted),
    permissionMode =
      (mode === 'bypassPermissions' && !acceptedBypass) ||
      (mode === 'auto' && !hasAutoModeOptIn())
        ? undefined
        : mode,
    allowBypass =
      dispatchDefaults.allowBypass && acceptedBypass ? true : undefined,
    lowered = dispatchDefaults.effort?.toLowerCase(),
    effort = lowered && isEffortLevel(lowered) ? lowered : undefined
  if (
    !(permissionMode && permissionMode !== 'default') &&
    !dispatchDefaults.model &&
    !effort &&
    !allowBypass
  ) {
    return
  }
  return {
    permissionMode,
    model: dispatchDefaults.model,
    effort,
    allowBypass,
  }
}

/** The dispatch defaults shown in the agents view. */
export function FleetDispatchDefaultsByline({
  defaults,
}: {
  defaults: FleetDispatchDefaults
}): React.ReactNode {
  const { permissionMode, model, effort, allowBypass } = defaults
  const showMode = permissionMode && permissionMode !== 'default'
  const showBypassAvailable = allowBypass && !showMode
  if (!showMode && !model && !effort && !showBypassAvailable) return null
  return (
    <Byline>
      {showMode && (
        <Text color={getModeColor(permissionMode)}>
          {permissionModeSymbol(permissionMode)}{' '}
          {permissionModeTitle(permissionMode).toLowerCase()}
        </Text>
      )}
      {showBypassAvailable && (
        <Text color={getModeColor('bypassPermissions')}>
          {permissionModeSymbol('bypassPermissions')} bypass available
        </Text>
      )}
      {model && <Text dimColor>{model}</Text>}
      {effort && <Text dimColor>{effort}</Text>}
    </Byline>
  )
}
