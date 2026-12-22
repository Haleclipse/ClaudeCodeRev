import type { PluginError } from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { getEnabledPluginIdsForScope } from './dependencyResolver.js'
import {
  getMarketplaceCacheOnly,
  getPluginById,
  loadKnownMarketplacesConfigSafe,
} from './marketplaceManager.js'
import {
  parsePluginIdentifier,
  scopeToSettingSource,
} from './pluginIdentifier.js'
import { installResolvedPlugin } from './pluginInstallationHelpers.js'

const INSTALL_SCOPE_ORDER = ['user', 'project', 'local'] as const

type InstallScope = (typeof INSTALL_SCOPE_ORDER)[number]

/**
 * Install dependencies that loaded plugins report as not found.
 *
 * A dependency is installed only when its marketplace has been added, and a
 * cross-marketplace dependency additionally needs that marketplace listed in
 * the declaring marketplace's `allowCrossMarketplaceDependenciesOn`.
 */
export async function resolveMissingDependencies(
  errors: PluginError[],
): Promise<{ installed: string[]; stillUnresolved: string[] }> {
  // missing dependency -> plugins that declare it
  const dependents = new Map<string, Set<string>>()
  for (const error of errors) {
    if (
      error.type !== 'dependency-unsatisfied' ||
      error.reason !== 'not-found'
    ) {
      continue
    }
    let sources = dependents.get(error.dependency)
    if (!sources) {
      sources = new Set()
      dependents.set(error.dependency, sources)
    }
    sources.add(error.source)
  }
  if (dependents.size === 0) {
    return { installed: [], stillUnresolved: [] }
  }

  const knownMarketplaces = await loadKnownMarketplacesConfigSafe()
  const enabledByScope = INSTALL_SCOPE_ORDER.map(
    scope =>
      [
        scope,
        getEnabledPluginIdsForScope(scopeToSettingSource(scope)),
      ] as const,
  )
  const installed: string[] = []
  const stillUnresolved: string[] = []

  for (const [dependency, sources] of dependents) {
    const marketplace = parsePluginIdentifier(dependency).marketplace
    if (!marketplace || !knownMarketplaces[marketplace]) {
      stillUnresolved.push(dependency)
      continue
    }
    let allowed = false
    for (const source of sources) {
      const sourceMarketplace = parsePluginIdentifier(source).marketplace
      if (sourceMarketplace === marketplace) {
        allowed = true
        break
      }
      if (!sourceMarketplace) continue
      if (
        (
          await getMarketplaceCacheOnly(sourceMarketplace)
        )?.allowCrossMarketplaceDependenciesOn?.includes(marketplace)
      ) {
        allowed = true
        break
      }
    }
    if (!allowed) {
      logForDebugging(
        `resolveMissingDependencies: skipping "${dependency}" — cross-marketplace dependency not in any declaring marketplace's allowlist`,
      )
      stillUnresolved.push(dependency)
      continue
    }
    try {
      const plugin = await getPluginById(dependency)
      if (!plugin) {
        stillUnresolved.push(dependency)
        continue
      }
      const result = await installResolvedPlugin({
        pluginId: dependency,
        entry: plugin.entry,
        scope: pickInstallScope(sources, enabledByScope),
        marketplaceInstallLocation: plugin.marketplaceInstallLocation,
        trigger: 'dependency-resolution',
      })
      if (result.ok) {
        for (const id of result.closure) {
          if (!installed.includes(id)) installed.push(id)
        }
      } else {
        logForDebugging(
          `resolveMissingDependencies: install of "${dependency}" did not complete (${result.reason})`,
          { level: 'warn' },
        )
        stillUnresolved.push(dependency)
      }
    } catch (error) {
      logForDebugging(
        `resolveMissingDependencies: install of "${dependency}" threw: ${errorMessage(error)}`,
        { level: 'warn' },
      )
      stillUnresolved.push(dependency)
    }
  }
  return { installed, stillUnresolved }
}

/** First scope in which any of the dependents is enabled, else user. */
function pickInstallScope(
  sources: Set<string>,
  enabledByScope: ReadonlyArray<readonly [InstallScope, Set<string>]>,
): InstallScope {
  for (const [scope, enabled] of enabledByScope) {
    for (const source of sources) {
      if (enabled.has(source)) return scope
    }
  }
  return 'user'
}
