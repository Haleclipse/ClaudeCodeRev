import {
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_KEYS,
  type GlobalConfig,
} from './config.js'
import {
  CONFIG_SETTING_KEYS,
  type ConfigSettingKey,
} from './settings/configSettings.js'
import { getInitialSettings } from './settings/settings.js'

/** The CLI sets this at startup when it is unset */
const EXCLUDED_ENV_VARS = new Set(['CLAUDE_CODE_ENTRYPOINT'])

/**
 * Names (never values) of the non-empty CLAUDE_CODE_* and ANTHROPIC_*
 * environment variables, sorted.
 */
export function getSetEnvVarNames(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const names: string[] = []
  for (const name in env) {
    if (
      (name.startsWith('CLAUDE_CODE_') || name.startsWith('ANTHROPIC_')) &&
      !EXCLUDED_ENV_VARS.has(name) &&
      env[name] !== undefined &&
      env[name] !== ''
    ) {
      names.push(name)
    }
  }
  return names.sort()
}

/** Excluded config keys */
const EXCLUDED_SETTING_KEYS = new Set([
  'tipsHistory',
  'installMethod',
  'shiftEnterKeyBindingInstalled',
  'hasUsedBackslashReturn',
  'hasCompletedClaudeInChromeOnboarding',
  'remoteDialogSeen',
  'lspRecommendationIgnoredCount',
  'autoUpdates',
  'autoUpdatesProtectedForNative',
])

/**
 * Keys (never values) of the global config settings that differ from their
 * defaults. The /config keys that live in settings.json take the settings
 * value first.
 */
export function getNonDefaultSettingKeys(config: GlobalConfig): string[] {
  const settings = getInitialSettings()
  const keys: string[] = []
  for (const key of GLOBAL_CONFIG_KEYS) {
    if (EXCLUDED_SETTING_KEYS.has(key)) continue
    const settingsValue = (CONFIG_SETTING_KEYS as readonly string[]).includes(
      key,
    )
      ? settings[key as ConfigSettingKey]
      : undefined
    const value = settingsValue ?? config[key]
    const defaultValue = DEFAULT_GLOBAL_CONFIG[key]
    if (value === undefined || isDefaultValue(value, defaultValue)) continue
    keys.push(key)
  }
  return keys
}

/**
 * Names of the options that were given on the command line, sorted.
 */
export function getExplicitCliFlags(
  options: Record<string, unknown>,
  getSource: (name: string) => string | undefined,
): string[] {
  const flags: string[] = []
  for (const name in options) {
    if (getSource(name) === 'cli') flags.push(name)
  }
  return flags.sort()
}

/** An empty object counts as the default, whatever the default is */
function isDefaultValue(value: unknown, defaultValue: unknown): boolean {
  if (value === defaultValue) return true
  if (typeof value === 'object' && value !== null) {
    return Object.keys(value).length === 0
  }
  return false
}
