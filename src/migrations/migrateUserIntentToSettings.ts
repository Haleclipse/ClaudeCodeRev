import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { logEvent } from '../services/analytics/index.js'
import { DEFAULT_GLOBAL_CONFIG, getGlobalConfig } from '../utils/config.js'
import { logError } from '../utils/log.js'
import { CONFIG_SETTING_KEYS } from '../utils/settings/configSettings.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'

/**
 * Copies the /config preferences stored in the global config into user
 * settings. Keys at their default, and keys user settings already set, are
 * left alone; the global config keeps its values.
 */
export function migrateUserIntentToSettings(): void {
  const config = getGlobalConfig()
  const userSettings = getSettingsForSource('userSettings')
  const migrated: Record<string, unknown> = {}
  for (const key of CONFIG_SETTING_KEYS) {
    const value = config[key]
    if (value === undefined) continue
    if (value === DEFAULT_GLOBAL_CONFIG[key]) continue
    if (userSettings?.[key] !== undefined) continue
    migrated[key] = value
  }
  if (Object.keys(migrated).length === 0) return
  try {
    updateSettingsForSource('userSettings', migrated)
    logEvent('tengu_migrate_user_intent_to_settings', {
      migrated_count: Object.keys(migrated).length,
    })
    logFeatureOk('migration_user_intent_to_settings')
  } catch (error) {
    logError(new Error(`Failed to migrate user-intent settings: ${error}`))
    logFeatureBad(
      'migration_user_intent_to_settings',
      'migration_user_intent_write_failed',
    )
  }
}
