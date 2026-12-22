import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js'
import {
  getGlobalConfig,
  getRemoteControlAtStartup,
  saveGlobalConfig,
} from '../../utils/config.js'

// The idle notification stops after this many showings.
const MAX_UPSELL_SEEN_COUNT = 3
export const REMOTE_CONTROL_UPSELL_IDLE_MINUTES = 20

/**
 * Whether to suggest Remote Control: it is available, the user has never used
 * it, it isn't set to start automatically, and the suggestion hasn't been shown
 * too often.
 */
export function isRemoteControlUpsellEligible(): boolean {
  if (!isBridgeEnabled()) return false
  const config = getGlobalConfig()
  return (
    !config.hasUsedRemoteControl &&
    !getRemoteControlAtStartup() &&
    (config.remoteControlUpsellSeenCount ?? 0) < MAX_UPSELL_SEEN_COUNT
  )
}

export function recordRemoteControlUpsellSeen(): void {
  const count = (getGlobalConfig().remoteControlUpsellSeenCount ?? 0) + 1
  saveGlobalConfig(current =>
    (current.remoteControlUpsellSeenCount ?? 0) >= count
      ? current
      : { ...current, remoteControlUpsellSeenCount: count },
  )
}

export function markRemoteControlUsed(): void {
  if (getGlobalConfig().hasUsedRemoteControl) return
  saveGlobalConfig(current =>
    current.hasUsedRemoteControl
      ? current
      : { ...current, hasUsedRemoteControl: true },
  )
}
