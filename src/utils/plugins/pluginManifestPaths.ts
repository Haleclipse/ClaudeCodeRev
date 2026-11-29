import { join } from 'path'

/**
 * Candidate plugin manifest paths inside a plugin directory, in lookup order.
 */
export function getPluginManifestPaths(pluginDir: string): string[] {
  return [join(pluginDir, '.claude-plugin', 'plugin.json')]
}

/**
 * Whether a directory entry name is a plugin manifest directory.
 */
export function isPluginManifestDir(name: string): boolean {
  if (name === '.claude-plugin') return true
  return false
}
