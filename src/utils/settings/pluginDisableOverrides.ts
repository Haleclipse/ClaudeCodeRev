import {
  getEnabledSettingSources,
  getSettingSourceName,
  type SettingSource,
} from './constants.js'
import { getSettingsForSource } from './settings.js'

// A plugin disabled in the user settings that another source enables again
export type IneffectivePluginDisable = {
  pluginId: string
  overriddenBy: SettingSource
}

/**
 * Plugins the user settings set to `false` whose value from the other enabled
 * sources, the last one winning, is not `false`. Empty when user settings are
 * not an enabled source.
 */
export function getIneffectivePluginDisables(): IneffectivePluginDisable[] {
  const sources = getEnabledSettingSources()
  if (!sources.includes('userSettings')) return []
  const userPlugins = getSettingsForSource('userSettings')?.enabledPlugins
  if (!userPlugins) return []
  const otherSources = sources.filter(source => source !== 'userSettings')
  const disables: IneffectivePluginDisable[] = []
  for (const [pluginId, userValue] of Object.entries(userPlugins)) {
    if (userValue !== false) continue
    let overriddenBy: SettingSource | null = null
    for (const source of otherSources) {
      const value = getSettingsForSource(source)?.enabledPlugins?.[pluginId]
      if (value === undefined) continue
      overriddenBy = value === false ? null : source
    }
    if (overriddenBy === null) continue
    disables.push({ pluginId, overriddenBy })
  }
  return disables
}

function getOptOutHint(disable: IneffectivePluginDisable): string {
  switch (disable.overriddenBy) {
    case 'projectSettings':
      return `To opt out, set "enabledPlugins": {"${disable.pluginId}": false} in .claude/settings.local.json.`
    case 'localSettings':
      return 'To opt out, change it to false in .claude/settings.local.json (that file currently enables it).'
    case 'flagSettings':
      return `This comes from the --settings flag; .claude/settings.local.json won't override it. Remove "${disable.pluginId}" from the --settings value.`
    case 'policySettings':
      return (
        "Managed policy can't be overridden locally — contact your " +
        'administrator.'
      )
    case 'userSettings':
      return ''
  }
}

export function formatIneffectivePluginDisable(
  disable: IneffectivePluginDisable,
): string {
  const sourceName = getSettingSourceName(disable.overriddenBy)
  return `"${disable.pluginId}" is enabled by ${sourceName} settings, which override your user setting. ${getOptOutHint(disable)}`
}
