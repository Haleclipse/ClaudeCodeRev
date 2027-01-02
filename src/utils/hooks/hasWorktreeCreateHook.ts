import {
  getMainThreadAgentHooks,
  getRegisteredHooks,
} from '../../bootstrap/state.js'
import { getManagedForceEnabledPluginIds } from '../plugins/managedPlugins.js'
import {
  getHooksConfigFromSnapshot,
  shouldAllowManagedHooksOnly,
} from './hooksConfigSnapshot.js'

/**
 * Check if WorktreeCreate hooks are configured (without executing them).
 *
 * Checks settings-file hooks (getHooksConfigFromSnapshot), main thread agent
 * hooks and registered hooks (plugin hooks + SDK callback hooks via
 * registerHookCallbacks).
 *
 * Must mirror the managedOnly filtering in getHooksConfig() — when
 * shouldAllowManagedHooksOnly() is true, plugin hooks (pluginRoot set) are
 * skipped at execution unless the plugin is force-enabled by managed
 * settings, so we must also skip them here. Otherwise this returns
 * true but executeWorktreeCreateHook() finds no matching hooks and throws,
 * blocking the git-worktree fallback.
 */
export function hasWorktreeCreateHook(): boolean {
  const snapshotHooks = getHooksConfigFromSnapshot()?.['WorktreeCreate']
  if (snapshotHooks && snapshotHooks.length > 0) return true
  if (!shouldAllowManagedHooksOnly()) {
    const agentHooks = getMainThreadAgentHooks()?.['WorktreeCreate']
    if (agentHooks && agentHooks.length > 0) return true
  }
  const registeredHooks = getRegisteredHooks()?.['WorktreeCreate']
  if (!registeredHooks || registeredHooks.length === 0) return false
  // Mirror getHooksConfig(): skip plugin hooks in managed-only mode unless
  // the plugin is force-enabled by managed settings
  const managedOnly = shouldAllowManagedHooksOnly()
  const managedPluginIds = managedOnly
    ? getManagedForceEnabledPluginIds()
    : null
  return registeredHooks.some(
    matcher =>
      !(
        managedOnly &&
        'pluginRoot' in matcher &&
        !managedPluginIds?.has(matcher.pluginId)
      ),
  )
}
