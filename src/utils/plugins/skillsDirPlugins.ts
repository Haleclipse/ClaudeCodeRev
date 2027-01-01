// Skills directories that are plugins: the subdirectories of
// ~/.claude/skills and of the project's .claude/skills. A directory with a
// .claude-plugin subdirectory is loaded as <plugin name>@skills-dir (the
// plugin name comes from the manifest).
import { readdir, realpath } from 'fs/promises'
import { join } from 'path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import { getClaudeConfigHomeDir, isBareMode } from '../envUtils.js'
import { isFsInaccessible } from '../errors.js'
import '../frontmatterParser.js' // Side-effect import; no visible usage.
import { isSettingSourceEnabled } from '../settings/constants.js'
import { isRestrictedToPluginOnly } from '../settings/pluginOnlyPolicy.js'
import { CUSTOMIZATION_SURFACES } from '../settings/types.js'
import './pluginDisplayName.js' // Side-effect import; no visible usage.
import { areLocalPluginDirsAllowedByPolicy } from './pluginPolicy.js'
import './schemas.js' // Side-effect import; no visible usage.

// Nothing here reads this list
export const PLUGIN_MANIFEST_COMPONENT_KEYS = [
  'mcpServers',
  'lspServers',
  'agents',
  'outputStyles',
  'themes',
  ...[], // Gated; contents not visible.
  'channels',
  'monitors',
  'settings',
  'experimental',
  ...[], // Gated; contents not visible.
]

export type SkillsDirPluginCandidate = {
  dir: string
  scope: 'user' | 'project'
}

export function shouldLoadSkillsDirPlugin(
  _plugin: LoadedPlugin,
  hasManifest: boolean,
): boolean {
  if (hasManifest) return true
  return false
}

/**
 * The directories and links under the enabled skills directories, user scope
 * first. Empty in bare mode, when customization is restricted to plugins, or
 * when policy does not allow skills-directory plugins. The project directory is
 * skipped when it resolves to the user one.
 */
export async function listSkillsDirPluginCandidates(): Promise<
  SkillsDirPluginCandidate[]
> {
  if (
    isBareMode() ||
    CUSTOMIZATION_SURFACES.some(surface => isRestrictedToPluginOnly(surface)) ||
    !areLocalPluginDirsAllowedByPolicy()
  ) {
    return []
  }
  const roots: SkillsDirPluginCandidate[] = []
  const userDir = join(getClaudeConfigHomeDir(), 'skills')
  if (isSettingSourceEnabled('userSettings')) {
    roots.push({ dir: userDir, scope: 'user' })
  }
  if (isSettingSourceEnabled('projectSettings')) {
    const projectDir = join(getOriginalCwd(), '.claude', 'skills')
    const resolveLink = (dir: string) => realpath(dir).catch(() => dir)
    if (
      projectDir !== userDir &&
      (await resolveLink(projectDir)) !== (await resolveLink(userDir))
    ) {
      roots.push({ dir: projectDir, scope: 'project' })
    }
  }
  const candidates: SkillsDirPluginCandidate[] = []
  for (const { dir, scope } of roots) {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          candidates.push({ dir: join(dir, entry.name), scope })
        }
      }
    } catch (error) {
      if (!isFsInaccessible(error)) {
        logForDebugging(`[skill-as-plugin] readdir ${dir} failed: ${error}`, {
          level: 'warn',
        })
      }
    }
  }
  return candidates
}
