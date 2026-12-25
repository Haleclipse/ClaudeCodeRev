import type { SettingsJson } from '../../utils/settings/types.js'

/** Whether the user's spinner tips replace the built-in ones. */
export function shouldExcludeDefaultTips(
  override: SettingsJson['spinnerTipsOverride'],
): boolean {
  if (!override?.excludeDefault) return false
  return override.tips.length > 0
}
