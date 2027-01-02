/**
 * Core plugin operations (install, uninstall, enable, disable, update)
 *
 * This module provides pure library functions that can be used by both:
 * - CLI commands (`claude plugin install/uninstall/enable/disable/update`)
 * - Interactive UI (ManagePlugins.tsx)
 *
 * Functions in this module:
 * - Do NOT call process.exit()
 * - Do NOT write to console
 * - Return result objects indicating success/failure with messages
 * - Can throw errors for unexpected failures
 */
import { dirname, join, resolve, sep } from 'path'
import { coerce, satisfies, valid } from 'semver'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { isBuiltinPluginId } from '../../plugins/builtinPlugins.js'
import type { LoadedPlugin, PluginManifest } from '../../types/plugin.js'
import { logForDebugging } from '../../utils/debug.js'
import { uniq } from '../../utils/array.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { errorMessage, isENOENT } from '../../utils/errors.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import { shortenHomePath } from '../../utils/path.js'
import {
  clearAllCaches,
  markPluginVersionOrphaned,
} from '../../utils/plugins/cacheUtils.js'
import {
  findDependencyClosure,
  findDependentsWithConstraints,
  findReverseDependents,
  findTransitiveDependents,
  formatNoMatchingTag,
  formatRangeConflict,
  formatReverseDependentsSuffix,
  getEnabledPluginIdsForScope,
  intersectVersionRanges,
} from '../../utils/plugins/dependencyResolver.js'
import {
  loadInstalledPluginsFromDisk,
  loadInstalledPluginsV2,
  markPluginManuallyInstalled,
  removePluginInstallation,
  updateInstallationPathOnDisk,
} from '../../utils/plugins/installedPluginsManager.js'
import {
  getDeclaredMarketplaces,
  getMarketplace,
  getPluginById,
  loadKnownMarketplacesConfig,
  refreshMarketplace,
} from '../../utils/plugins/marketplaceManager.js'
import {
  getDependencyErrorsForPlugin,
  installMissingDependenciesForPlugin,
} from '../../utils/plugins/missingDependencies.js'
import { deletePluginDataDir } from '../../utils/plugins/pluginDirectories.js'
import {
  INLINE_MARKETPLACE_NAME,
  isDirectoryMarketplaceName,
  parsePluginIdentifier,
  scopeToSettingSource,
  SKILLS_DIR_MARKETPLACE_NAME,
} from '../../utils/plugins/pluginIdentifier.js'
import {
  formatResolutionError,
  installResolvedPlugin,
  isPluginInstalledOnDisk,
} from '../../utils/plugins/pluginInstallationHelpers.js'
import {
  cachePlugin,
  copyPluginToVersionedCache,
  getVersionedCachePath,
  getVersionedZipCachePath,
  loadAllPlugins,
  loadPluginManifest,
} from '../../utils/plugins/pluginLoader.js'
import { deletePluginOptions } from '../../utils/plugins/pluginOptionsStorage.js'
import {
  areLocalPluginDirsAllowedByPolicy,
  getLocalPluginDirsBlockedMessage,
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
} from '../../utils/plugins/pluginPolicy.js'
import { getPluginEditableScopes } from '../../utils/plugins/pluginStartupCheck.js'
import {
  calculatePluginVersion,
  getGitCommitSha,
  getGitUrlForPluginSource,
  type ResolvedVersionTag,
  resolveVersionRange,
} from '../../utils/plugins/pluginVersioning.js'
import {
  isMarketplaceAutoUpdate,
  type PluginMarketplaceEntry,
  type PluginScope,
} from '../../utils/plugins/schemas.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'
import { plural } from '../../utils/stringUtils.js'

/**
 * Why a plugin that is loaded straight from a directory refuses an operation.
 * `marketplace` is its pseudo marketplace name.
 */
function formatDirectoryPluginRefusal(
  marketplace: string,
  operation: 'install' | 'update' | 'uninstall',
): string {
  const participle = {
    install: 'installed',
    update: 'updated',
    uninstall: 'uninstalled',
  }[operation]
  if (marketplace === INLINE_MARKETPLACE_NAME) {
    return `This plugin is loaded via --plugin-dir for this session with no marketplace backing — it cannot be ${participle}. Drop the --plugin-dir flag to stop loading it, or \`claude plugin disable\` to turn it off.`
  }
  return `This plugin is loaded from ${shortenHomePath(join(getClaudeConfigHomeDir(), 'skills'))}/ with no marketplace backing — it cannot be ${participle}. Delete the directory to remove it; \`claude plugin disable\` to turn it off; edits there take effect after /reload-plugins.`
}

/** Valid installable scopes (excludes 'managed' which can only be installed from managed-settings.json) */
export const VALID_INSTALLABLE_SCOPES = ['user', 'project', 'local'] as const

/** Installation scope type derived from VALID_INSTALLABLE_SCOPES */
export type InstallableScope = (typeof VALID_INSTALLABLE_SCOPES)[number]

// Precedence of the installable scopes, lowest first
const SCOPE_PRECEDENCE: Record<InstallableScope, number> = {
  user: 0,
  project: 1,
  local: 2,
}

/** Valid scopes for update operations (includes 'managed' since managed plugins can be updated) */
export const VALID_UPDATE_SCOPES: readonly PluginScope[] = [
  'user',
  'project',
  'local',
  'managed',
] as const

/**
 * Assert that a scope is a valid installable scope at runtime
 * @param scope The scope to validate
 * @throws Error if scope is not a valid installable scope
 */
export function assertInstallableScope(
  scope: string,
): asserts scope is InstallableScope {
  if (!VALID_INSTALLABLE_SCOPES.includes(scope as InstallableScope)) {
    throw new Error(
      `Invalid scope "${scope}". Must be one of: ${VALID_INSTALLABLE_SCOPES.join(', ')}`,
    )
  }
}

/**
 * Type guard to check if a scope is an installable scope (not 'managed').
 * Use this for type narrowing in conditional blocks.
 */
export function isInstallableScope(
  scope: PluginScope,
): scope is InstallableScope {
  return VALID_INSTALLABLE_SCOPES.includes(scope as InstallableScope)
}

/**
 * Get the project path for scopes that are project-specific.
 * Returns the original cwd for 'project' and 'local' scopes, undefined otherwise.
 */
export function getProjectPathForScope(scope: PluginScope): string | undefined {
  return scope === 'project' || scope === 'local' ? getOriginalCwd() : undefined
}

/**
 * Is this plugin enabled (value === true) in .claude/settings.json?
 *
 * Distinct from V2 installed_plugins.json scope: that file tracks where a
 * plugin was *installed from*, but the same plugin can also be enabled at
 * project scope via settings. The uninstall UI needs to check THIS, because
 * a user-scope install with a project-scope enablement means "uninstall"
 * would succeed at removing the user install while leaving the project
 * enablement active — the plugin keeps running.
 */
export function isPluginEnabledAtProjectScope(pluginId: string): boolean {
  const enabledPlugins =
    getSettingsForSource('projectSettings')?.enabledPlugins
  if (!enabledPlugins) return false
  const key = findPluginKey(Object.keys(enabledPlugins), pluginId)
  return key !== undefined && enabledPlugins[key] === true
}

/** Plugin identifiers compare case-insensitively. */
function pluginIdsEqual(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase()
}

// The exact key, otherwise the first one differing only in case
function findPluginKey(keys: string[], pluginId: string): string | undefined {
  return (
    keys.find(key => key === pluginId) ??
    keys.find(key => pluginIdsEqual(key, pluginId))
  )
}

/**
 * The stored spelling of a plugin ID: from installed_plugins.json, then from
 * enabledPlugins in local, project and user settings. Returns the input when
 * none mentions it.
 */
export function resolvePluginIdKey(pluginId: string): string {
  const installedData = loadInstalledPluginsV2()
  const installedKey = findPluginKey(
    Object.keys(installedData.plugins),
    pluginId,
  )
  if (installedKey) return installedKey
  for (const scope of ['local', 'project', 'user'] as const) {
    const enabledPlugins = getSettingsForSource(
      scopeToSettingSource(scope),
    )?.enabledPlugins
    if (!enabledPlugins) continue
    const key = findPluginKey(Object.keys(enabledPlugins), pluginId)
    if (key) return key
  }
  return pluginId
}

// ============================================================================
// Result Types
// ============================================================================

/**
 * Result of a plugin operation
 */
export type PluginOperationResult = {
  success: boolean
  message: string
  pluginId?: string
  pluginName?: string
  scope?: PluginScope
  /** Plugins that declare this plugin as a dependency (warning on uninstall/disable) */
  reverseDependents?: string[]
  /** The refused enable/disable found the plugin already in that state */
  alreadyInGoalState?: boolean
}

/**
 * Result of a plugin update operation
 */
export type PluginUpdateResult = {
  success: boolean
  message: string
  pluginId?: string
  newVersion?: string
  oldVersion?: string
  alreadyUpToDate?: boolean
  // Update skipped: a dependent's version constraint rejects the new version
  skipped?: boolean
  blockedBy?: string[]
  scope?: PluginScope
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Search all editable settings scopes for a plugin ID matching the given input.
 *
 * If `plugin` contains `@`, it's treated as a full pluginId and returned if
 * found in any scope. If `plugin` is a bare name, searches for any key
 * starting with `{plugin}@` in any scope.
 *
 * Returns the most specific scope where the plugin is mentioned (regardless
 * of enabled/disabled state) plus the resolved full pluginId.
 *
 * Precedence: local > project > user (most specific wins).
 */
function findPluginInSettings(plugin: string): {
  pluginId: string
  scope: InstallableScope
} | null {
  const hasMarketplace = plugin.includes('@')
  const lowerPlugin = plugin.toLowerCase()
  // Most specific first — first match wins
  const searchOrder: InstallableScope[] = ['local', 'project', 'user']

  for (const scope of searchOrder) {
    const enabledPlugins = getSettingsForSource(
      scopeToSettingSource(scope),
    )?.enabledPlugins
    if (!enabledPlugins) continue

    for (const key of Object.keys(enabledPlugins)) {
      if (
        hasMarketplace
          ? pluginIdsEqual(key, plugin)
          : key.toLowerCase().startsWith(`${lowerPlugin}@`)
      ) {
        return { pluginId: key, scope }
      }
    }
  }
  return null
}

/**
 * Helper function to find a plugin from loaded plugins
 */
function findPluginByIdentifier(
  plugin: string,
  plugins: LoadedPlugin[],
): LoadedPlugin | undefined {
  const { name, marketplace } = parsePluginIdentifier(plugin)

  return plugins.find(p => {
    // Check name match, ignoring case
    if (pluginIdsEqual(p.name, plugin) || pluginIdsEqual(p.name, name)) {
      return true
    }

    // If marketplace specified, check if it matches the source
    if (marketplace && p.source) {
      return (
        pluginIdsEqual(p.name, name) &&
        p.source.toLowerCase().includes(`@${marketplace.toLowerCase()}`)
      )
    }

    return false
  })
}

/**
 * Resolve a plugin ID from V2 installed plugins data for a plugin that may
 * have been delisted from its marketplace. Returns null if the plugin is not
 * found in V2 data.
 */
function resolveDelistedPluginId(
  plugin: string,
): { pluginId: string; pluginName: string } | null {
  const { name } = parsePluginIdentifier(plugin)
  const installedData = loadInstalledPluginsV2()
  const installedKeys = Object.keys(installedData.plugins)
  const exactKey = findPluginKey(installedKeys, plugin)

  // Try the full ID first, then search by name
  if (exactKey && installedData.plugins[exactKey]?.length) {
    return { pluginId: exactKey, pluginName: name }
  }

  const matchingKey = installedKeys.find(key => {
    const { name: keyName } = parsePluginIdentifier(key)
    return (
      pluginIdsEqual(keyName, name) &&
      (installedData.plugins[key]?.length ?? 0) > 0
    )
  })

  if (matchingKey) {
    return { pluginId: matchingKey, pluginName: name }
  }

  return null
}

/**
 * Get the most relevant installation for a plugin from V2 data.
 * For project/local scoped plugins, prioritizes installations matching the current project.
 * Priority order: local (matching project) > project (matching project) > user > first available
 */
export function getPluginInstallationFromV2(pluginId: string): {
  scope: PluginScope
  projectPath?: string
} {
  const installedData = loadInstalledPluginsV2()
  const key = findPluginKey(Object.keys(installedData.plugins), pluginId)
  const installations = key ? installedData.plugins[key] : undefined

  if (!installations || installations.length === 0) {
    return { scope: 'user' }
  }

  const currentProjectPath = getOriginalCwd()

  // Find installations by priority: local > project > user > managed
  const localInstall = installations.find(
    inst => inst.scope === 'local' && inst.projectPath === currentProjectPath,
  )
  if (localInstall) {
    return { scope: localInstall.scope, projectPath: localInstall.projectPath }
  }

  const projectInstall = installations.find(
    inst => inst.scope === 'project' && inst.projectPath === currentProjectPath,
  )
  if (projectInstall) {
    return {
      scope: projectInstall.scope,
      projectPath: projectInstall.projectPath,
    }
  }

  const userInstall = installations.find(inst => inst.scope === 'user')
  if (userInstall) {
    return { scope: userInstall.scope }
  }

  // Fall back to first installation (could be managed)
  return {
    scope: installations[0]!.scope,
    projectPath: installations[0]!.projectPath,
  }
}

// ============================================================================
// Core Operations
// ============================================================================

/**
 * Install a plugin (settings-first).
 *
 * Order of operations:
 *   1. Search materialized marketplaces for the plugin
 *   2. Write settings (THE ACTION — declares intent)
 *   3. Cache plugin + record version hint (materialization)
 *
 * Marketplace reconciliation is NOT this function's responsibility — startup
 * reconcile handles declared-but-not-materialized marketplaces. If the
 * marketplace isn't found, "not found" is the correct error.
 *
 * @param plugin Plugin identifier (name or plugin@marketplace)
 * @param scope Installation scope: user, project, or local (defaults to 'user')
 * @returns Result indicating success/failure
 */
export async function installPluginOp(
  plugin: string,
  scope: InstallableScope = 'user',
): Promise<PluginOperationResult> {
  assertInstallableScope(scope)

  const { name: pluginName, marketplace: marketplaceName } =
    parsePluginIdentifier(plugin)
  if (isDirectoryMarketplaceName(marketplaceName)) {
    return {
      success: false,
      message: formatDirectoryPluginRefusal(marketplaceName, 'install'),
    }
  }

  // ── Search materialized marketplaces for the plugin ──
  let foundPlugin: PluginMarketplaceEntry | undefined
  let foundMarketplace: string | undefined
  let marketplaceInstallLocation: string | undefined
  let refreshed = false

  if (marketplaceName) {
    let pluginInfo = await getPluginById(plugin)
    // A marketplace kept up to date on its own is refreshed before giving up
    if (!pluginInfo) {
      const knownMarketplaces = await loadKnownMarketplacesConfig()
      const known = knownMarketplaces[marketplaceName]
      if (
        known &&
        isSourceAllowedByPolicy(known.source) &&
        isMarketplaceAutoUpdate(
          marketplaceName,
          known,
          getDeclaredMarketplaces()[marketplaceName]?.autoUpdate,
        )
      ) {
        try {
          await refreshMarketplace(marketplaceName, undefined, {
            skipIfRecent: true,
          })
          refreshed = true
          pluginInfo = await getPluginById(plugin)
        } catch (error) {
          logForDebugging(
            `Failed to refresh marketplace '${marketplaceName}' before install; using cached data: ${errorMessage(error)}`,
            { level: 'warn' },
          )
        }
      }
    }
    if (pluginInfo) {
      foundPlugin = pluginInfo.entry
      foundMarketplace = marketplaceName
      marketplaceInstallLocation = pluginInfo.marketplaceInstallLocation
    }
  } else {
    const marketplaces = await loadKnownMarketplacesConfig()
    for (const [mktName, mktConfig] of Object.entries(marketplaces)) {
      if (!isSourceAllowedByPolicy(mktConfig.source)) continue
      try {
        const marketplace = await getMarketplace(mktName)
        const pluginEntry = marketplace.plugins.find(p => p.name === pluginName)
        if (pluginEntry) {
          foundPlugin = pluginEntry
          foundMarketplace = mktName
          marketplaceInstallLocation = mktConfig.installLocation
          break
        }
      } catch (error) {
        logForDebugging(
          `Failed to load marketplace "${mktName}" while searching for plugin "${pluginName}": ${errorMessage(error)}`,
          { level: 'error' },
        )
        continue
      }
    }
  }

  if (!foundPlugin || !foundMarketplace) {
    const location = marketplaceName
      ? `marketplace "${marketplaceName}"`
      : 'any configured marketplace'
    const hint =
      marketplaceName && !refreshed
        ? `. Your local copy may be out of date — try \`claude plugin marketplace update ${marketplaceName}\`.`
        : ''
    return {
      success: false,
      message: `Plugin "${pluginName}" not found in ${location}${hint}`,
    }
  }

  const entry = foundPlugin
  const pluginId = `${entry.name}@${foundMarketplace}`

  // Already installed at this scope: only fill in missing dependencies. A
  // dependency installed at a version outside its constraint, or disabled,
  // goes through a full install resolution instead.
  if (await isPluginInstalledOnDisk(pluginId, scope)) {
    const dependencyErrors = await getDependencyErrorsForPlugin(pluginId)
    const needsResolution = dependencyErrors.some(
      error =>
        error.type !== 'dependency-unsatisfied' || error.reason !== 'not-found',
    )
    if (!needsResolution) {
      // Installing a plugin that came in as a dependency makes it manual
      const markedManual = markPluginManuallyInstalled(
        pluginId,
        scope,
        getProjectPathForScope(scope),
      )
      const backfill = await installMissingDependenciesForPlugin(pluginId)
      return {
        success: true,
        message: `Plugin "${pluginId}" is already installed (scope: ${scope})${markedManual ? ' — marked as manually installed' : ''}${backfill?.suffix ?? ''}`,
        pluginId,
        pluginName: entry.name,
        scope,
      }
    }
  }

  const result = await installResolvedPlugin({
    pluginId,
    entry,
    scope,
    marketplaceInstallLocation,
    trigger: 'cli',
  })

  if (!result.ok) {
    switch (result.reason) {
      case 'local-source-no-location':
        return {
          success: false,
          message: `Cannot install local plugin "${result.pluginName}" without marketplace install location`,
        }
      case 'settings-write-failed':
        return {
          success: false,
          message: `Failed to update settings: ${result.message}`,
        }
      case 'resolution-failed':
        return {
          success: false,
          message: formatResolutionError(result.resolution),
        }
      case 'blocked-by-policy':
        return {
          success: false,
          message: `Plugin "${result.pluginName}" is blocked by your organization's policy and cannot be installed`,
        }
      case 'dependency-blocked-by-policy':
        return {
          success: false,
          message: `Plugin "${result.pluginName}" depends on "${result.blockedDependency}", which is blocked by your organization's policy`,
        }
      case 'marketplace-blocked-by-policy':
        return {
          success: false,
          message: `Plugin "${result.pluginName}" is from marketplace "${result.marketplaceName}", which is blocked by your organization's policy`,
        }
      case 'dependency-marketplace-blocked-by-policy':
        return {
          success: false,
          message: `Plugin "${result.pluginName}" depends on "${result.blockedDependency}" from marketplace "${result.marketplaceName}", which is blocked by your organization's policy`,
        }
      case 'range-conflict': {
        const prefix = result.dep === pluginId ? 'Plugin' : 'Dependency'
        return {
          success: false,
          message: formatRangeConflict(
            prefix,
            result.dep,
            result.ranges,
            result.why,
            (result as { installed?: string }).installed,
          ),
        }
      }
      case 'no-matching-tag': {
        const prefix = result.dep === pluginId ? 'Plugin' : 'Dependency'
        return {
          success: false,
          message: formatNoMatchingTag(prefix, result.dep, result.range),
        }
      }
    }
  }

  return {
    success: true,
    message: `Successfully installed plugin: ${pluginId} (scope: ${scope})${result.depNote}`,
    pluginId,
    pluginName: entry.name,
    scope,
  }
}

/**
 * Uninstall a plugin
 *
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Uninstall from scope: user, project, or local (defaults to 'user')
 * @returns Result indicating success/failure
 */
export async function uninstallPluginOp(
  plugin: string,
  scope: InstallableScope = 'user',
  deleteDataDir = true,
): Promise<PluginOperationResult> {
  // Validate scope at runtime for early error detection
  assertInstallableScope(scope)
  const { marketplace } = parsePluginIdentifier(plugin)
  if (isDirectoryMarketplaceName(marketplace)) {
    return {
      success: false,
      message: formatDirectoryPluginRefusal(marketplace, 'uninstall'),
    }
  }

  const { enabled, disabled } = await loadAllPlugins()
  const allPlugins = [...enabled, ...disabled]

  // Find the plugin
  const foundPlugin = findPluginByIdentifier(plugin, allPlugins)

  const settingSource = scopeToSettingSource(scope)
  const settings = getSettingsForSource(settingSource)

  let pluginId: string
  let pluginName: string

  if (foundPlugin) {
    // Find the matching settings key for this plugin (may differ from `plugin`
    // if user gave short name but settings has plugin@marketplace)
    const settingsKeys = Object.keys(settings?.enabledPlugins ?? {})
    const lowerName = foundPlugin.name.toLowerCase()
    const hasMarketplace = plugin.includes('@')
    pluginId =
      settingsKeys.find(
        k =>
          k === plugin ||
          k === foundPlugin.name ||
          k.startsWith(`${foundPlugin.name}@`),
      ) ??
      settingsKeys.find(k => {
        const lowerKey = k.toLowerCase()
        return (
          pluginIdsEqual(k, plugin) ||
          lowerKey === lowerName ||
          (!hasMarketplace && lowerKey.startsWith(`${lowerName}@`))
        )
      }) ??
      (hasMarketplace ? plugin : foundPlugin.name)
    pluginName = foundPlugin.name
  } else {
    // Plugin not found via marketplace lookup — it may have been delisted.
    // Fall back to installed_plugins.json (V2) which tracks installations
    // independently of marketplace state.
    const resolved = resolveDelistedPluginId(plugin)
    if (!resolved) {
      return {
        success: false,
        message: `Plugin "${plugin}" not found in installed plugins`,
      }
    }
    pluginId = resolved.pluginId
    pluginName = resolved.pluginName
  }

  // Check if the plugin is installed in this scope (in V2 file)
  const projectPath = getProjectPathForScope(scope)
  const installedData = loadInstalledPluginsV2()
  pluginId =
    findPluginKey(Object.keys(installedData.plugins), pluginId) ?? pluginId
  const installations = installedData.plugins[pluginId]
  const scopeInstallation = installations?.find(
    i => i.scope === scope && i.projectPath === projectPath,
  )

  if (!scopeInstallation) {
    // Try to find where the plugin is actually installed to provide a helpful error
    const { scope: actualScope } = getPluginInstallationFromV2(pluginId)
    if (actualScope !== scope && installations && installations.length > 0) {
      // Project scope is special: .claude/settings.json is shared with the team.
      // Point users at the local-override escape hatch instead of --scope project.
      if (actualScope === 'project') {
        return {
          success: false,
          message: `Plugin "${plugin}" is enabled at project scope (.claude/settings.json, shared with your team). To disable just for you: claude plugin disable ${plugin} --scope local`,
        }
      }
      return {
        success: false,
        message: `Plugin "${plugin}" is installed in ${actualScope} scope, not ${scope}. Use --scope ${actualScope} to uninstall.`,
      }
    }
    return {
      success: false,
      message: `Plugin "${plugin}" is not installed in ${scope} scope. Use --scope to specify the correct scope.`,
    }
  }

  const installPath = scopeInstallation.installPath

  // Remove the plugin from the appropriate settings file (delete key entirely)
  // Use undefined to signal deletion via mergeWith in updateSettingsForSource
  const newEnabledPlugins: Record<string, boolean | string[] | undefined> = {
    ...settings?.enabledPlugins,
  }
  const settingsKey =
    findPluginKey(Object.keys(newEnabledPlugins), pluginId) ?? pluginId
  newEnabledPlugins[settingsKey] = undefined
  updateSettingsForSource(settingSource, {
    enabledPlugins: newEnabledPlugins,
  })

  clearAllCaches()

  // Remove from installed_plugins_v2.json for this scope
  removePluginInstallation(pluginId, scope, projectPath)

  const updatedData = loadInstalledPluginsV2()
  const remainingInstallations = updatedData.plugins[pluginId]
  const isLastScope =
    !remainingInstallations || remainingInstallations.length === 0
  if (isLastScope && installPath) {
    await markPluginVersionOrphaned(installPath)
  }
  // Separate from the `&& installPath` guard above — deletePluginOptions only
  // needs pluginId, not installPath. Last scope removed → wipe stored options
  // and secrets. Before this, uninstalling left orphaned entries in
  // settings.pluginConfigs (including the legacy ungated mcpServers sub-key
  // from the MCPB Configure flow) and keychain pluginSecrets forever. No
  // feature gate: deletePluginOptions no-ops when nothing is stored, and
  // pluginConfigs.mcpServers is written ungated so its cleanup must run
  // ungated too.
  if (isLastScope) {
    await deletePluginOptions(pluginId)
    if (deleteDataDir) {
      await deletePluginDataDir(pluginId)
    }
  }

  // Warn (don't block) if other enabled plugins depend on this one.
  // Blocking creates tombstones — can't tear down a graph with a delisted
  // plugin. Load-time verifyAndDemote catches the fallout.
  const reverseDependents = findReverseDependents(pluginId, allPlugins)
  const depWarn = formatReverseDependentsSuffix(reverseDependents)

  return {
    success: true,
    message: `Successfully uninstalled plugin: ${pluginName} (scope: ${scope})${depWarn}`,
    pluginId,
    pluginName,
    scope,
    reverseDependents:
      reverseDependents.length > 0 ? reverseDependents : undefined,
  }
}

/**
 * Set plugin enabled/disabled status (settings-first).
 *
 * Resolves the plugin ID and scope from settings — does NOT pre-gate on
 * installed_plugins.json. Settings declares intent; if the plugin isn't
 * cached yet, the next load will cache it.
 *
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param enabled true to enable, false to disable
 * @param scope Optional scope. If not provided, auto-detects the most specific
 *   scope where the plugin is mentioned in settings.
 * @param options `bypassDependentsBlock` disables a plugin that enabled
 *   plugins still depend on
 * @returns Result indicating success/failure
 */
export async function setPluginEnabledOp(
  plugin: string,
  enabled: boolean,
  scope?: InstallableScope,
  options?: { bypassDependentsBlock?: boolean },
): Promise<PluginOperationResult> {
  const operation = enabled ? 'enable' : 'disable'
  const { marketplace } = parsePluginIdentifier(plugin)

  // Built-in, skills-dir and --plugin-dir plugins are not installed: bypass the
  // normal scope-resolution + installed_plugins lookup and write settings
  // directly, at user scope for built-ins.
  if (
    isBuiltinPluginId(plugin) ||
    marketplace === SKILLS_DIR_MARKETPLACE_NAME ||
    marketplace === INLINE_MARKETPLACE_NAME
  ) {
    let targetScope: InstallableScope = 'user'
    let targetId = plugin
    if (
      marketplace === SKILLS_DIR_MARKETPLACE_NAME ||
      marketplace === INLINE_MARKETPLACE_NAME
    ) {
      const plugins = await loadAllPlugins()
      const loaded = findPluginByIdentifier(
        plugin,
        [...plugins.enabled, ...plugins.disabled].filter(
          p => parsePluginIdentifier(p.source).marketplace === marketplace,
        ),
      )
      if (loaded) targetId = loaded.source
      const mentioned = findPluginInSettings(targetId)
      targetId = mentioned?.pluginId ?? targetId
      if (scope) {
        if (
          getSettingsForSource(scopeToSettingSource(scope))?.enabledPlugins?.[
            targetId
          ] === undefined &&
          mentioned &&
          SCOPE_PRECEDENCE[mentioned.scope] > SCOPE_PRECEDENCE[scope]
        ) {
          return {
            success: false,
            message: `Plugin "${targetId}" is set at ${mentioned.scope} scope (which overrides ${scope}). Use --scope ${mentioned.scope} or omit --scope to auto-detect.`,
          }
        }
        targetScope = scope
      } else {
        targetScope = mentioned?.scope ?? 'user'
      }
    }
    if (enabled && marketplace === SKILLS_DIR_MARKETPLACE_NAME) {
      if (!areLocalPluginDirsAllowedByPolicy()) {
        return {
          success: false,
          message: getLocalPluginDirsBlockedMessage(
            shortenHomePath(join(getClaudeConfigHomeDir(), 'skills')),
          ),
        }
      }
    }
    if (enabled && isPluginBlockedByPolicy(targetId)) {
      return {
        success: false,
        message: `Plugin "${targetId}" is blocked by your organization's policy and cannot be enabled`,
      }
    }
    const targetSource = scopeToSettingSource(targetScope)
    // Enabling a skills-dir or --plugin-dir plugin in the user settings removes
    // its key
    const value =
      enabled &&
      (marketplace === SKILLS_DIR_MARKETPLACE_NAME ||
        marketplace === INLINE_MARKETPLACE_NAME) &&
      targetSource === 'userSettings'
        ? undefined
        : enabled
    const { error } = updateSettingsForSource(targetSource, {
      enabledPlugins: {
        ...getSettingsForSource(targetSource)?.enabledPlugins,
        [targetId]: value,
      },
    })
    if (error) {
      return {
        success: false,
        message: `Failed to ${operation} plugin: ${error.message}`,
      }
    }
    clearAllCaches()
    const { name: pluginName } = parsePluginIdentifier(targetId)
    return {
      success: true,
      message: `Successfully ${operation}d plugin: ${pluginName}`,
      pluginId: targetId,
      pluginName,
      scope: targetScope,
    }
  }

  if (scope) {
    assertInstallableScope(scope)
  }

  // ── Resolve pluginId and scope from settings ──
  // Search across editable scopes for any mention (enabled or disabled) of
  // this plugin. Does NOT pre-gate on installed_plugins.json.
  let pluginId: string
  let resolvedScope: InstallableScope

  const found = findPluginInSettings(plugin)

  if (scope) {
    // Explicit scope: use it. Resolve pluginId from settings if possible,
    // otherwise require a full plugin@marketplace identifier.
    resolvedScope = scope
    if (found) {
      pluginId = found.pluginId
    } else if (plugin.includes('@')) {
      pluginId = plugin
    } else {
      return {
        success: false,
        message: `Plugin "${plugin}" not found in settings. Use plugin@marketplace format.`,
      }
    }
  } else if (found) {
    // Auto-detect scope: use the most specific scope where the plugin is
    // mentioned in settings.
    pluginId = found.pluginId
    resolvedScope = found.scope
  } else if (plugin.includes('@')) {
    // Not in any settings scope, but full pluginId given — default to user
    // scope (matches install default). This allows enabling a plugin that
    // was cached but never declared.
    pluginId = plugin
    resolvedScope = 'user'
  } else {
    return {
      success: false,
      message: `Plugin "${plugin}" not found in any editable settings scope. Use plugin@marketplace format.`,
    }
  }

  // ── Policy guard ──
  // Org-blocked plugins cannot be enabled at any scope. Check after pluginId
  // is resolved so we catch both full identifiers and bare-name lookups.
  if (enabled && isPluginBlockedByPolicy(pluginId)) {
    return {
      success: false,
      message: `Plugin "${pluginId}" is blocked by your organization's policy and cannot be enabled`,
    }
  }

  const settingSource = scopeToSettingSource(resolvedScope)
  const scopeSettingsValue =
    getSettingsForSource(settingSource)?.enabledPlugins?.[pluginId]

  // ── Cross-scope hint: explicit scope given but plugin is elsewhere ──
  // If the plugin is absent from the requested scope but present at a
  // different scope, guide the user to the right --scope — UNLESS they're
  // writing to a higher-precedence scope to override a lower one
  // (e.g. `disable --scope local` to override a project-enabled plugin
  // without touching the shared .claude/settings.json).
  const isOverride =
    scope && found && SCOPE_PRECEDENCE[scope] > SCOPE_PRECEDENCE[found.scope]
  if (
    scope &&
    scopeSettingsValue === undefined &&
    found &&
    found.scope !== scope &&
    !isOverride
  ) {
    return {
      success: false,
      message: `Plugin "${plugin}" is installed at ${found.scope} scope, not ${scope}. Use --scope ${found.scope} or omit --scope to auto-detect.`,
    }
  }

  // ── Check current state (for idempotency messaging) ──
  // When explicit scope given: check that scope's settings value directly
  // (merged state can be wrong if plugin is enabled elsewhere but disabled here).
  // When auto-detected: use merged effective state.
  // When overriding a lower scope: check merged state — scopeSettingsValue is
  // undefined (plugin not in this scope yet), which would read as "already
  // disabled", but the whole point of the override is to write an explicit
  // `false` that masks the lower scope's `true`.
  const isCurrentlyEnabled =
    scope && !isOverride
      ? scopeSettingsValue === true
      : getPluginEditableScopes().has(pluginId)
  if (enabled === isCurrentlyEnabled) {
    return {
      success: false,
      alreadyInGoalState: true,
      message: `Plugin "${plugin}" is already ${enabled ? 'enabled' : 'disabled'}${scope ? ` at ${scope} scope` : ''}`,
    }
  }

  // On disable: capture reverse dependents from the PRE-disable snapshot,
  // before we write settings and clear the memoized plugin cache. Refuse
  // while enabled plugins still depend on this one.
  let reverseDependents: string[] | undefined
  if (!enabled) {
    const { enabled: loadedEnabled, disabled } = await loadAllPlugins()
    const rdeps = findReverseDependents(pluginId, [
      ...loadedEnabled,
      ...disabled,
    ])
    if (rdeps.length > 0) reverseDependents = rdeps
    if (rdeps.length > 0 && !options?.bypassDependentsBlock) {
      const { name } = parsePluginIdentifier(pluginId)
      const transitiveDependents = findTransitiveDependents(pluginId, [
        ...loadedEnabled,
        ...disabled,
      ])
      const disableChain = [...transitiveDependents, pluginId]
        .map(id => `claude plugin disable ${id}`)
        .join(' && ')
      return {
        success: false,
        message: `${name} is still required by ${rdeps.join(', ')}. Disable ${plural(rdeps.length, 'that plugin', 'those plugins')} first, or disable everything together: ${disableChain}`,
        reverseDependents: rdeps,
      }
    }
  }

  // ── Dependencies to enable along with the plugin ──
  let alsoEnabled: string[] = []
  if (enabled) {
    const { enabled: loadedEnabled, disabled } = await loadAllPlugins()
    const { closure, missing } = findDependencyClosure(pluginId, [
      ...loadedEnabled,
      ...disabled,
    ])
    if (missing.length > 0) {
      const { name } = parsePluginIdentifier(pluginId)
      const installChain = missing
        .map(id => `claude plugin install ${id}`)
        .join(' && ')
      return {
        success: false,
        message: `${name} depends on ${missing.join(', ')}, which ${plural(missing.length, 'is', 'are')} not installed. Install ${plural(missing.length, 'it', 'them')} first: ${installChain}`,
      }
    }
    const blocked = closure.filter(id => isPluginBlockedByPolicy(id))
    if (blocked.length > 0) {
      const { name } = parsePluginIdentifier(pluginId)
      return {
        success: false,
        message: `${name} depends on ${blocked.join(', ')}, which ${plural(blocked.length, 'is', 'are')} blocked by your organization's plugin policy. Ask an admin to allow ${plural(blocked.length, 'it', 'them')}.`,
      }
    }
    // For each dependency, the highest scope above the target that mentions it
    // decides whether it stays disabled after the write
    const scopesByPrecedence = [...VALID_INSTALLABLE_SCOPES].sort(
      (a, b) => SCOPE_PRECEDENCE[b] - SCOPE_PRECEDENCE[a],
    )
    const overridden: { dep: string; scope: InstallableScope }[] = []
    for (const id of closure) {
      for (const other of scopesByPrecedence) {
        if (SCOPE_PRECEDENCE[other] <= SCOPE_PRECEDENCE[resolvedScope]) {
          continue
        }
        const value = getSettingsForSource(scopeToSettingSource(other))
          ?.enabledPlugins?.[id]
        if (value === undefined) continue
        if (value === false) overridden.push({ dep: id, scope: other })
        break
      }
    }
    if (overridden.length > 0) {
      const { name } = parsePluginIdentifier(pluginId)
      const dependencies = overridden
        .map(item => `${item.dep} (${item.scope} scope)`)
        .join(', ')
      const scopes = uniq(overridden.map(item => item.scope))
      const scopeHint =
        scopes.length === 1
          ? `, or use --scope ${scopes[0]} to write where the override lives`
          : ''
      return {
        success: false,
        message: `${name} depends on ${dependencies}, which ${plural(overridden.length, 'is', 'are')} disabled there. Enable ${plural(overridden.length, 'it', 'them')} at that scope${scopeHint}.`,
      }
    }
    const enabledAtScope = getEnabledPluginIdsForScope(settingSource)
    alsoEnabled = closure.filter(id => !enabledAtScope.has(id))
  }

  // ── ACTION: write settings ──
  const enabledPlugins = {
    ...getSettingsForSource(settingSource)?.enabledPlugins,
    [pluginId]: enabled,
    ...Object.fromEntries(alsoEnabled.map(id => [id, true])),
  }
  const { error } = updateSettingsForSource(settingSource, { enabledPlugins })
  if (error) {
    return {
      success: false,
      message: `Failed to ${operation} plugin: ${error.message}`,
    }
  }

  clearAllCaches()

  const { name: pluginName } = parsePluginIdentifier(pluginId)
  const depWarn = formatReverseDependentsSuffix(reverseDependents)
  const alsoEnabledNote =
    alsoEnabled.length > 0
      ? ` (also enabled ${alsoEnabled.length} ${plural(alsoEnabled.length, 'dependency', 'dependencies')}: ${alsoEnabled.map(id => parsePluginIdentifier(id).name).join(', ')})`
      : ''
  return {
    success: true,
    message: `Successfully ${operation}d plugin: ${pluginName} (scope: ${resolvedScope})${depWarn}${alsoEnabledNote}`,
    pluginId,
    pluginName,
    scope: resolvedScope,
    reverseDependents,
  }
}

/**
 * Enable a plugin
 *
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Optional scope. If not provided, finds the most specific scope for the current project.
 * @returns Result indicating success/failure
 */
export async function enablePluginOp(
  plugin: string,
  scope?: InstallableScope,
): Promise<PluginOperationResult> {
  return setPluginEnabledOp(plugin, true, scope)
}

/**
 * Disable a plugin
 *
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Optional scope. If not provided, finds the most specific scope for the current project.
 * @returns Result indicating success/failure
 */
export async function disablePluginOp(
  plugin: string,
  scope?: InstallableScope,
): Promise<PluginOperationResult> {
  return setPluginEnabledOp(plugin, false, scope)
}

/**
 * Disable all enabled plugins
 *
 * @returns Result indicating success/failure with count of disabled plugins
 */
export async function disableAllPluginsOp(): Promise<PluginOperationResult> {
  const enabledPlugins = getPluginEditableScopes()

  if (enabledPlugins.size === 0) {
    return { success: true, message: 'No enabled plugins to disable' }
  }

  const disabled: string[] = []
  const errors: string[] = []

  for (const [pluginId] of enabledPlugins) {
    const result = await setPluginEnabledOp(pluginId, false, undefined, {
      bypassDependentsBlock: true,
    })
    if (result.success) {
      disabled.push(pluginId)
    } else {
      errors.push(`${pluginId}: ${result.message}`)
    }
  }

  if (errors.length > 0) {
    return {
      success: false,
      message: `Disabled ${disabled.length} ${plural(disabled.length, 'plugin')}, ${errors.length} failed:\n${errors.join('\n')}`,
    }
  }

  return {
    success: true,
    message: `Disabled ${disabled.length} ${plural(disabled.length, 'plugin')}`,
  }
}

/**
 * Update a plugin to the latest version.
 *
 * This function performs a NON-INPLACE update:
 * 1. Gets the plugin info from the marketplace
 * 2. For remote plugins: downloads to temp dir and calculates version
 * 3. For local plugins: calculates version from marketplace source
 * 4. If version differs from currently installed, copies to new versioned cache directory
 * 5. Updates installation in V2 file (memory stays unchanged until restart)
 * 6. Cleans up old version if no longer referenced by any installation
 *
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Scope to update. Unlike install/uninstall/enable/disable, managed scope IS allowed.
 * @returns Result indicating success/failure with version info
 */
export async function updatePluginOp(
  plugin: string,
  scope: PluginScope,
): Promise<PluginUpdateResult> {
  // Parse the plugin identifier to get the full plugin ID
  const { name: pluginName, marketplace: parsedMarketplaceName } =
    parsePluginIdentifier(plugin)
  if (isDirectoryMarketplaceName(parsedMarketplaceName)) {
    return {
      success: false,
      message: formatDirectoryPluginRefusal(parsedMarketplaceName, 'update'),
    }
  }
  let marketplaceName = parsedMarketplaceName
  let pluginId = marketplaceName ? `${pluginName}@${marketplaceName}` : plugin

  // Use the installed record's spelling of the ID and marketplace
  const diskData = loadInstalledPluginsFromDisk()
  const installedKey = findPluginKey(Object.keys(diskData.plugins), pluginId)
  if (installedKey) {
    pluginId = installedKey
    ;({ marketplace: marketplaceName } = parsePluginIdentifier(pluginId))
  }
  const installations = installedKey
    ? diskData.plugins[installedKey]
    : undefined
  let refreshWarning: string | undefined

  // Refresh remote (git / github / url) marketplaces first so the update sees
  // newer commits; on failure fall back to the cached marketplace data.
  if (marketplaceName) {
    const marketplaces = await loadKnownMarketplacesConfig()
    const source = marketplaces[marketplaceName]?.source
    if (source && !isSourceAllowedByPolicy(source)) {
      return {
        success: false,
        message: `Plugin "${pluginName}" is from marketplace "${marketplaceName}", which is blocked by your organization's policy`,
        pluginId,
        scope,
      }
    }
    if (
      source &&
      (source.source === 'github' ||
        source.source === 'git' ||
        source.source === 'url')
    ) {
      try {
        await refreshMarketplace(marketplaceName, undefined, {
          skipIfRecent: true,
        })
      } catch (error) {
        refreshWarning = `marketplace not refreshed (${errorMessage(error)})`
        logForDebugging(
          `Failed to refresh marketplace '${marketplaceName}' before update; using cached data: ${errorMessage(error)}`,
          { level: 'warn' },
        )
      }
    }
  }

  // Get plugin info from marketplace
  const pluginInfo = await getPluginById(pluginId)
  if (!pluginInfo) {
    return {
      success: false,
      message: `Plugin "${pluginName}" not found`,
      pluginId,
      scope,
    }
  }

  const { entry, marketplaceInstallLocation } = pluginInfo

  if (!installations || installations.length === 0) {
    return {
      success: false,
      message: `Plugin "${pluginName}" is not installed`,
      pluginId,
      scope,
    }
  }

  // Determine projectPath based on scope
  const projectPath = getProjectPathForScope(scope)

  // Find the installation for this scope: the one for the current project
  // path, otherwise the scope's first installation
  const scopeInstallations = installations.filter(inst => inst.scope === scope)
  const matchingInstallation = scopeInstallations.find(
    inst => inst.projectPath === projectPath,
  )
  if (!matchingInstallation && scopeInstallations.length > 1) {
    logForDebugging(
      `updatePluginOp: ${scopeInstallations.length} ${scope}-scope installs, none match CWD '${projectPath}'; updating '${scopeInstallations[0]?.projectPath}' only`,
      { level: 'warn' },
    )
  }
  const installation = matchingInstallation ?? scopeInstallations[0]
  if (!installation) {
    const scopeDesc = projectPath ? `${scope} (${projectPath})` : scope
    return {
      success: false,
      message: `Plugin "${pluginName}" is not installed at scope ${scopeDesc}`,
      pluginId,
      scope,
    }
  }

  return performPluginUpdate({
    pluginId,
    pluginName,
    entry,
    marketplaceInstallLocation,
    installation,
    scope,
    projectPath: installation.projectPath,
    refreshWarning,
  })
}

/**
 * Perform the actual plugin update: fetch source, calculate version, copy to cache, update disk.
 * This is the core update execution extracted from updatePluginOp.
 */
async function performPluginUpdate({
  pluginId,
  pluginName,
  entry,
  marketplaceInstallLocation,
  installation,
  scope,
  projectPath,
  refreshWarning,
}: {
  pluginId: string
  pluginName: string
  entry: PluginMarketplaceEntry
  marketplaceInstallLocation: string
  installation: {
    version?: string
    installPath: string
    resolvedVersion?: string
    gitCommitSha?: string
  }
  scope: PluginScope
  projectPath: string | undefined
  // Appended to the result message when the marketplace refresh failed
  refreshWarning?: string
}): Promise<PluginUpdateResult> {
  const fs = getFsImplementation()
  const oldVersion = installation.version

  // The version ranges dependents place on this plugin decide what to fetch
  const { enabled, disabled } = await loadAllPlugins()
  const dependents = findDependentsWithConstraints(pluginId, [
    ...enabled,
    ...disabled,
  ])
  const constrainedDependents = dependents.filter(
    d => d.constraint.version !== undefined,
  )
  const ranges = dependents
    .map(d => d.constraint.version)
    .filter(range => range !== undefined)
  // Highest release tag within those ranges, when the source has a git URL
  let highestTag: ResolvedVersionTag | undefined
  let highestTagNote = ''
  if (ranges.length > 0) {
    const merged = intersectVersionRanges(ranges)
    if (!merged.ok) {
      return {
        success: true,
        skipped: true,
        message: `Skipped — ${formatRangeConflict('Plugin', pluginId, ranges, merged.reason)}`,
        pluginId,
        scope,
        blockedBy: constrainedDependents.map(d => d.plugin.source),
        oldVersion,
      }
    }
    const repoUrl = getGitUrlForPluginSource(entry.source)
    if (repoUrl !== null && merged.range !== '*') {
      const tag = await resolveVersionRange(repoUrl, entry.name, merged.range)
      if (tag === null) {
        logForDebugging(
          `performPluginUpdate(${pluginId}): no ${entry.name}--v* tag satisfying ${merged.range}; falling back to HEAD + post-fetch guard`,
        )
      } else if (
        tag.version === installation.resolvedVersion &&
        tag.sha === installation.gitCommitSha
      ) {
        return {
          success: true,
          message: `${pluginName} is already at the latest version satisfying ${ranges.join(', ')} (${tag.version}, required by ${constrainedDependents.map(d => d.plugin.name).join(', ')}).${refreshWarning ? ` Warning: ${refreshWarning} — version shown may be stale.` : ''}`,
          pluginId,
          newVersion: installation.version,
          oldVersion,
          alreadyUpToDate: true,
          scope,
        }
      } else {
        highestTag = tag
        highestTagNote = ` (highest tag satisfying ${ranges.join(', ')} from ${constrainedDependents.map(d => d.plugin.name).join(', ')})`
      }
    }
  }

  let sourcePath: string
  let newVersion: string
  // Version from the new plugin's manifest (for dependents' constraints)
  let manifestVersion: string | undefined
  let shouldCleanupSource = false
  let gitCommitSha: string | undefined
  // Directory of the marketplace a local plugin comes from
  let marketplaceRoot: string | undefined

  // Handle remote vs local plugins
  if (typeof entry.source !== 'string') {
    // Remote plugin: download to temp directory first, at the tag's commit
    // when one was resolved
    const source = entry.source
    const downloadSource =
      highestTag &&
      (source.source === 'github' ||
        source.source === 'url' ||
        source.source === 'git-subdir')
        ? { ...source, ref: highestTag.ref, sha: highestTag.sha }
        : source
    const cacheResult = await cachePlugin(downloadSource, {
      manifest: { name: entry.name },
    })
    sourcePath = cacheResult.path
    shouldCleanupSource = true
    gitCommitSha = highestTag?.sha ?? cacheResult.gitCommitSha
    manifestVersion = cacheResult.manifest?.version

    // Calculate version from downloaded plugin. For git-subdir sources,
    // cachePlugin captured the commit SHA before discarding the ephemeral
    // clone (the extracted subdir has no .git, so the installPath-based
    // fallback in calculatePluginVersion can't recover it).
    const version = await calculatePluginVersion(
      pluginId,
      entry.source,
      cacheResult.manifest,
      cacheResult.path,
      entry.version,
      highestTag?.sha ?? cacheResult.gitCommitSha,
    )
    newVersion =
      highestTag && (cacheResult.manifest?.version || entry.version)
        ? `${version}-${highestTag.sha.substring(0, 12)}`
        : version
  } else {
    // Local plugin: use path from marketplace
    // Stat directly — handle ENOENT inline rather than pre-checking existence
    let marketplaceStats
    try {
      marketplaceStats = await fs.stat(marketplaceInstallLocation)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        return {
          success: false,
          message: `Marketplace directory not found at ${marketplaceInstallLocation}`,
          pluginId,
          scope,
        }
      }
      throw e
    }
    marketplaceRoot = marketplaceStats.isDirectory()
      ? marketplaceInstallLocation
      : dirname(marketplaceInstallLocation)
    sourcePath = join(marketplaceRoot, entry.source)

    // Verify sourcePath exists. This stat is required — neither downstream
    // op reliably surfaces ENOENT:
    //   1. calculatePluginVersion → findGitRoot walks UP past a missing dir
    //      to the marketplace .git, returning the same SHA as install-time →
    //      silent false-positive {success: true, alreadyUpToDate: true}.
    //   2. copyPluginToVersionedCache (when versions differ) throws a raw
    //      ENOENT with no friendly message.
    // TOCTOU is negligible for a user-managed local dir.
    try {
      await fs.stat(sourcePath)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        return {
          success: false,
          message: `Plugin source not found at ${sourcePath}`,
          pluginId,
          scope,
        }
      }
      throw e
    }

    // Try to load manifest from plugin directory (for version info)
    let pluginManifest: PluginManifest | undefined
    try {
      pluginManifest = (
        await loadPluginManifest(sourcePath, entry.name, entry.source)
      ).manifest
    } catch {
      // Failed to load - will use other version sources
    }
    manifestVersion = pluginManifest?.version
    gitCommitSha = (await getGitCommitSha(sourcePath)) ?? undefined

    // Calculate version from plugin source path
    newVersion = await calculatePluginVersion(
      pluginId,
      entry.source,
      pluginManifest,
      sourcePath,
      entry.version,
    )
  }

  // Use try/finally to ensure temp directory cleanup on any error
  try {
    // Without a resolved tag, skip the update when a dependent's version
    // constraint rejects the fetched version
    if (highestTag === undefined && ranges.length > 0) {
      const normalizedVersion =
        valid(manifestVersion) ?? coerce(manifestVersion)?.version
      const blockedBy = dependents
        .filter(
          ({ constraint }) =>
            constraint.version !== undefined &&
            normalizedVersion !== undefined &&
            !satisfies(normalizedVersion, constraint.version),
        )
        .map(({ plugin }) => plugin.source)
      if (blockedBy.length > 0) {
        return {
          success: true,
          skipped: true,
          message: `Skipped — ${blockedBy.join(', ')} requires ${pluginName} at a version range that ${manifestVersion ?? newVersion} does not satisfy`,
          pluginId,
          scope,
          blockedBy,
          oldVersion,
        }
      }
    }

    // Check if this version already exists in cache
    let versionedPath = getVersionedCachePath(pluginId, newVersion)

    // Check if installation is already at the new version
    const zipPath = getVersionedZipCachePath(pluginId, newVersion)
    const isUpToDate =
      installation.version === newVersion ||
      installation.installPath === versionedPath ||
      installation.installPath === zipPath
    if (isUpToDate) {
      const message = `${pluginName} is already at the latest version (${newVersion}).`
      return {
        success: true,
        message: refreshWarning
          ? `${message} Warning: ${refreshWarning} — version shown may be stale.`
          : message,
        pluginId,
        newVersion,
        oldVersion,
        alreadyUpToDate: true,
        scope,
      }
    }

    // Copy to versioned cache (returns actual path, which may be .zip)
    versionedPath = await copyPluginToVersionedCache(
      sourcePath,
      pluginId,
      newVersion,
      entry,
      marketplaceRoot,
    )

    // Store old version path for potential cleanup
    const oldVersionPath = installation.installPath

    // Update disk JSON file for this installation
    // (memory stays unchanged until restart)
    updateInstallationPathOnDisk(
      pluginId,
      scope,
      projectPath,
      versionedPath,
      newVersion,
      gitCommitSha,
      highestTag?.version,
    )

    if (oldVersionPath && oldVersionPath !== versionedPath) {
      const updatedDiskData = loadInstalledPluginsFromDisk()
      const isOldVersionStillReferenced = Object.values(
        updatedDiskData.plugins,
      ).some(pluginInstallations =>
        pluginInstallations.some(inst => inst.installPath === oldVersionPath),
      )

      if (!isOldVersionStillReferenced) {
        await markPluginVersionOrphaned(oldVersionPath)
      }
    }

    const scopeDesc = projectPath ? `${scope} (${projectPath})` : scope
    const message = `Plugin "${pluginName}" updated from ${oldVersion || 'unknown'} to ${newVersion}${highestTagNote} for scope ${scopeDesc}. Restart to apply changes.`

    return {
      success: true,
      message: refreshWarning ? `${message} Warning: ${refreshWarning}.` : message,
      pluginId,
      newVersion,
      oldVersion,
      scope,
    }
  } finally {
    // Clean up temp source if it was a remote download, unless the versioned
    // cache is inside it
    const versionCachePath = getVersionedCachePath(pluginId, newVersion)
    if (
      shouldCleanupSource &&
      sourcePath !== versionCachePath &&
      !resolve(versionCachePath).startsWith(resolve(sourcePath) + sep)
    ) {
      await fs.rm(sourcePath, { recursive: true, force: true })
    }
  }
}
