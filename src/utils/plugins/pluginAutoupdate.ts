/**
 * Background plugin autoupdate functionality
 *
 * At startup, this module:
 * 1. First updates marketplaces that have autoUpdate enabled
 * 2. Then checks all installed plugins from those marketplaces and updates them
 *
 * After updating, dependencies that the loaded plugins report as missing are
 * installed.
 *
 * Updates are non-inplace (disk-only), requiring a restart to take effect.
 * Official Anthropic marketplaces have autoUpdate enabled by default,
 * but users can disable it per-marketplace.
 */

import { updatePluginOp } from '../../services/plugins/pluginOperations.js'
import type { PluginError } from '../../types/plugin.js'
import { shouldSkipPluginAutoupdate } from '../config.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { logError } from '../log.js'
import { sleep } from '../sleep.js'
import {
  getPendingUpdatesDetails,
  hasPendingUpdates,
  isInstallationRelevantToCurrentProject,
  loadInstalledPluginsFromDisk,
} from './installedPluginsManager.js'
import {
  getDeclaredMarketplaces,
  loadKnownMarketplacesConfig,
  refreshMarketplace,
} from './marketplaceManager.js'
import { resolveMissingDependencies } from './missingDependencies.js'
import { parsePluginIdentifier } from './pluginIdentifier.js'
import { clearPluginCache, loadAllPluginsCacheOnly } from './pluginLoader.js'
import { isSourceAllowedByPolicy } from './pluginPolicy.js'
import { isMarketplaceAutoUpdate, type PluginScope } from './schemas.js'

// Upper bound of the random delay before the background autoupdate starts
const AUTOUPDATE_JITTER_MS = 600_000

/** An autoupdate held back by another plugin's version constraint */
type BlockedByPinnerError = Extract<
  PluginError,
  { type: 'autoupdate-blocked-by-pinner' }
>

type PluginAutoUpdateResult = {
  updated: string[]
  blocked: BlockedByPinnerError[]
}

/**
 * Callback type for notifying when plugins have been updated
 */
export type PluginAutoUpdateCallback = (
  updatedPlugins: string[],
  blockedPlugins: BlockedByPinnerError[],
) => void

// Store callback for plugin update notifications
let pluginUpdateCallback: PluginAutoUpdateCallback | null = null

// Store pending updates that occurred before callback was registered
// This handles the race condition where updates complete before REPL mounts
let pendingNotification: PluginAutoUpdateResult | null = null

/**
 * Register a callback to be notified when plugins are auto-updated.
 * This is used by the REPL to show restart notifications.
 *
 * If an autoupdate run updated or held back plugins before the callback was
 * registered, the callback is invoked immediately with that result.
 */
export function onPluginsAutoUpdated(
  callback: PluginAutoUpdateCallback,
): () => void {
  pluginUpdateCallback = callback

  // If there are pending updates that happened before registration, deliver them now
  if (pendingNotification !== null) {
    callback(pendingNotification.updated, pendingNotification.blocked)
    pendingNotification = null
  }

  return () => {
    pluginUpdateCallback = null
  }
}

/**
 * Check if pending updates came from autoupdate (for notification purposes).
 * Returns the list of plugin names that have pending updates.
 */
export function getAutoUpdatedPluginNames(): string[] {
  if (!hasPendingUpdates()) {
    return []
  }
  return getPendingUpdatesDetails().map(
    d => parsePluginIdentifier(d.pluginId).name,
  )
}

/**
 * Get the set of marketplaces that have autoUpdate enabled.
 * Returns the marketplace names that should be auto-updated.
 */
async function getAutoUpdateEnabledMarketplaces(): Promise<Set<string>> {
  const config = await loadKnownMarketplacesConfig()
  const declared = getDeclaredMarketplaces()
  const enabled = new Set<string>()

  for (const [name, entry] of Object.entries(config)) {
    if (!isSourceAllowedByPolicy(entry.source)) continue
    // Settings-declared autoUpdate takes precedence over JSON state
    const declaredAutoUpdate = declared[name]?.autoUpdate
    const autoUpdate =
      declaredAutoUpdate !== undefined
        ? declaredAutoUpdate
        : isMarketplaceAutoUpdate(name, entry)
    if (autoUpdate) {
      enabled.add(name.toLowerCase())
    }
  }

  return enabled
}

/**
 * Update a single plugin's installations.
 * `updated` is the plugin ID if any installation was updated, `blocked`
 * describes an update held by dependents' version constraints.
 */
async function updatePlugin(
  pluginId: string,
  installations: Array<{ scope: PluginScope; projectPath?: string }>,
  disabledPluginIds: Set<string>,
): Promise<{
  updated: string | null
  blocked: BlockedByPinnerError | null
}> {
  let wasUpdated = false
  let blocked: BlockedByPinnerError | null = null

  for (const { scope } of installations) {
    try {
      const result = await updatePluginOp(pluginId, scope)

      if (result.success && !result.alreadyUpToDate && !result.skipped) {
        wasUpdated = true
        logForDebugging(
          `Plugin autoupdate: updated ${pluginId} from ${result.oldVersion} to ${result.newVersion}`,
        )
      } else if (result.skipped) {
        // A dependent's version constraint rejects the new version
        logForDebugging(`Plugin autoupdate: ${pluginId} ${result.message}`)
        if (result.blockedBy && result.blockedBy.length > 0) {
          const blockedBy = result.blockedBy.map(
            id => parsePluginIdentifier(id).name,
          )
          const disabledPinners = result.blockedBy
            .filter(id => disabledPluginIds.has(id))
            .map(id => parsePluginIdentifier(id).name)
          blocked = {
            type: 'autoupdate-blocked-by-pinner',
            source: pluginId,
            plugin: parsePluginIdentifier(pluginId).name,
            heldAt: result.oldVersion,
            blockedBy,
            disabledPinners,
          }
        }
      } else if (!result.alreadyUpToDate) {
        logForDebugging(
          `Plugin autoupdate: failed to update ${pluginId}: ${result.message}`,
          { level: 'warn' },
        )
      }
    } catch (error) {
      logForDebugging(
        `Plugin autoupdate: error updating ${pluginId}: ${errorMessage(error)}`,
        { level: 'warn' },
      )
    }
  }

  return { updated: wasUpdated ? pluginId : null, blocked }
}

/**
 * Update all project-relevant installed plugins from the given marketplaces.
 *
 * Iterates installed_plugins.json, filters to plugins whose marketplace is in
 * the set, further filters each plugin's installations to those relevant to
 * the current project (user/managed scope, or project/local scope matching
 * cwd — see isInstallationRelevantToCurrentProject), then calls updatePluginOp
 * per installation. Already-up-to-date plugins are silently skipped.
 *
 * Called by:
 * - updatePlugins() below — background autoupdate path (autoUpdate-enabled
 *   marketplaces only; third-party marketplaces default autoUpdate: false)
 * - ManageMarketplaces.tsx applyChanges() — user-initiated /plugin marketplace
 *   update. Before #29512 this path only called refreshMarketplace() (git
 *   pull on the marketplace clone), so the loader would create the new
 *   version cache dir but installed_plugins.json stayed on the old version,
 *   and the orphan GC stamped the NEW dir with .orphaned_at on next startup.
 *
 * @param marketplaceNames - lowercase marketplace names to update plugins from
 * @returns plugin IDs that were actually updated (not already up-to-date), and
 *   the updates held by version constraints
 */
export async function updatePluginsForMarketplaces(
  marketplaceNames: Set<string>,
): Promise<PluginAutoUpdateResult> {
  const installedPlugins = loadInstalledPluginsFromDisk()
  const pluginIds = Object.keys(installedPlugins.plugins)

  if (pluginIds.length === 0) {
    return { updated: [], blocked: [] }
  }

  const { disabled } = await loadAllPluginsCacheOnly()
  const disabledPluginIds = new Set(disabled.map(plugin => plugin.source))

  const results = await Promise.allSettled(
    pluginIds.map(async pluginId => {
      const { marketplace } = parsePluginIdentifier(pluginId)
      if (!marketplace || !marketplaceNames.has(marketplace.toLowerCase())) {
        return null
      }

      const allInstallations = installedPlugins.plugins[pluginId]
      if (!allInstallations || allInstallations.length === 0) {
        return null
      }

      const relevantInstallations = allInstallations.filter(
        isInstallationRelevantToCurrentProject,
      )
      if (relevantInstallations.length === 0) {
        return null
      }

      return updatePlugin(pluginId, relevantInstallations, disabledPluginIds)
    }),
  )

  const updated: string[] = []
  const blocked: BlockedByPinnerError[] = []
  for (const result of results) {
    if (result.status !== 'fulfilled' || result.value === null) continue
    if (result.value.updated !== null) updated.push(result.value.updated)
    if (result.value.blocked !== null) blocked.push(result.value.blocked)
  }
  return { updated, blocked }
}

/**
 * Update plugins from marketplaces that have autoUpdate enabled.
 * Returns the updated plugin IDs and the blocked updates.
 */
async function updatePlugins(
  autoUpdateEnabledMarketplaces: Set<string>,
): Promise<PluginAutoUpdateResult> {
  return updatePluginsForMarketplaces(autoUpdateEnabledMarketplaces)
}

/**
 * Auto-update marketplaces and plugins in the background.
 *
 * This function:
 * 1. Checks which marketplaces have autoUpdate enabled
 * 2. Refreshes only those marketplaces (git pull/re-download)
 * 3. Updates installed plugins from those marketplaces
 * 4. If any plugins were updated, notifies via the registered callback
 *
 * Official Anthropic marketplaces have autoUpdate enabled by default,
 * but users can disable it per-marketplace in the UI.
 *
 * This function runs silently without blocking user interaction.
 * Called from main.tsx during startup as a background job.
 */
export function autoUpdateMarketplacesAndPluginsInBackground(): Promise<void> {
  return (async () => {
    if (shouldSkipPluginAutoupdate()) {
      logForDebugging('Plugin autoupdate: skipped (auto-updater disabled)')
      return
    }

    try {
      // Get marketplaces with autoUpdate enabled
      const autoUpdateEnabledMarketplaces =
        await getAutoUpdateEnabledMarketplaces()

      if (autoUpdateEnabledMarketplaces.size === 0) {
        return
      }

      // Random delay of up to AUTOUPDATE_JITTER_MS before the refresh
      const jitterMs = Math.floor(Math.random() * AUTOUPDATE_JITTER_MS)
      await sleep(jitterMs, undefined, { unref: true })

      // Refresh only marketplaces with autoUpdate enabled
      const refreshResults = await Promise.allSettled(
        Array.from(autoUpdateEnabledMarketplaces).map(async name => {
          try {
            await refreshMarketplace(name, undefined, {
              disableCredentialHelper: true,
            })
          } catch (error) {
            logForDebugging(
              `Plugin autoupdate: failed to refresh marketplace ${name}: ${errorMessage(error)}`,
              { level: 'warn' },
            )
          }
        }),
      )

      // Log any refresh failures
      const failures = refreshResults.filter(r => r.status === 'rejected')
      if (failures.length > 0) {
        logForDebugging(
          `Plugin autoupdate: ${failures.length} marketplace refresh(es) failed`,
          { level: 'warn' },
        )
      }

      logForDebugging('Plugin autoupdate: checking installed plugins')
      const { updated: updatedPlugins, blocked: blockedPlugins } =
        await updatePlugins(autoUpdateEnabledMarketplaces)

      // Install dependencies that the (possibly updated) plugins now lack
      if (updatedPlugins.length > 0) {
        clearPluginCache('autoupdate dep-resolution')
      }
      const { errors } = await loadAllPluginsCacheOnly()
      const resolved = await resolveMissingDependencies(
        errors.filter(error => {
          if (error.type !== 'dependency-unsatisfied') return false
          const marketplace = parsePluginIdentifier(error.source).marketplace
          return (
            marketplace !== undefined &&
            autoUpdateEnabledMarketplaces.has(marketplace.toLowerCase())
          )
        }),
      )
      if (resolved.installed.length > 0) {
        logForDebugging(
          `Plugin autoupdate: resolved ${resolved.installed.length} missing plugin dependencies: ${resolved.installed.join(', ')}`,
        )
        updatedPlugins.push(...resolved.installed)
      }

      if (updatedPlugins.length > 0 || blockedPlugins.length > 0) {
        if (pluginUpdateCallback) {
          // Callback is already registered, invoke it immediately
          pluginUpdateCallback(updatedPlugins, blockedPlugins)
        } else {
          // Callback not yet registered (REPL not mounted), store for later delivery
          pendingNotification = {
            updated: updatedPlugins,
            blocked: blockedPlugins,
          }
        }
      }
    } catch (error) {
      logError(error)
    }
  })()
}
