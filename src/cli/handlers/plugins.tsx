/**
 * Plugin and marketplace subcommand handlers — extracted from main.tsx for lazy loading.
 * These are dynamically imported only when `claude plugin *` or `claude plugin marketplace *` runs.
 */
/* eslint-disable custom-rules/no-process-exit -- CLI subcommand handlers intentionally exit */
import figures from 'figures'
import { basename, dirname, join, relative, resolve } from 'path'
import React, { Suspense, use } from 'react'
import { setUseCoworkPlugins } from '../../bootstrap/state.js'
import type { Root } from '../../ink.js'
import { Text } from '../../ink.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js'
import {
  disableAllPlugins,
  disablePlugin,
  handlePluginCommandError,
  installPlugin,
  prunePlugins,
  uninstallPlugin,
  updatePluginCli,
  VALID_INSTALLABLE_SCOPES,
  VALID_UPDATE_SCOPES,
} from '../../services/plugins/pluginCliCommands.js'
import {
  enablePluginOp,
  type PluginOperationResult,
} from '../../services/plugins/pluginOperations.js'
import {
  getPluginErrorMessage,
  getPluginWarningMessage,
  type LoadedPlugin,
  type PluginError,
} from '../../types/plugin.js'
import { logForDebugging } from '../../utils/debug.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { errorMessage, isFsInaccessible } from '../../utils/errors.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { logError } from '../../utils/log.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import { shortenHomePath } from '../../utils/path.js'
import { clearAllCaches } from '../../utils/plugins/cacheUtils.js'
import { formatDependencyCountSuffix } from '../../utils/plugins/dependencyResolver.js'
import {
  isPluginInstalled,
  loadInstalledPluginsV2,
} from '../../utils/plugins/installedPluginsManager.js'
import { getManagedPluginNames } from '../../utils/plugins/managedPlugins.js'
import {
  createPluginId,
  loadMarketplacesWithGracefulDegradation,
} from '../../utils/plugins/marketplaceHelpers.js'
import {
  addMarketplaceSource,
  loadKnownMarketplacesConfig,
  refreshAllMarketplaces,
  refreshMarketplace,
  removeMarketplaceSource,
  saveMarketplaceToSettings,
} from '../../utils/plugins/marketplaceManager.js'
import { getPluginDisplayName } from '../../utils/plugins/pluginDisplayName.js'
import { loadPluginMcpServers } from '../../utils/plugins/mcpPluginIntegration.js'
import { resolveMissingDependencies } from '../../utils/plugins/missingDependencies.js'
import { parseMarketplaceInput } from '../../utils/plugins/parseMarketplaceInput.js'
import { getUniqueInstallCounts } from '../../utils/plugins/installCounts.js'
import {
  buildPluginId,
  parsePluginIdentifier,
  scopeToSettingSource,
  SKILLS_DIR_MARKETPLACE_NAME,
} from '../../utils/plugins/pluginIdentifier.js'
import {
  displaySkillsDirPath,
  loadAllPlugins,
} from '../../utils/plugins/pluginLoader.js'
import {
  areLocalPluginDirsAllowedByPolicy,
  getLocalPluginDirsBlockedMessage,
} from '../../utils/plugins/pluginPolicy.js'
import {
  executePluginTag,
  getPluginTagMessage,
  planPluginTag,
} from '../../utils/plugins/pluginTag.js'
import {
  buildPluginScaffold,
  SCAFFOLD_COMPONENTS,
  validateScaffoldName,
  writePluginScaffold,
} from '../../utils/plugins/scaffoldPlugin.js'
import type { PluginSource } from '../../utils/plugins/schemas.js'
import {
  summarizeValidationResults,
  type ValidationResult,
  validateManifest,
  validatePluginContents,
} from '../../utils/plugins/validatePlugin.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { RenderOnceAndExit } from '../../utils/staticRender.js'
import { plural } from '../../utils/stringUtils.js'
import { buildPluginIdAttributionFields } from '../../utils/telemetry/pluginTelemetry.js'
import { getGitEmail, getGitUserName } from '../../utils/user.js'
import { cliError, cliOk } from '../exit.js'

// Re-export for main.tsx to reference in option definitions
export { VALID_INSTALLABLE_SCOPES, VALID_UPDATE_SCOPES }

/**
 * Helper function to handle marketplace command errors consistently.
 */
export function handleMarketplaceError(error: unknown, action: string): never {
  logForDebugging(`Failed to ${action}: ${errorMessage(error)}`, {
    level: 'error',
  })
  cliError(`${figures.cross} Failed to ${action}: ${errorMessage(error)}`)
}

function printValidationResult(result: ValidationResult): string[] {
  const lines: string[] = []
  if (result.errors.length > 0) {
    lines.push(
      `${figures.cross} Found ${result.errors.length} ${plural(result.errors.length, 'error')}:`,
      '',
    )
    result.errors.forEach(error => {
      lines.push(`  ${figures.pointer} ${error.path}: ${error.message}`)
    })
    lines.push('')
  }
  if (result.warnings.length > 0) {
    lines.push(
      `${figures.warning} Found ${result.warnings.length} ${plural(result.warnings.length, 'warning')}:`,
      '',
    )
    result.warnings.forEach(warning => {
      lines.push(`  ${figures.pointer} ${warning.path}: ${warning.message}`)
    })
    lines.push('')
  }
  return lines
}

// plugin validate
export async function pluginValidateHandler(
  root: Root,
  manifestPath: string,
  options: { cowork?: boolean; strict?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let result: ValidationResult
  let contentResults: ValidationResult[] = []
  try {
    result = await validateManifest(manifestPath)

    // If this is a plugin manifest located inside a .claude-plugin directory,
    // also validate the plugin's content files (skills, agents, commands,
    // hooks). Works whether the user passed a directory or the plugin.json
    // path directly.
    if (result.fileType === 'plugin') {
      const manifestDir = dirname(result.filePath)
      if (basename(manifestDir) === '.claude-plugin') {
        contentResults = await validatePluginContents(dirname(manifestDir))
      }
    }
  } catch (error) {
    logFeatureBad('cli_plugin_validate', 'cli_plugin_validate_exception')
    if (isFsInaccessible(error)) {
      logForDebugging(
        `Plugin validation failed for ${manifestPath}: ${errorMessage(error)}`,
        { level: 'error' },
      )
    } else {
      logError(error)
    }
    // biome-ignore lint/suspicious/noConsole:: intentional console output
    console.error(
      `${figures.cross} Unexpected error during validation: ${errorMessage(error)}`,
    )
    process.exit(2)
    return
  }

  const { allSuccess, noErrors, hasWarnings } = summarizeValidationResults(
    [result, ...contentResults],
    options,
  )

  const lines = [
    `Validating ${result.fileType} manifest: ${result.filePath}`,
    '',
    ...printValidationResult(result),
  ]
  for (const r of contentResults) {
    lines.push(`Validating ${r.fileType}: ${r.filePath}`, '')
    lines.push(...printValidationResult(r))
  }
  if (allSuccess) {
    lines.push(
      hasWarnings
        ? `${figures.tick} Validation passed with warnings`
        : `${figures.tick} Validation passed`,
    )
  } else if (noErrors && hasWarnings) {
    lines.push(
      `${figures.cross} Validation failed (--strict treats warnings as errors)`,
    )
  } else {
    lines.push(`${figures.cross} Validation failed`)
  }
  if (allSuccess) {
    logFeatureOk('cli_plugin_validate')
  } else {
    logFeatureSad('cli_plugin_validate', 'cli_plugin_validate_failed')
  }
  root.render(
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
  process.exit(allSuccess ? 0 : 1)
}

// plugin tag
export async function pluginTagHandler(
  root: Root,
  pluginPath: string | undefined,
  options: {
    push?: boolean
    dryRun?: boolean
    force?: boolean
    message?: string
    remote?: string
  },
): Promise<void> {
  const result = await planPluginTag(pluginPath ?? '.', {
    force: options.force,
  })
  const lines: string[] = []
  for (const warning of result.warnings) {
    lines.push(`${figures.warning} ${warning}`)
  }
  if (!result.ok) {
    logFeatureBad('cli_plugin_tag', 'cli_plugin_tag_prepare_failed')
    lines.push(`${figures.cross} ${result.error}`)
    renderLinesAndExit(root, lines, 1)
    return
  }
  const { plan } = result
  lines.push(
    `Plugin:  ${plan.pluginName}`,
    `Version: ${plan.version} (from ${plan.versionFrom})`,
  )
  if (plan.marketplace) {
    lines.push(
      `Marketplace entry: plugins[${plan.marketplace.entryIndex}] in ${plan.marketplace.path}` +
        (plan.marketplace.entryVersion
          ? ` (version: ${plan.marketplace.entryVersion})`
          : ''),
    )
  }
  lines.push(`Tag:     ${plan.tag}`, '')

  const remote = options.remote ?? 'origin'
  const force = options.force ?? false
  const message = getPluginTagMessage(plan, options.message)
  const pushCommand = `git -C ${plan.gitRoot} push ${force ? '--force ' : ''}${remote} refs/tags/${plan.tag}`
  if (options.dryRun) {
    logFeatureOk('cli_plugin_tag')
    lines.push(
      `${figures.tick} Dry run — would create tag ${plan.tag} at HEAD in ${plan.gitRoot}`,
      `  git -C ${plan.gitRoot} tag ${force ? '-f ' : ''}-a ${plan.tag} -m ${jsonStringify(message)}`,
      `  ${pushCommand}`,
    )
    renderLinesAndExit(root, lines, 0)
    return
  }

  const tagResult = await executePluginTag(plan, {
    push: options.push ?? false,
    force,
    message: options.message,
    remote,
  })
  if (!tagResult.ok) {
    logFeatureBad('cli_plugin_tag', 'cli_plugin_tag_create_failed')
    lines.push(`${figures.cross} ${tagResult.error}`)
    renderLinesAndExit(root, lines, 1)
    return
  }
  logFeatureOk('cli_plugin_tag')
  lines.push(`${figures.tick} Created tag ${plan.tag}`)
  if (tagResult.pushed) {
    lines.push(`${figures.tick} Pushed to ${remote}`)
  } else {
    lines.push(`  Push with: ${pushCommand}`)
  }
  renderLinesAndExit(root, lines, 0)
}

/** Render one frame of output, then exit the process with `exitCode` */
function renderLinesAndExit(
  root: Root,
  lines: string[],
  exitCode: number,
): void {
  root.render(
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>,
  )
  void root.waitUntilExit().then(() => process.exit(exitCode))
}

// plugin init
export async function pluginInitHandler(
  root: Root,
  name: string,
  options: {
    description?: string
    author?: string
    authorEmail?: string
    with?: string[]
    force?: boolean
  },
): Promise<void> {
  const lines: string[] = []
  const nameError = validateScaffoldName(name)
  if (nameError) {
    logFeatureBad('cli_plugin_init', 'invalid_name')
    lines.push(`${figures.cross} Invalid plugin name "${name}": ${nameError}`)
    renderLinesAndExit(root, lines, 1)
    return
  }
  const components: string[] = []
  for (const component of options.with ?? []) {
    if (SCAFFOLD_COMPONENTS.includes(component)) {
      components.push(component)
    } else {
      logFeatureBad('cli_plugin_init', 'invalid_component')
      lines.push(
        `${figures.cross} Unknown --with component "${component}". Valid: ${SCAFFOLD_COMPONENTS.join(', ')}`,
      )
      renderLinesAndExit(root, lines, 1)
      return
    }
  }
  if (!areLocalPluginDirsAllowedByPolicy()) {
    logFeatureBad('cli_plugin_init', 'policy_blocked')
    lines.push(
      `${figures.cross} ${getLocalPluginDirsBlockedMessage(shortenHomePath(join(getClaudeConfigHomeDir(), 'skills')))}`,
    )
    renderLinesAndExit(root, lines, 1)
    return
  }
  const skillsDir = join(getClaudeConfigHomeDir(), 'skills')
  const targetDir = join(skillsDir, name)
  if (relative(skillsDir, resolve(targetDir)).startsWith('..')) {
    logFeatureBad('cli_plugin_init', 'invalid_name')
    lines.push(
      `${figures.cross} Plugin name "${name}" would write outside ${shortenHomePath(skillsDir)}`,
    )
    renderLinesAndExit(root, lines, 1)
    return
  }
  const authorName = options.author ?? (await getGitUserName())
  const authorEmail = options.authorEmail ?? (await getGitEmail())
  if (!authorName && options.authorEmail) {
    lines.push(
      `${figures.warning} --author-email was ignored because no author name was found. Pass --author or set git config user.name.`,
    )
  }
  const author = authorName
    ? authorEmail
      ? { name: authorName, email: authorEmail }
      : { name: authorName }
    : undefined
  const files = buildPluginScaffold({
    name,
    description: options.description,
    author,
    with: components,
  })
  let kept: string[]
  try {
    const written = await writePluginScaffold(targetDir, files, {
      force: options.force,
    })
    if (!written.ok) {
      logFeatureBad('cli_plugin_init', 'target_exists')
      lines.push(`${figures.cross} ${written.error}`)
      renderLinesAndExit(root, lines, 1)
      return
    }
    kept = written.skipped
  } catch (error) {
    logFeatureBad('cli_plugin_init', 'write_failed')
    logError(error)
    lines.push(
      `${figures.cross} Failed to write scaffold: ${errorMessage(error)}`,
    )
    renderLinesAndExit(root, lines, 1)
    return
  }
  for (const relPath of kept) {
    lines.push(`  kept existing ${relPath} (use --force to overwrite)`)
  }
  const validation = await validateManifest(targetDir)
  if (!validation.success || validation.warnings.length > 0) {
    lines.push(...printValidationResult(validation))
  }
  if (!validation.success) {
    logFeatureBad('cli_plugin_init', 'self_validate_failed')
    renderLinesAndExit(root, lines, 1)
    return
  }
  logFeatureOk('cli_plugin_init')
  lines.push(
    `${figures.tick} Created plugin "${name}" at ${shortenHomePath(targetDir)}`,
    `  It will auto-load next session as ${name}@${SKILLS_DIR_MARKETPLACE_NAME}. Run /reload-plugins to load it now.`,
    `  Disable: claude plugin disable ${name}@${SKILLS_DIR_MARKETPLACE_NAME}. Remove: delete the directory.`,
  )
  renderLinesAndExit(root, lines, 0)
}

// plugin list (lines 5217–5416)
export async function pluginListHandler(
  root: Root,
  options: {
    json?: boolean
    available?: boolean
    cowork?: boolean
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  logEvent('tengu_plugin_list_command', {})

  const installedData = loadInstalledPluginsV2()
  const { getPluginEditableScopes } = await import(
    '../../utils/plugins/pluginStartupCheck.js'
  )
  const enabledPlugins = getPluginEditableScopes()

  const pluginIds = Object.keys(installedData.plugins)

  // Load all plugins once. The JSON and human paths both need:
  //  - loadErrors (to show load failures per plugin)
  //  - inline plugins (session-only via --plugin-dir, source='name@inline')
  //    which are NOT in installedData.plugins (V2 bookkeeping) — they must
  //    be surfaced separately or `plugin list` silently ignores --plugin-dir.
  const {
    enabled: loadedEnabled,
    disabled: loadedDisabled,
    errors: loadErrors,
    warnings: loadWarnings,
  } = await loadAllPlugins()
  const allLoadedPlugins = [...loadedEnabled, ...loadedDisabled]
  const inlinePlugins = allLoadedPlugins.filter(p =>
    p.source.endsWith('@inline'),
  )
  // Path-level inline failures (dir doesn't exist, parse error before
  // manifest is read) use source='inline[N]'. Plugin-level errors after
  // manifest read use source='name@inline'. Collect both for the session
  // section — these are otherwise invisible since they have no pluginId.
  const inlineLoadErrors = loadErrors.filter(
    e => e.source.endsWith('@inline') || e.source.startsWith('inline['),
  )
  const inlineLoadWarnings = loadWarnings.filter(
    w => w.source.endsWith('@inline') || w.source.startsWith('inline['),
  )
  // Plugins from the skills directories, and what was reported about them
  const skillsDirPlugins = allLoadedPlugins.filter(p =>
    p.source.endsWith(`@${SKILLS_DIR_MARKETPLACE_NAME}`),
  )
  const skillsDirLoadErrors = loadErrors.filter(e =>
    e.source.endsWith(`@${SKILLS_DIR_MARKETPLACE_NAME}`),
  )
  const skillsDirLoadWarnings = loadWarnings.filter(w =>
    w.source.endsWith(`@${SKILLS_DIR_MARKETPLACE_NAME}`),
  )
  // Orphan errors are listed on their own, not under a plugin
  const isErrorOfPlugin = (e: PluginError, p: LoadedPlugin) =>
    !('orphan' in e && e.orphan) &&
    (e.source === p.source || ('plugin' in e && e.plugin === p.name))

  if (options.json) {
    // Create a map of plugin source to loaded plugin for quick lookup
    const loadedPluginMap = new Map(allLoadedPlugins.map(p => [p.source, p]))

    const plugins: Array<{
      id: string
      version: string
      scope: string
      enabled: boolean
      installPath: string
      installedAt?: string
      lastUpdated?: string
      projectPath?: string
      mcpServers?: Record<string, unknown>
      errors?: string[]
      notes?: string[]
    }> = []

    for (const pluginId of pluginIds.sort()) {
      const installations = installedData.plugins[pluginId]
      if (!installations || installations.length === 0) continue

      // Find loading errors for this plugin
      const pluginName = parsePluginIdentifier(pluginId).name
      const pluginErrors = loadErrors
        .filter(
          e =>
            e.source === pluginId || ('plugin' in e && e.plugin === pluginName),
        )
        .map(getPluginErrorMessage)
      const pluginNotes = loadWarnings
        .filter(
          w =>
            w.source === pluginId || ('plugin' in w && w.plugin === pluginName),
        )
        .map(getPluginWarningMessage)

      for (const installation of installations) {
        // Try to find the loaded plugin to get MCP servers
        const loadedPlugin = loadedPluginMap.get(pluginId)
        let mcpServers: Record<string, unknown> | undefined

        if (loadedPlugin) {
          // Load MCP servers if not already cached
          const servers =
            loadedPlugin.mcpServers ||
            (await loadPluginMcpServers(loadedPlugin))
          if (servers && Object.keys(servers).length > 0) {
            mcpServers = servers
          }
        }

        plugins.push({
          id: pluginId,
          version: installation.version || 'unknown',
          scope: installation.scope,
          enabled: enabledPlugins.has(pluginId),
          installPath: installation.installPath,
          installedAt: installation.installedAt,
          lastUpdated: installation.lastUpdated,
          projectPath: installation.projectPath,
          mcpServers,
          errors: pluginErrors.length > 0 ? pluginErrors : undefined,
          notes: pluginNotes.length > 0 ? pluginNotes : undefined,
        })
      }
    }

    // Session-only plugins: scope='session', no install metadata.
    // Filter from inlineLoadErrors (not loadErrors) so an installed plugin
    // with the same manifest name doesn't cross-contaminate via e.plugin.
    // The e.plugin fallback catches the dirName≠manifestName case:
    // createPluginFromPath tags errors with `${dirName}@inline` but
    // plugin.source is reassigned to `${manifest.name}@inline` afterward
    // (pluginLoader.ts loadInlinePlugins), so e.source !== p.source when
    // a dev checkout dir like ~/code/my-fork/ has manifest name 'cool-plugin'.
    for (const p of inlinePlugins) {
      const servers = p.mcpServers || (await loadPluginMcpServers(p))
      const pErrors = inlineLoadErrors
        .filter(
          e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
        )
        .map(getPluginErrorMessage)
      const pNotes = inlineLoadWarnings
        .filter(
          w => w.source === p.source || ('plugin' in w && w.plugin === p.name),
        )
        .map(getPluginWarningMessage)
      plugins.push({
        id: p.source,
        version: p.manifest.version ?? 'unknown',
        scope: 'session',
        enabled: p.enabled !== false,
        installPath: p.path,
        mcpServers:
          servers && Object.keys(servers).length > 0 ? servers : undefined,
        errors: pErrors.length > 0 ? pErrors : undefined,
        notes: pNotes.length > 0 ? pNotes : undefined,
      })
    }
    // Path-level inline failures (--plugin-dir /nonexistent): no LoadedPlugin
    // exists so the loop above can't surface them. Mirror the human-path
    // handling so JSON consumers see the failure instead of silent omission.
    for (const e of inlineLoadErrors.filter(e =>
      e.source.startsWith('inline['),
    )) {
      plugins.push({
        id: e.source,
        version: 'unknown',
        scope: 'session',
        enabled: false,
        installPath: 'path' in e ? e.path : '',
        errors: [getPluginErrorMessage(e)],
      })
    }

    for (const p of skillsDirPlugins) {
      const servers = p.mcpServers || (await loadPluginMcpServers(p))
      const pErrors = skillsDirLoadErrors
        .filter(e => isErrorOfPlugin(e, p))
        .map(getPluginErrorMessage)
      const pNotes = skillsDirLoadWarnings
        .filter(
          w => w.source === p.source || ('plugin' in w && w.plugin === p.name),
        )
        .map(getPluginWarningMessage)
      plugins.push({
        id: p.source,
        version: p.manifest.version ?? 'unknown',
        scope: p.scope ?? 'user',
        enabled: p.enabled !== false,
        installPath: p.path,
        mcpServers:
          servers && Object.keys(servers).length > 0 ? servers : undefined,
        errors: pErrors.length > 0 ? pErrors : undefined,
        notes: pNotes.length > 0 ? pNotes : undefined,
      })
    }
    for (const e of skillsDirLoadErrors.filter(
      e => !skillsDirPlugins.some(p => isErrorOfPlugin(e, p)),
    )) {
      plugins.push({
        id: e.source,
        version: 'unknown',
        scope: 'user',
        enabled: false,
        installPath: '',
        errors: [getPluginErrorMessage(e)],
      })
    }
    // Notes about skills directories no plugin was loaded from
    for (const w of skillsDirLoadWarnings.filter(
      w =>
        !skillsDirPlugins.some(
          p =>
            w.source === p.source || ('plugin' in w && w.plugin === p.name),
        ),
    )) {
      plugins.push({
        id: w.source,
        version: 'unknown',
        scope: 'project',
        enabled: false,
        installPath: '',
        notes: [getPluginWarningMessage(w)],
      })
    }

    // If --available is set, also load available plugins from marketplaces
    let output: string
    if (options.available) {
      const available: Array<{
        pluginId: string
        name: string
        description?: string
        marketplaceName: string
        version?: string
        source: PluginSource
        installCount?: number
      }> = []

      try {
        const [config, installCounts] = await Promise.all([
          loadKnownMarketplacesConfig(),
          getUniqueInstallCounts(),
        ])
        const { marketplaces } =
          await loadMarketplacesWithGracefulDegradation(config)

        for (const {
          name: marketplaceName,
          data: marketplace,
        } of marketplaces) {
          if (marketplace) {
            for (const entry of marketplace.plugins) {
              const pluginId = createPluginId(entry.name, marketplaceName)
              // Only include plugins that are not already installed
              if (!isPluginInstalled(pluginId)) {
                available.push({
                  pluginId,
                  name: entry.name,
                  description: entry.description,
                  marketplaceName,
                  version: entry.version,
                  source: entry.source,
                  installCount: installCounts?.get(pluginId),
                })
              }
            }
          }
        }
      } catch {
        // Silently ignore marketplace loading errors
      }

      output = jsonStringify({ installed: plugins, available }, null, 2)
    } else {
      output = jsonStringify(plugins, null, 2)
    }
    logFeatureOk('cli_plugin_list')
    root.render(
      <RenderOnceAndExit>
        <Text>{output}</Text>
      </RenderOnceAndExit>,
    )
    await root.waitUntilExit()
    return
  }

  const lines: string[] = []
  if (
    pluginIds.length === 0 &&
    inlinePlugins.length === 0 &&
    skillsDirPlugins.length === 0
  ) {
    // Load errors can exist with no such plugin (e.g. --plugin-dir points at a
    // nonexistent path). Don't early-exit over them — fall through to the
    // sections below so the failure is visible.
    if (
      inlineLoadErrors.length === 0 &&
      skillsDirLoadErrors.length === 0 &&
      skillsDirLoadWarnings.length === 0
    ) {
      lines.push(
        'No plugins installed. Use `claude plugin install` to install a plugin.',
      )
    }
  }

  if (pluginIds.length > 0) {
    lines.push('Installed plugins:', '')
  }

  for (const pluginId of pluginIds.sort()) {
    const installations = installedData.plugins[pluginId]
    if (!installations || installations.length === 0) continue

    // Find loading errors for this plugin
    const pluginName = parsePluginIdentifier(pluginId).name
    const pluginErrors = loadErrors.filter(
      e => e.source === pluginId || ('plugin' in e && e.plugin === pluginName),
    )
    const pluginNotes = loadWarnings.filter(
      w => w.source === pluginId || ('plugin' in w && w.plugin === pluginName),
    )

    for (const installation of installations) {
      const isEnabled = enabledPlugins.has(pluginId)
      const status =
        pluginErrors.length > 0
          ? `${figures.cross} failed to load`
          : isEnabled
            ? `${figures.tick} enabled`
            : `${figures.cross} disabled`
      const version = installation.version || 'unknown'
      const scope = installation.scope

      lines.push(`  ${figures.pointer} ${pluginId}`)
      lines.push(`    Version: ${version}`)
      lines.push(`    Scope: ${scope}`)
      lines.push(`    Status: ${status}`)
      for (const error of pluginErrors) {
        lines.push(`    Error: ${getPluginErrorMessage(error)}`)
      }
      for (const note of pluginNotes) {
        lines.push(`    Note: ${getPluginWarningMessage(note)}`)
      }
      lines.push('')
    }
  }

  if (inlinePlugins.length > 0 || inlineLoadErrors.length > 0) {
    lines.push('Session-only plugins (--plugin-dir / --plugin-url):', '')
    for (const p of inlinePlugins) {
      // Same dirName≠manifestName fallback as the JSON path above — error
      // sources use the dir basename but p.source uses the manifest name.
      const pErrors = inlineLoadErrors.filter(
        e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
      )
      const pNotes = inlineLoadWarnings.filter(
        w => w.source === p.source || ('plugin' in w && w.plugin === p.name),
      )
      const status =
        p.enabled === false
          ? `${figures.cross} disabled`
          : pErrors.length > 0
            ? `${figures.cross} loaded with errors`
            : `${figures.tick} loaded`
      lines.push(`  ${figures.pointer} ${p.source}`)
      lines.push(`    Version: ${p.manifest.version ?? 'unknown'}`)
      lines.push(`    Path: ${p.path}`)
      lines.push(`    Status: ${status}`)
      for (const e of pErrors) {
        lines.push(`    Error: ${getPluginErrorMessage(e)}`)
      }
      for (const note of pNotes) {
        lines.push(`    Note: ${getPluginWarningMessage(note)}`)
      }
      lines.push('')
    }
    // Path-level failures: no LoadedPlugin object exists. Show them so
    // `--plugin-dir /typo` doesn't just silently produce nothing.
    for (const e of inlineLoadErrors.filter(e =>
      e.source.startsWith('inline['),
    )) {
      lines.push(
        `  ${figures.pointer} ${e.source}: ${figures.cross} ${getPluginErrorMessage(e)}`,
        '',
      )
    }
  }

  const skillsDirNotes = skillsDirLoadWarnings.filter(
    w =>
      !skillsDirPlugins.some(
        p => w.source === p.source || ('plugin' in w && w.plugin === p.name),
      ),
  )
  if (
    skillsDirPlugins.length > 0 ||
    skillsDirLoadErrors.length > 0 ||
    skillsDirNotes.length > 0
  ) {
    lines.push('Skills-directory plugins (.claude/skills/*):', '')
    for (const note of skillsDirNotes) {
      lines.push(`  ${figures.warning} ${getPluginWarningMessage(note)}`, '')
    }
    for (const p of skillsDirPlugins) {
      const pErrors = skillsDirLoadErrors.filter(e => isErrorOfPlugin(e, p))
      const pNotes = skillsDirLoadWarnings.filter(
        w => w.source === p.source || ('plugin' in w && w.plugin === p.name),
      )
      const status =
        p.enabled === false
          ? `${figures.cross} disabled`
          : pErrors.length > 0
            ? `${figures.cross} loaded with errors`
            : `${figures.tick} loaded`
      lines.push(`  ${figures.pointer} ${p.source}`)
      lines.push(`    Version: ${p.manifest.version ?? 'unknown'}`)
      lines.push(`    Scope: ${p.scope ?? 'user'}`)
      lines.push(`    Path: ${displaySkillsDirPath(p)}`)
      lines.push(`    Status: ${status}`)
      for (const e of pErrors) {
        lines.push(`    Error: ${getPluginErrorMessage(e)}`)
      }
      for (const note of pNotes) {
        lines.push(`    Note: ${getPluginWarningMessage(note)}`)
      }
      lines.push('')
    }
    for (const e of skillsDirLoadErrors.filter(
      e => !skillsDirPlugins.some(p => isErrorOfPlugin(e, p)),
    )) {
      lines.push(
        `  ${figures.pointer} ${e.source}: ${figures.cross} ${getPluginErrorMessage(e)}`,
        '',
      )
    }
  }

  logFeatureOk('cli_plugin_list')
  root.render(
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}

function MarketplaceAddResult({
  promise,
}: {
  promise: Promise<string[]>
}): React.ReactNode {
  const messages = use(promise)
  return (
    <RenderOnceAndExit>
      <Text>{messages.join('\n')}</Text>
    </RenderOnceAndExit>
  )
}

// marketplace add (lines 5433–5487)
export async function marketplaceAddHandler(
  root: Root,
  source: string,
  options: { cowork?: boolean; sparse?: string[]; scope?: string },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let marketplaceSource: NonNullable<
    Awaited<ReturnType<typeof parseMarketplaceInput>>
  >
  let settingSource: ReturnType<typeof scopeToSettingSource>
  let scope: string
  try {
    const parsed = await parseMarketplaceInput(source)

    if (!parsed) {
      logFeatureBad('cli_marketplace_add', 'cli_marketplace_add_invalid_source')
      return cliError(
        `${figures.cross} Invalid marketplace source format. Try: owner/repo, https://..., or ./path`,
      )
    }

    if ('error' in parsed) {
      logFeatureBad('cli_marketplace_add', 'cli_marketplace_add_parse_failed')
      return cliError(`${figures.cross} ${parsed.error}`)
    }

    // Validate scope
    scope = options.scope ?? 'user'
    if (scope !== 'user' && scope !== 'project' && scope !== 'local') {
      return cliError(
        `${figures.cross} Invalid scope '${scope}'. Use: user, project, or local`,
      )
    }
    settingSource = scopeToSettingSource(scope)

    marketplaceSource = parsed

    if (options.sparse && options.sparse.length > 0) {
      if (
        marketplaceSource.source === 'github' ||
        marketplaceSource.source === 'git'
      ) {
        marketplaceSource = {
          ...marketplaceSource,
          sparsePaths: options.sparse,
        }
      } else {
        return cliError(
          `${figures.cross} --sparse is only supported for github and git marketplace sources (got: ${marketplaceSource.source})`,
        )
      }
    }
  } catch (error) {
    logFeatureBad('cli_marketplace_add', 'cli_marketplace_add_failed')
    return handleMarketplaceError(error, 'add marketplace')
  }

  const resultPromise = (async () => {
    try {
      const messages: string[] = []
      const { name, alreadyMaterialized, resolvedSource } =
        await addMarketplaceSource(marketplaceSource, message => {
          messages.push(message)
        })

      // Write intent to settings at the requested scope
      saveMarketplaceToSettings(name, { source: resolvedSource }, settingSource)

      clearAllCaches()

      let sourceType = marketplaceSource.source
      if (marketplaceSource.source === 'github') {
        sourceType =
          marketplaceSource.repo as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      }
      logEvent('tengu_marketplace_added', {
        source_type:
          sourceType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logFeatureOk('cli_marketplace_add')

      // Plugins that were waiting on this marketplace can now get their
      // dependencies installed
      let installed: string[] = []
      try {
        installed = (
          await resolveMissingDependencies((await loadAllPlugins()).errors)
        ).installed
      } catch (error) {
        logForDebugging(
          `marketplace add: dep auto-resolve skipped: ${errorMessage(error)}`,
          { level: 'warn' },
        )
      }
      const dependencySuffix = formatDependencyCountSuffix(installed)

      messages.push(
        alreadyMaterialized
          ? `${figures.tick} Marketplace '${name}' already on disk — declared in ${scope} settings${dependencySuffix}`
          : `${figures.tick} Successfully added marketplace: ${name} (declared in ${scope} settings)${dependencySuffix}`,
      )
      return messages
    } catch (error) {
      logFeatureBad('cli_marketplace_add', 'cli_marketplace_add_failed')
      return handleMarketplaceError(error, 'add marketplace')
    }
  })()

  root.render(
    <Suspense fallback={<Text>Adding marketplace…</Text>}>
      <MarketplaceAddResult promise={resultPromise} />
    </Suspense>,
  )
  await root.waitUntilExit()
  process.exit(0)
}

// marketplace list (lines 5497–5565)
export async function marketplaceListHandler(
  root: Root,
  options: {
    json?: boolean
    cowork?: boolean
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let config: Awaited<ReturnType<typeof loadKnownMarketplacesConfig>>
  try {
    config = await loadKnownMarketplacesConfig()
  } catch (error) {
    logFeatureBad('cli_marketplace_list', 'cli_marketplace_list_load_failed')
    return handleMarketplaceError(error, 'list marketplaces')
  }
  const names = Object.keys(config)

  let content: React.ReactNode
  if (options.json) {
    const marketplaces = names.sort().map(name => {
      const marketplace = config[name]
      const source = marketplace?.source
      return {
        name,
        source: source?.source,
        ...(source?.source === 'github' && { repo: source.repo }),
        ...(source?.source === 'git' && { url: source.url }),
        ...(source?.source === 'url' && { url: source.url }),
        ...(source?.source === 'directory' && { path: source.path }),
        ...(source?.source === 'file' && { path: source.path }),
        installLocation: marketplace?.installLocation,
      }
    })
    content = <Text>{jsonStringify(marketplaces, null, 2)}</Text>
  } else if (names.length === 0) {
    content = <Text>No marketplaces configured</Text>
  } else {
    const lines = ['Configured marketplaces:', '']
    names.forEach(name => {
      const marketplace = config[name]
      lines.push(`  ${figures.pointer} ${name}`)

      if (marketplace?.source) {
        const src = marketplace.source
        if (src.source === 'github') {
          lines.push(`    Source: GitHub (${src.repo})`)
        } else if (src.source === 'git') {
          lines.push(`    Source: Git (${src.url})`)
        } else if (src.source === 'url') {
          lines.push(`    Source: URL (${src.url})`)
        } else if (src.source === 'directory') {
          lines.push(`    Source: Directory (${src.path})`)
        } else if (src.source === 'file') {
          lines.push(`    Source: File (${src.path})`)
        }
      }
      lines.push('')
    })
    content = <Text>{lines.join('\n')}</Text>
  }

  logFeatureOk('cli_marketplace_list')
  root.render(<RenderOnceAndExit>{content}</RenderOnceAndExit>)
  await root.waitUntilExit()
}

// marketplace remove (lines 5576–5598)
export async function marketplaceRemoveHandler(
  root: Root,
  name: string,
  options: { cowork?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  try {
    await removeMarketplaceSource(name)
    clearAllCaches()

    logEvent('tengu_marketplace_removed', {
      marketplace_name:
        name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  } catch (error) {
    logFeatureBad('cli_marketplace_remove', 'cli_marketplace_remove_failed')
    handleMarketplaceError(error, 'remove marketplace')
  }

  logFeatureOk('cli_marketplace_remove')
  root.render(
    <RenderOnceAndExit>
      <Text>
        {figures.tick} Successfully removed marketplace: {name}
      </Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}

type MarketplaceUpdateOutcome = { messages: string[]; success: string }

function MarketplaceUpdateResult({
  promise,
}: {
  promise: Promise<MarketplaceUpdateOutcome>
}): React.ReactNode {
  const { messages, success } = use(promise)
  const lines = [...messages, success]
  return (
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>
  )
}

// marketplace update (lines 5609–5672)
export async function marketplaceUpdateHandler(
  root: Root,
  name: string | undefined,
  options: { cowork?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let fallback: string
  let outcome: Promise<MarketplaceUpdateOutcome>
  if (name) {
    fallback = `Updating marketplace: ${name}...`
    // Refresh progress messages are shown together with the result
    const messages: string[] = []
    outcome = refreshMarketplace(name, message => {
      messages.push(message)
    })
      .then(() => {
        clearAllCaches()

        logEvent('tengu_marketplace_updated', {
          marketplace_name:
            name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        logFeatureOk('cli_marketplace_update')

        return {
          messages,
          success: `${figures.tick} Successfully updated marketplace: ${name}`,
        }
      })
      .catch(error => {
        logFeatureBad('cli_marketplace_update', 'cli_marketplace_update_failed')
        return handleMarketplaceError(error, 'update marketplace(s)')
      })
  } else {
    let config: Awaited<ReturnType<typeof loadKnownMarketplacesConfig>>
    try {
      config = await loadKnownMarketplacesConfig()
    } catch (error) {
      logFeatureBad(
        'cli_marketplace_update',
        'cli_marketplace_update_load_failed',
      )
      return handleMarketplaceError(error, 'update marketplace(s)')
    }
    const marketplaceNames = Object.keys(config)

    if (marketplaceNames.length === 0) {
      root.render(
        <RenderOnceAndExit>
          <Text>No marketplaces configured</Text>
        </RenderOnceAndExit>,
      )
      await root.waitUntilExit()
      process.exit(0)
      return
    }

    fallback = `Updating ${marketplaceNames.length} marketplace(s)...`
    outcome = refreshAllMarketplaces()
      .then(() => {
        clearAllCaches()

        logEvent('tengu_marketplace_updated_all', {
          count:
            marketplaceNames.length as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        logFeatureOk('cli_marketplace_update')

        return {
          messages: [],
          success: `${figures.tick} Successfully updated ${marketplaceNames.length} marketplace(s)`,
        }
      })
      .catch(error => {
        logFeatureBad('cli_marketplace_update', 'cli_marketplace_update_failed')
        return handleMarketplaceError(error, 'update marketplace(s)')
      })
  }

  root.render(
    <Suspense fallback={<Text>{fallback}</Text>}>
      <MarketplaceUpdateResult promise={outcome} />
    </Suspense>,
  )
  await root.waitUntilExit()
  process.exit(0)
}

function PluginInstallResult({
  promise,
}: {
  promise: Promise<string>
}): React.ReactNode {
  const message = use(promise)
  return (
    <RenderOnceAndExit>
      <Text>
        {figures.tick} {message}
      </Text>
    </RenderOnceAndExit>
  )
}

// plugin install (lines 5690–5721)
export async function pluginInstallHandler(
  root: Root,
  plugin: string,
  options: { scope?: string; cowork?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const scope = options.scope || 'user'
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }
  if (
    !VALID_INSTALLABLE_SCOPES.includes(
      scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
    )
  ) {
    cliError(
      `Invalid scope: ${scope}. Must be one of: ${VALID_INSTALLABLE_SCOPES.join(', ')}.`,
    )
  }
  // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns.
  // Unredacted plugin arg was previously logged to general-access
  // additional_metadata for all users — dropped in favor of the privileged
  // column route. marketplace may be undefined (fires before resolution).
  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_install_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  const installed = installPlugin(
    plugin,
    scope as 'user' | 'project' | 'local',
  ).then(message => {
    logFeatureOk('cli_plugin_install')
    return message
  })
  root.render(
    <Suspense fallback={<Text>{`Installing plugin "${plugin}"...`}</Text>}>
      <PluginInstallResult promise={installed} />
    </Suspense>,
  )
  await root.waitUntilExit()
  await gracefulShutdown(0)
}

// plugin uninstall (lines 5738–5769)
export async function pluginUninstallHandler(
  root: Root,
  plugin: string,
  options: {
    scope?: string
    cowork?: boolean
    keepData?: boolean
    prune?: boolean
    yes?: boolean
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const scope = options.scope || 'user'
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }
  if (
    !VALID_INSTALLABLE_SCOPES.includes(
      scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
    )
  ) {
    cliError(
      `Invalid scope: ${scope}. Must be one of: ${VALID_INSTALLABLE_SCOPES.join(', ')}.`,
    )
  }
  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_uninstall_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  const message = await uninstallPlugin(
    plugin,
    scope as 'user' | 'project' | 'local',
    options.keepData,
    options.prune,
    options.yes,
  )
  logFeatureOk('cli_plugin_uninstall')
  // With --prune the message is the prune summary; the uninstall result has
  // been written already
  root.render(
    <RenderOnceAndExit>
      <Text>{options.prune ? message : `${figures.tick} ${message}`}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
  process.exit(0)
}

// plugin prune
export async function pluginPruneHandler(
  root: Root,
  options: {
    scope?: string
    cowork?: boolean
    dryRun?: boolean
    yes?: boolean
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const scope = options.scope || 'user'
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }
  if (
    !VALID_INSTALLABLE_SCOPES.includes(
      scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
    )
  ) {
    cliError(
      `Invalid scope: ${scope}. Must be one of: ${VALID_INSTALLABLE_SCOPES.join(', ')}.`,
    )
  }
  logEvent('tengu_plugin_prune_command', {
    scope: scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    dry_run: options.dryRun ?? false,
  })

  const message = await prunePlugins(scope as 'user' | 'project' | 'local', {
    dryRun: options.dryRun,
    yes: options.yes,
  })
  logFeatureOk('cli_plugin_prune')
  root.render(
    <RenderOnceAndExit>
      <Text>{message}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
  process.exit(0)
}

// plugin enable (lines 5783–5818)
export async function pluginEnableHandler(
  root: Root,
  plugin: string,
  options: { scope?: string; cowork?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let scope: (typeof VALID_INSTALLABLE_SCOPES)[number] | undefined
  if (options.scope) {
    if (
      !VALID_INSTALLABLE_SCOPES.includes(
        options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
      )
    ) {
      cliError(
        `Invalid scope "${options.scope}". Valid scopes: ${VALID_INSTALLABLE_SCOPES.join(', ')}`,
      )
    }
    scope = options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number]
  }
  if (options.cowork && scope !== undefined && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }

  // --cowork always operates at user scope
  if (options.cowork && scope === undefined) {
    scope = 'user'
  }

  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_enable_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: (scope ??
      'auto') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  let result: PluginOperationResult
  try {
    result = await enablePluginOp(plugin, scope)

    if (!result.success) {
      throw new Error(result.message)
    }

    logEvent('tengu_plugin_enabled_cli', {
      ...buildPluginIdAttributionFields(
        result.pluginId || plugin,
        getManagedPluginNames(),
      ),
      scope:
        result.scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  } catch (error) {
    logFeatureBad('cli_plugin_enable', 'cli_plugin_enable_failed')
    return handlePluginCommandError(error, 'enable', plugin)
  }

  logFeatureOk('cli_plugin_enable')
  root.render(
    <RenderOnceAndExit>
      <Text>
        {figures.tick} {result.message}
      </Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}

// plugin disable (lines 5833–5902)
export async function pluginDisableHandler(
  root: Root,
  plugin: string | undefined,
  options: { scope?: string; cowork?: boolean; all?: boolean },
): Promise<void> {
  if (options.all && plugin) {
    cliError('Cannot use --all with a specific plugin')
  }

  if (!options.all && !plugin) {
    cliError('Please specify a plugin name or use --all to disable all plugins')
  }

  if (options.cowork) setUseCoworkPlugins(true)

  let message: string
  if (options.all) {
    if (options.scope) {
      cliError('Cannot use --scope with --all')
    }

    // No _PROTO_plugin_name here — --all disables all plugins.
    // Distinguishable from the specific-plugin branch by plugin_name IS NULL.
    logEvent('tengu_plugin_disable_command', {})

    message = await disableAllPlugins()
  } else {
    let scope: (typeof VALID_INSTALLABLE_SCOPES)[number] | undefined
    if (options.scope) {
      if (
        !VALID_INSTALLABLE_SCOPES.includes(
          options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
        )
      ) {
        cliError(
          `Invalid scope "${options.scope}". Valid scopes: ${VALID_INSTALLABLE_SCOPES.join(', ')}`,
        )
      }
      scope = options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number]
    }
    if (options.cowork && scope !== undefined && scope !== 'user') {
      cliError('--cowork can only be used with user scope')
    }

    // --cowork always operates at user scope
    if (options.cowork && scope === undefined) {
      scope = 'user'
    }

    const { name, marketplace } = parsePluginIdentifier(plugin!)
    logEvent('tengu_plugin_disable_command', {
      _PROTO_plugin_name:
        name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      ...(marketplace && {
        _PROTO_marketplace_name:
          marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      }),
      scope: (scope ??
        'auto') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    message = await disablePlugin(plugin!, scope)
  }

  logFeatureOk('cli_plugin_disable')
  root.render(
    <RenderOnceAndExit>
      <Text>{message}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
  process.exit(0)
}

// plugin update (lines 5918–5948)
export async function pluginUpdateHandler(
  plugin: string,
  options: { scope?: string; cowork?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_update_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
  })

  let scope: (typeof VALID_UPDATE_SCOPES)[number] = 'user'
  if (options.scope) {
    if (
      !VALID_UPDATE_SCOPES.includes(
        options.scope as (typeof VALID_UPDATE_SCOPES)[number],
      )
    ) {
      cliError(
        `Invalid scope "${options.scope}". Valid scopes: ${VALID_UPDATE_SCOPES.join(', ')}`,
      )
    }
    scope = options.scope as (typeof VALID_UPDATE_SCOPES)[number]
  }
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }

  await updatePluginCli(plugin, scope)
}

// plugin details
export async function pluginDetailsHandler(
  root: Root,
  plugin: string,
  options: { cowork?: boolean; json?: boolean; models?: string[] },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  logEvent('tengu_plugin_details_command', {})

  const { getPluginInventory, computePluginTokenCost, scaleCharsToTokens } =
    await import('../../utils/plugins/pluginInventory.js')
  const { formatTokenEstimate } = await import('../../utils/format.js')
  const { enabled, disabled } = await loadAllPlugins()
  const wanted = parsePluginIdentifier(plugin)
  const loaded = [...enabled, ...disabled].find(p =>
    wanted.marketplace
      ? p.source === buildPluginId(wanted.name, wanted.marketplace)
      : p.name === wanted.name,
  )
  if (!loaded) {
    logFeatureBad('cli_plugin_details', 'not_found')
    root.render(
      <RenderOnceAndExit>
        <Text>{`Plugin "${plugin}" not found. Run \`claude plugin list\` to see installed plugins, or pass --plugin-dir <path> to load one from disk.`}</Text>
      </RenderOnceAndExit>,
    )
    await root.waitUntilExit()
    process.exit(1)
  }

  const pluginMarketplace = loaded.source.split('@')[1] ?? 'inline'
  const models = options.models?.length ? options.models : [getMainLoopModel()]
  let cost
  try {
    const found = await getPluginInventory(loaded, pluginMarketplace)
    cost = await computePluginTokenCost(found, models, loaded.name)
  } catch (error) {
    logError(error)
    logFeatureBad('cli_plugin_details', 'inventory_failed')
    root.render(
      <RenderOnceAndExit>
        <Text>{`${figures.cross} Could not load details for "${loaded.name}": ${errorMessage(error)}`}</Text>
      </RenderOnceAndExit>,
    )
    await root.waitUntilExit()
    process.exit(1)
  }
  const { tokens, inventory } = cost

  if (options.json) {
    logFeatureOk('cli_plugin_details')
    // Local paths are not part of the output
    const withoutPath = <T extends { path?: string }>({
      path: _path,
      ...rest
    }: T) => rest
    root.render(
      <RenderOnceAndExit>
        <Text>
          {jsonStringify(
            {
              plugin: loaded.name,
              version: loaded.manifest.version,
              source: loaded.source,
              sha: loaded.sha ?? null,
              tokens,
              components: {
                ...inventory,
                commands: inventory.commands.map(withoutPath),
                agents: inventory.agents.map(withoutPath),
                skills: inventory.skills.map(withoutPath),
              },
            },
            null,
            2,
          )}
        </Text>
      </RenderOnceAndExit>,
    )
    await root.waitUntilExit()
    return
  }

  const lines: string[] = []
  const displayName = getPluginDisplayName(loaded)
  const title =
    displayName === loaded.name ? loaded.name : `${displayName} (${loaded.name})`
  lines.push(`${title} ${loaded.manifest.version ?? ''}`.trimEnd())
  if (loaded.manifest.description) {
    lines.push(`  ${loaded.manifest.description}`)
  }
  lines.push(`  Source: ${loaded.source}`)
  lines.push('')
  lines.push('Component inventory')
  // Title, names, and a note on what the group costs
  const groups: [string, string[], string][] = [
    [
      'Skills',
      [...inventory.skills, ...inventory.commands].map(c => c.name).sort(),
      '',
    ],
    ['Agents', inventory.agents.map(c => c.name), ''],
    ['Hooks', inventory.hooks, '  (harness-only — no model context cost)'],
    [
      'MCP servers',
      inventory.mcpServers,
      '  (tool schemas resolved at runtime; not counted)',
    ],
    [
      'LSP servers',
      inventory.lspServers,
      '  (out-of-process tooling; no model context cost)',
    ],
  ]
  for (const [title, names, note] of groups) {
    lines.push(
      `  ${title} (${names.length})${names.length > 0 ? `  ${names.join(', ')}` : ''}${names.length > 0 ? note : ''}`,
    )
  }
  lines.push('')

  const components = [
    ...inventory.skills,
    ...inventory.agents,
    ...inventory.commands,
  ].filter(c => c.chars != null)
  const totalChars = {
    always_on: components.reduce((sum, c) => sum + c.chars!.always_on, 0),
    on_invoke: components.reduce((sum, c) => sum + c.chars!.on_invoke, 0),
  }
  const counted = tokens[models[0]!]
  const alwaysOn =
    counted?.always_on ??
    scaleCharsToTokens(totalChars.always_on, totalChars.always_on, undefined)
  lines.push('Projected token cost')
  lines.push(
    `  Always-on:   ~${alwaysOn.toLocaleString()} tok   added to every session`,
  )
  if (components.length > 0) {
    lines.push('')
    lines.push('Per-component (rounded)')
    const width = Math.max(...components.map(c => c.name.length), 9)
    lines.push(
      `  ${'component'.padEnd(width)}  ${'always-on'.padStart(9)}  ${'on-invoke'.padStart(9)}`,
    )
    for (const component of components) {
      const componentAlwaysOn = scaleCharsToTokens(
        component.chars!.always_on,
        totalChars.always_on,
        counted?.always_on,
      )
      const componentOnInvoke = scaleCharsToTokens(
        component.chars!.on_invoke,
        totalChars.on_invoke,
        counted?.on_invoke,
      )
      lines.push(
        `  ${component.name.padEnd(width)}  ${formatTokenEstimate(componentAlwaysOn).padStart(9)}  ${formatTokenEstimate(componentOnInvoke).padStart(9)}`,
      )
    }
    lines.push('')
    lines.push('  On-invoke cost is paid each time a skill or agent fires.')
    lines.push('  Token counts are estimates and may differ from actual usage.')
  }
  if (counted) {
    logFeatureOk('cli_plugin_details')
  } else {
    logFeatureSad('cli_plugin_details', 'count_tokens_unreachable')
  }
  root.render(
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}
