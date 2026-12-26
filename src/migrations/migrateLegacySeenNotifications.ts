import { logFeatureOk } from '../services/analytics/featureHealth.js'
import {
  type GlobalConfig,
  getGlobalConfig,
  saveGlobalConfig,
} from '../utils/config.js'

// Notification id → config key that used to count its impressions
const LEGACY_KEYS: Record<string, keyof GlobalConfig> = {
  'subscription-switch': 'subscriptionNoticeCount',
}

/**
 * Seed `seenNotifications` from the per-notification config keys it replaces.
 * Runs only while the record is absent.
 */
export function migrateLegacySeenNotifications(): void {
  const config = getGlobalConfig()
  if (config.seenNotifications !== undefined) return
  const seenNotifications: Record<string, number> = {}
  for (const [id, key] of Object.entries(LEGACY_KEYS)) {
    const value = config[key]
    if (typeof value === 'number' && value > 0) seenNotifications[id] = value
    else if (value === true) seenNotifications[id] = 1
  }
  saveGlobalConfig(current =>
    current.seenNotifications !== undefined
      ? current
      : { ...current, seenNotifications },
  )
  logFeatureOk('migration_notification_dismissals')
}
