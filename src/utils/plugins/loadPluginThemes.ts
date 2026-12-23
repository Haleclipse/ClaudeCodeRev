import type { LoadedPlugin } from '../../types/plugin.js'
import {
  type CustomTheme,
  loadThemesFromPath,
  pluginThemeStore,
  registerThemeBases,
} from '../customThemes.js'

/** Themes from the plugins' theme paths, with `<plugin>:` slug prefixes. */
function collectPluginThemes(plugins: readonly LoadedPlugin[]): CustomTheme[] {
  const themes: CustomTheme[] = []
  for (const plugin of plugins) {
    const source = { plugin: plugin.name }
    const prefix = `${plugin.name}:`
    if (plugin.themesPath) {
      themes.push(...loadThemesFromPath(plugin.themesPath, source, prefix))
    }
    for (const path of plugin.themesPaths ?? []) {
      themes.push(...loadThemesFromPath(path, source, prefix))
    }
  }
  registerThemeBases(themes)
  return themes.sort((a, b) => a.name.localeCompare(b.name))
}

export function loadPluginThemes(
  plugins: readonly LoadedPlugin[],
): CustomTheme[] {
  const themes = collectPluginThemes(plugins)
  pluginThemeStore.setState(() => themes)
  return themes
}
