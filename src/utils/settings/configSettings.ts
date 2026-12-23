// The /config preferences that live in settings.json. A read takes the value
// from the highest-priority enabled settings source that sets the key, then
// the value still stored in the global config; a write goes to user settings.
import {
  DEFAULT_GLOBAL_CONFIG,
  type GlobalConfig,
  getGlobalConfig,
} from '../config.js'
import { getEnabledSettingSources, type SettingSource } from './constants.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from './settings.js'
import type { SettingsJson } from './types.js'

export const CONFIG_SETTING_KEYS = [
  'theme',
  'editorMode',
  'verbose',
  'preferredNotifChannel',
  'autoCompactEnabled',
  'autoScrollEnabled',
  'fileCheckpointingEnabled',
  'showTurnDuration',
  'showMessageTimestamps',
  'terminalProgressBarEnabled',
  'todoFeatureEnabled',
  'teammateMode',
  'remoteControlAtStartup',
  'autoUploadSessions',
  'inputNeededNotifEnabled',
  'agentPushNotifEnabled',
] as const satisfies readonly (keyof GlobalConfig & keyof SettingsJson)[]

export type ConfigSettingKey = (typeof CONFIG_SETTING_KEYS)[number]

export type ConfigSettingSource =
  | SettingSource
  | 'legacyGlobalConfig'
  | 'default'

/**
 * Effective value of a setting. The global config is consulted only for the
 * keys in CONFIG_SETTING_KEYS, and only when its value differs from the
 * default there.
 */
export function getConfigSetting<
  K extends keyof GlobalConfig & keyof SettingsJson,
>(
  key: K,
  fallback: NonNullable<GlobalConfig[K]>,
): { value: NonNullable<GlobalConfig[K]>; source: ConfigSettingSource } {
  const sources = getEnabledSettingSources()
  for (let i = sources.length - 1; i >= 0; i--) {
    const source = sources[i]!
    const value = getSettingsForSource(source)?.[key]
    if (value !== undefined) {
      return { value: value as NonNullable<GlobalConfig[K]>, source }
    }
  }
  if ((CONFIG_SETTING_KEYS as readonly string[]).includes(key)) {
    const configKey = key as K & ConfigSettingKey
    const value = getGlobalConfig()[configKey]
    if (value !== undefined && value !== DEFAULT_GLOBAL_CONFIG[configKey]) {
      return {
        value: value as NonNullable<GlobalConfig[K]>,
        source: 'legacyGlobalConfig',
      }
    }
  }
  return { value: fallback, source: 'default' }
}

/** Writes a setting to user settings; `undefined` removes the key. */
export function setUserSetting<K extends ConfigSettingKey>(
  key: K,
  value: GlobalConfig[K] | undefined,
): void {
  updateSettingsForSource('userSettings', { [key]: value })
}
