import {
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_KEYS,
  type GlobalConfig,
} from './config.js'

/** Set by the CLI itself, so it says nothing about the user's environment */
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

/** Config keys that record state rather than a choice the user made */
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
 * defaults.
 */
export function getNonDefaultSettingKeys(config: GlobalConfig): string[] {
  const keys: string[] = []
  for (const key of GLOBAL_CONFIG_KEYS) {
    if (EXCLUDED_SETTING_KEYS.has(key)) continue
    const value = config[key]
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
