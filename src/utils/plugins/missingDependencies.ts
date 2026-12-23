import {
  isPluginDependencyError,
  type PluginError,
} from '../../types/plugin.js'
import { uniq } from '../array.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  formatDependencyCountSuffix,
  formatUnresolvedDependencySuffix,
  getEnabledPluginIdsForScope,
} from './dependencyResolver.js'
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
import { loadAllPluginsCacheOnly } from './pluginLoader.js'
import { isSourceAllowedByPolicy } from './pluginPolicy.js'

const INSTALL_SCOPE_ORDER = ['user', 'project', 'local'] as const

type InstallScope = (typeof INSTALL_SCOPE_ORDER)[number]

/**
 * Install dependencies that loaded plugins report as not found.
 *
 * A dependency is installed only when its marketplace has been added and
 * policy does not block that marketplace's source; a cross-marketplace
 * dependency additionally needs that marketplace listed in the declaring
 * marketplace's `allowCrossMarketplaceDependenciesOn`. `marketplaceMissing`
 * lists the unresolved ids that name no added marketplace.
 */
export async function resolveMissingDependencies(
  errors: PluginError[],
): Promise<{
  installed: string[]
  stillUnresolved: string[]
  marketplaceMissing: string[]
}> {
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
    return { installed: [], stillUnresolved: [], marketplaceMissing: [] }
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
  const marketplaceMissing: string[] = []

  for (const [dependency, sources] of dependents) {
    const marketplace = parsePluginIdentifier(dependency).marketplace
    if (!marketplace || !knownMarketplaces[marketplace]) {
      stillUnresolved.push(dependency)
      marketplaceMissing.push(dependency)
      continue
    }
    if (!isSourceAllowedByPolicy(knownMarketplaces[marketplace].source)) {
      logForDebugging(
        `resolveMissingDependencies: skipping "${dependency}" — marketplace "${marketplace}" is blocked by enterprise policy`,
      )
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
      const installScope = pickInstallScope(sources, enabledByScope)
      const result = await installResolvedPlugin({
        pluginId: dependency,
        entry: plugin.entry,
        scope: installScope ?? 'user',
        marketplaceInstallLocation: plugin.marketplaceInstallLocation,
        trigger: 'dependency-resolution',
        // Marked auto only when the scope comes from a dependent
        auto: installScope !== undefined,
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
  return { installed, stillUnresolved, marketplaceMissing }
}

/** The dependency errors that loading reports for one plugin. */
export async function getDependencyErrorsForPlugin(pluginId: string) {
  const { errors } = await loadAllPluginsCacheOnly()
  return (
    errors.filter(isPluginDependencyError) as Extract<
      PluginError,
      { dependency: string }
    >[]
  ).filter(error => error.source === pluginId)
}

/**
 * Install whatever an already-installed plugin still misses. Returns null when
 * the plugin has no dependency errors, otherwise the suffix describing what
 * was installed and what stays unresolved.
 */
export async function installMissingDependenciesForPlugin(
  pluginId: string,
): Promise<{ suffix: string } | null> {
  const errors = await getDependencyErrorsForPlugin(pluginId)
  if (errors.length === 0) return null
  const { installed, marketplaceMissing } =
    await resolveMissingDependencies(errors)
  const installedIds = new Set(installed)
  const unresolved = uniq(errors.map(error => error.dependency)).filter(
    id => !installedIds.has(id),
  )
  return {
    suffix: `${formatDependencyCountSuffix(installed)}${formatUnresolvedDependencySuffix(unresolved, marketplaceMissing)}`,
  }
}

/** First scope in which any of the dependents is enabled, if any. */
function pickInstallScope(
  sources: Set<string>,
  enabledByScope: ReadonlyArray<readonly [InstallScope, Set<string>]>,
): InstallScope | undefined {
  for (const [scope, enabled] of enabledByScope) {
    for (const source of sources) {
      if (enabled.has(source)) return scope
    }
  }
  return undefined
}
