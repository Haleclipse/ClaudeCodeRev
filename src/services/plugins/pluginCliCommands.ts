/**
 * CLI command wrappers for plugin operations
 *
 * This module provides thin wrappers around the core plugin operations
 * that handle CLI-specific concerns: success telemetry, and error output +
 * process exit on failure. On success they return the message for the CLI
 * handler to render (cli/handlers/plugins).
 *
 * For the core operations (without CLI side effects), see pluginOperations.ts
 */
import figures from 'figures'
import { createInterface } from 'readline'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { logError } from '../../utils/log.js'
import {
  findOrphanedDependencies,
  formatOrphanedDependenciesSuffix,
} from '../../utils/plugins/dependencyResolver.js'
import { loadInstalledPluginsFromDisk } from '../../utils/plugins/installedPluginsManager.js'
import { getManagedPluginNames } from '../../utils/plugins/managedPlugins.js'
import { parsePluginIdentifier } from '../../utils/plugins/pluginIdentifier.js'
import { pruneOrphanedAutoDeps } from '../../utils/plugins/pluginInstallationHelpers.js'
import { loadAllPluginsCacheOnly } from '../../utils/plugins/pluginLoader.js'
import type { PluginScope } from '../../utils/plugins/schemas.js'
import { writeToStdout } from '../../utils/process.js'
import { plural } from '../../utils/stringUtils.js'
import {
  buildPluginIdAttributionFields,
  classifyPluginCommandError,
} from '../../utils/telemetry/pluginTelemetry.js'
import { logFeatureOk } from '../analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  disableAllPluginsOp,
  disablePluginOp,
  getProjectPathForScope,
  type InstallableScope,
  installPluginOp,
  uninstallPluginOp,
  updatePluginOp,
  VALID_INSTALLABLE_SCOPES,
  VALID_UPDATE_SCOPES,
} from './pluginOperations.js'

export { VALID_INSTALLABLE_SCOPES, VALID_UPDATE_SCOPES }

type PluginCliCommand =
  | 'install'
  | 'uninstall'
  | 'enable'
  | 'disable'
  | 'disable-all'
  | 'update'
  | 'prune'

/**
 * Generic error handler for plugin CLI commands. Emits
 * tengu_plugin_command_failed before exit so dashboards can compute a
 * success rate against the corresponding success events.
 */
export function handlePluginCommandError(
  error: unknown,
  command: PluginCliCommand,
  plugin?: string,
): never {
  const errorCategory = classifyPluginCommandError(error)
  // Only unrecognized failures go to the error log
  if (errorCategory === 'unknown') {
    logError(error)
  } else {
    logForDebugging(
      `Plugin command "${command}" failed: ${errorMessage(error)}`,
      { level: 'error' },
    )
  }
  const operation = plugin
    ? `${command} plugin "${plugin}"`
    : command === 'disable-all'
      ? 'disable all plugins'
      : `${command} plugins`
  // biome-ignore lint/suspicious/noConsole:: intentional console output
  console.error(
    `${figures.cross} Failed to ${operation}: ${errorMessage(error)}`,
  )
  const telemetryFields = plugin
    ? buildPluginIdAttributionFields(plugin, getManagedPluginNames())
    : {}
  logEvent('tengu_plugin_command_failed', {
    command:
      command as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_category:
      errorCategory as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...telemetryFields,
  })
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
}

/**
 * CLI command: Install a plugin non-interactively
 * @param plugin Plugin identifier (name or plugin@marketplace)
 * @param scope Installation scope: user, project, or local (defaults to 'user')
 */
export async function installPlugin(
  plugin: string,
  scope: InstallableScope = 'user',
): Promise<string> {
  try {
    const result = await installPluginOp(plugin, scope)

    if (!result.success) {
      throw new Error(result.message)
    }

    // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns.
    // Unredacted plugin_id was previously logged to general-access
    // additional_metadata for all users — dropped in favor of the privileged
    // column route.
    logEvent('tengu_plugin_installed_cli', {
      ...buildPluginIdAttributionFields(
        result.pluginId || plugin,
        getManagedPluginNames(),
      ),
      scope: (result.scope ||
        scope) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      install_source:
        'cli-explicit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    return result.message
  } catch (error) {
    handlePluginCommandError(error, 'install', plugin)
  }
}

/**
 * The orphaned auto-installed dependencies at a scope of the current project
 */
async function findOrphanedPlugins(scope: InstallableScope) {
  const projectPath = getProjectPathForScope(scope)
  const { enabled, disabled } = await loadAllPluginsCacheOnly()
  return findOrphanedDependencies(
    loadInstalledPluginsFromDisk().plugins,
    [...enabled, ...disabled],
    scope,
    projectPath,
  )
}

/**
 * CLI command: Uninstall a plugin non-interactively
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Uninstall from scope: user, project, or local (defaults to 'user')
 * @param prune Also remove the dependencies this leaves orphaned
 * @param yes Do not ask before pruning
 */
export async function uninstallPlugin(
  plugin: string,
  scope: InstallableScope = 'user',
  keepData = false,
  prune = false,
  yes = false,
): Promise<string> {
  try {
    const result = await uninstallPluginOp(plugin, scope, !keepData)

    if (!result.success) {
      throw new Error(result.message)
    }

    logEvent('tengu_plugin_uninstalled_cli', {
      ...buildPluginIdAttributionFields(
        result.pluginId || plugin,
        getManagedPluginNames(),
      ),
      scope: (result.scope ||
        scope) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    // The uninstall has happened: a failure from here on is only noted after
    // its result
    let resultWritten = false
    try {
      const found = await findOrphanedPlugins(scope)
      if (prune) {
        // Shown before the prune asks for confirmation
        writeToStdout(`${figures.tick} ${result.message}\n`)
        resultWritten = true
        return await pruneFoundOrphans(found, scope, {
          dryRun: false,
          yes,
          deleteDataDir: !keepData,
        })
      }
      return (
        result.message + formatOrphanedDependenciesSuffix(found.orphans, scope)
      )
    } catch (error) {
      logError(error)
      const step = prune ? 'prune' : 'orphan scan'
      const note = `(${step} failed: ${errorMessage(error)})`
      if (resultWritten) return note
      return `${prune ? `${figures.tick} ${result.message}` : result.message}\n${note}`
    }
  } catch (error) {
    handlePluginCommandError(error, 'uninstall', plugin)
  }
}

/**
 * CLI command: Remove auto-installed dependencies that nothing needs anymore
 * @param scope Scope to prune: user, project, or local (defaults to 'user')
 */
export async function prunePlugins(
  scope: InstallableScope = 'user',
  { dryRun = false, yes = false }: { dryRun?: boolean; yes?: boolean } = {},
): Promise<string> {
  try {
    const found = await findOrphanedPlugins(scope)
    return await pruneFoundOrphans(found, scope, {
      dryRun,
      yes,
      deleteDataDir: true,
    })
  } catch (error) {
    handlePluginCommandError(error, 'prune')
  }
}

/**
 * List the orphans and, unless it is a dry run, remove them once confirmed.
 * Returns the message to show.
 */
async function pruneFoundOrphans(
  found: Awaited<ReturnType<typeof findOrphanedPlugins>>,
  scope: InstallableScope,
  options: { dryRun: boolean; yes: boolean; deleteDataDir: boolean },
): Promise<string> {
  if (found.unloadable.length > 0) {
    return `Skipped — cannot determine orphans: ${found.unloadable.join(', ')} failed to load. Fix or uninstall, then retry.`
  }
  if (found.orphans.size === 0) {
    return found.autoCount === 0
      ? `Nothing to prune (no auto-installed plugins at ${scope} scope).`
      : `Nothing to prune (${found.autoCount} auto-installed ${plural(found.autoCount, 'plugin', 'plugins')} at ${scope} scope, all still needed).`
  }

  const installations = loadInstalledPluginsFromDisk().plugins
  const projectPath = getProjectPathForScope(scope)
  const lines = [...found.orphans].map(pluginId => {
    const entry = installations[pluginId]?.find(
      e => e.scope === scope && e.projectPath === projectPath,
    )
    return `  ${pluginId}${entry?.version ? ` (${entry.version})` : ''}`
  })
  const listing = `${found.orphans.size} auto-installed ${plural(found.orphans.size, 'plugin', 'plugins')} no longer needed at ${scope} scope:\n${lines.join('\n')}`
  if (options.dryRun) return `${listing}\n(dry run — nothing removed)`
  if (!options.yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      const scopeFlag = scope === 'user' ? '' : ` --scope ${scope}`
      return `${listing}\nNot a TTY — run \`claude plugin prune${scopeFlag} -y\` to remove.`
    }
    writeToStdout(`${listing}\nRemove? [y/N] `)
    const confirmed = await confirmFromStdin()
    if (!confirmed) return 'Aborted.'
  }

  const removed = await pruneOrphanedAutoDeps(
    found.orphans,
    scope,
    projectPath,
    { deleteDataDir: options.deleteDataDir },
  )
  logEvent('tengu_plugin_prune_cli', {
    scope:
      scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    removed_count: removed.length,
  })
  return `Removed ${removed.length} auto-installed ${plural(removed.length, 'plugin', 'plugins')}: ${removed.map(id => parsePluginIdentifier(id).name).join(', ')}`
}

/** Whether the first line of stdin is y or yes */
async function confirmFromStdin(): Promise<boolean> {
  const reader = createInterface({ input: process.stdin })
  try {
    for await (const line of reader) return /^y(es)?$/i.test(line.trim())
    return false
  } finally {
    reader.close()
  }
}

/**
 * CLI command: Disable a plugin non-interactively
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Optional scope. If not provided, finds the most specific scope for the current project.
 */
export async function disablePlugin(
  plugin: string,
  scope?: InstallableScope,
): Promise<string> {
  try {
    const result = await disablePluginOp(plugin, scope)

    if (!result.success) {
      throw new Error(result.message)
    }

    logEvent('tengu_plugin_disabled_cli', {
      ...buildPluginIdAttributionFields(
        result.pluginId || plugin,
        getManagedPluginNames(),
      ),
      scope:
        result.scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    return `${figures.tick} ${result.message}`
  } catch (error) {
    handlePluginCommandError(error, 'disable', plugin)
  }
}

/**
 * CLI command: Disable all enabled plugins non-interactively
 */
export async function disableAllPlugins(): Promise<string> {
  try {
    const result = await disableAllPluginsOp()

    if (!result.success) {
      throw new Error(result.message)
    }

    logEvent('tengu_plugin_disabled_all_cli', {})

    return `${figures.tick} ${result.message}`
  } catch (error) {
    handlePluginCommandError(error, 'disable-all')
  }
}

/**
 * CLI command: Update a plugin non-interactively
 * @param plugin Plugin name or plugin@marketplace identifier
 * @param scope Scope to update
 */
export async function updatePluginCli(
  plugin: string,
  scope: PluginScope,
): Promise<void> {
  try {
    writeToStdout(
      `Checking for updates for plugin "${plugin}" at ${scope} scope…\n`,
    )

    const result = await updatePluginOp(plugin, scope)

    if (!result.success) {
      throw new Error(result.message)
    }

    writeToStdout(`${figures.tick} ${result.message}\n`)

    if (!result.alreadyUpToDate && !result.skipped) {
      logEvent('tengu_plugin_updated_cli', {
        ...buildPluginIdAttributionFields(
          result.pluginId || plugin,
          getManagedPluginNames(),
        ),
        old_version: (result.oldVersion ||
          'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        new_version: (result.newVersion ||
          'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }

    logFeatureOk('cli_plugin_update')
    await gracefulShutdown(0)
  } catch (error) {
    handlePluginCommandError(error, 'update', plugin)
  }
}
