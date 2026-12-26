import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js'
import { isPushNotificationEnabled } from '../../tools/PushNotificationTool/prompt.js'
import {
  getGlobalConfig,
  getRemoteControlAtStartup,
  saveGlobalConfig,
} from '../../utils/config.js'
import { getConfigSetting } from '../../utils/settings/configSettings.js'
import { logFeatureOk } from '../analytics/featureHealth.js'

// The idle notification stops after this many showings.
const MAX_UPSELL_SEEN_COUNT = 3
const MAX_PUSH_UPSELL_SEEN_COUNT = 3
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
  logFeatureOk('tips_rc_upsell_show')
}

function hasUsedRemoteControl(): boolean {
  return (
    getGlobalConfig().hasUsedRemoteControl === true ||
    getRemoteControlAtStartup()
  )
}

/**
 * Whether the idle notification suggests push notifications: Remote Control
 * and push notifications are available, Remote Control has been used (or
 * starts automatically), the preference is off and the suggestion hasn't been
 * shown too often.
 */
export function isPushNotifUpsellEligible(): boolean {
  if (!isBridgeEnabled() || !isPushNotificationEnabled()) return false
  return (
    hasUsedRemoteControl() &&
    getConfigSetting('agentPushNotifEnabled', false).value !== true &&
    (getGlobalConfig().pushNotifUpsellSeenCount ?? 0) <
      MAX_PUSH_UPSELL_SEEN_COUNT
  )
}

/** The same conditions without the showing limit, for the startup tip. */
export function isPushNotifUpsellRelevant(): boolean {
  return (
    isBridgeEnabled() &&
    isPushNotificationEnabled() &&
    hasUsedRemoteControl() &&
    getConfigSetting('agentPushNotifEnabled', false).value !== true
  )
}

export function recordPushNotifUpsellSeen(): void {
  const count = (getGlobalConfig().pushNotifUpsellSeenCount ?? 0) + 1
  saveGlobalConfig(current =>
    (current.pushNotifUpsellSeenCount ?? 0) >= count
      ? current
      : { ...current, pushNotifUpsellSeenCount: count },
  )
  logFeatureOk('tips_push_upsell_show')
}

export function markRemoteControlUsed(): void {
  if (getGlobalConfig().hasUsedRemoteControl) return
  saveGlobalConfig(current =>
    current.hasUsedRemoteControl
      ? current
      : { ...current, hasUsedRemoteControl: true },
  )
}
