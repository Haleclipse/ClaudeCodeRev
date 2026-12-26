import type { LoadedPlugin } from '../../types/plugin.js'
import {
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import {
  type CustomTheme,
  loadThemesFromPathAsync,
  pluginThemeStore,
  registerThemeBases,
} from '../customThemes.js'

/** Themes from the plugins' theme paths, with `<plugin>:` slug prefixes. */
async function collectPluginThemes(
  plugins: readonly LoadedPlugin[],
): Promise<CustomTheme[]> {
  const themes: CustomTheme[] = []
  for (const plugin of plugins) {
    const source = { plugin: plugin.name }
    const prefix = `${plugin.name}:`
    if (plugin.themesPath) {
      themes.push(
        ...(await loadThemesFromPathAsync(plugin.themesPath, source, prefix)),
      )
    }
    for (const path of plugin.themesPaths ?? []) {
      themes.push(...(await loadThemesFromPathAsync(path, source, prefix)))
    }
  }
  registerThemeBases(themes)
  logFeatureOk('plugin_load_themes')
  return themes.sort((a, b) => a.name.localeCompare(b.name))
}

export async function loadPluginThemes(
  plugins: readonly LoadedPlugin[],
): Promise<CustomTheme[]> {
  const themes = await collectPluginThemes(plugins)
  pluginThemeStore.setState(() => themes)
  return themes
}
