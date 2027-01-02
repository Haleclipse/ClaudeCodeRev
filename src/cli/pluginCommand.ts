import {
  type Command as CommanderCommand,
  Option,
} from '@commander-js/extra-typings'
import {
  VALID_INSTALLABLE_SCOPES,
  VALID_UPDATE_SCOPES,
} from '../services/plugins/pluginCliCommands.js'
// Side-effect import; no visible usage.
import '../utils/plugins/scaffoldPlugin.js'
import { createSortedHelpConfig } from './commanderHelp.js'
import { cliOk } from './exit.js'

/** The `claude plugin` and `claude plugin marketplace` subcommands */
export function registerPluginCommands(program: CommanderCommand): void {
  /**
   * Helper function to handle marketplace command errors consistently.
   * Logs the error and exits the process with status 1.
   * @param error The error that occurred
   * @param action Description of the action that failed
   */
  // Hidden flag on all plugin/marketplace subcommands to target cowork_plugins.
  const coworkOption = () =>
    new Option('--cowork', 'Use cowork_plugins directory').hideHelp()

  // Plugin validate command
  const pluginCmd = program
    .command('plugin')
    .alias('plugins')
    .description('Manage Claude Code plugins')
    .configureHelp(createSortedHelpConfig())

  pluginCmd
    .command('validate <path>')
    .description('Validate a plugin or marketplace manifest')
    .option(
      '--strict',
      'Treat warnings as errors (exit 1). Use in CI to fail on unrecognized fields, missing metadata, and other issues that the runtime tolerates.',
    )
    .addOption(coworkOption())
    .action(
      async (
        manifestPath: string,
        options: { cowork?: boolean; strict?: boolean },
      ) => {
        const [{ pluginValidateHandler }, { createSubcommandRoot }] =
          await Promise.all([
            import('./handlers/plugins.js'),
            import('./handlers/util.js'),
          ])
        await pluginValidateHandler(
          await createSubcommandRoot(),
          manifestPath,
          options,
        )
      },
    )

  // Plugin tag command
  pluginCmd
    .command('tag [path]')
    .description(
      'Create a {name}--v{version} git tag for a plugin release, validating that plugin.json and any enclosing marketplace entry agree',
    )
    .option('--push', 'Push the tag to --remote after creating it')
    .option('--dry-run', 'Print what would be tagged without creating it')
    .option(
      '-f, --force',
      'Skip the dirty-working-tree and tag-already-exists checks',
    )
    .option(
      '-m, --message <msg>',
      'Tag annotation message (use %s for the version)',
    )
    .option('--remote <name>', 'Remote to push to with --push', 'origin')
    .action(async (pluginPath, options) => {
      const [{ pluginTagHandler }, { createSubcommandRoot }] = await Promise.all([
        import('./handlers/plugins.js'),
        import('./handlers/util.js'),
      ])
      await pluginTagHandler(await createSubcommandRoot(), pluginPath, options)
    })

  // Plugin list command
  pluginCmd
    .command('list')
    .description('List installed plugins')
    .option('--json', 'Output as JSON')
    .option(
      '--available',
      'Include available plugins from marketplaces (requires --json)',
    )
    .addOption(coworkOption())
    .action(
      async (options: {
        json?: boolean
        available?: boolean
        cowork?: boolean
      }) => {
        const [{ pluginListHandler }, { createSubcommandRoot }] = await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
        await pluginListHandler(await createSubcommandRoot(), options)
        cliOk()
      },
    )

  // Plugin details command
  const detailsCmd = pluginCmd
    .command('details <name>')
    .description("Show a plugin's component inventory and projected token cost")
    .addOption(coworkOption())
  detailsCmd.action(
    async (pluginName: string, options: { cowork?: boolean }) => {
      const [{ pluginDetailsHandler }, { createSubcommandRoot }] =
        await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
      await pluginDetailsHandler(
        await createSubcommandRoot(),
        pluginName,
        options,
      )
      cliOk()
    },
  )

  // Marketplace subcommands
  const marketplaceCmd = pluginCmd
    .command('marketplace')
    .description('Manage Claude Code marketplaces')
    .configureHelp(createSortedHelpConfig())

  marketplaceCmd
    .command('add <source>')
    .description('Add a marketplace from a URL, path, or GitHub repo')
    .addOption(coworkOption())
    .option(
      '--sparse <paths...>',
      'Limit checkout to specific directories via git sparse-checkout (for monorepos). Example: --sparse .claude-plugin plugins',
    )
    .option(
      '--scope <scope>',
      'Where to declare the marketplace: user (default), project, or local',
    )
    .action(
      async (
        source: string,
        options: { cowork?: boolean; sparse?: string[]; scope?: string },
      ) => {
        const [{ marketplaceAddHandler }, { createSubcommandRoot }] =
          await Promise.all([
            import('./handlers/plugins.js'),
            import('./handlers/util.js'),
          ])
        await marketplaceAddHandler(await createSubcommandRoot(), source, options)
      },
    )

  marketplaceCmd
    .command('list')
    .description('List all configured marketplaces')
    .option('--json', 'Output as JSON')
    .addOption(coworkOption())
    .action(async (options: { json?: boolean; cowork?: boolean }) => {
      const [{ marketplaceListHandler }, { createSubcommandRoot }] = await Promise.all([
        import('./handlers/plugins.js'),
        import('./handlers/util.js'),
      ])
      await marketplaceListHandler(await createSubcommandRoot(), options)
      cliOk()
    })

  marketplaceCmd
    .command('remove <name>')
    .alias('rm')
    .description('Remove a configured marketplace')
    .addOption(coworkOption())
    .action(async (name: string, options: { cowork?: boolean }) => {
      const [{ marketplaceRemoveHandler }, { createSubcommandRoot }] = await Promise.all([
        import('./handlers/plugins.js'),
        import('./handlers/util.js'),
      ])
      await marketplaceRemoveHandler(await createSubcommandRoot(), name, options)
      cliOk()
    })

  marketplaceCmd
    .command('update [name]')
    .description(
      'Update marketplace(s) from their source - updates all if no name specified',
    )
    .addOption(coworkOption())
    .action(async (name: string | undefined, options: { cowork?: boolean }) => {
      const [{ marketplaceUpdateHandler }, { createSubcommandRoot }] = await Promise.all([
        import('./handlers/plugins.js'),
        import('./handlers/util.js'),
      ])
      await marketplaceUpdateHandler(await createSubcommandRoot(), name, options)
    })

  // Plugin install command
  pluginCmd
    .command('install <plugin>')
    .alias('i')
    .description(
      'Install a plugin from available marketplaces (use plugin@marketplace for specific marketplace)',
    )
    .option(
      '-s, --scope <scope>',
      'Installation scope: user, project, or local',
      'user',
    )
    .addOption(coworkOption())
    .action(
      async (plugin: string, options: { scope?: string; cowork?: boolean }) => {
        const [{ pluginInstallHandler }, { createSubcommandRoot }] = await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
        await pluginInstallHandler(await createSubcommandRoot(), plugin, options)
      },
    )

  // Plugin uninstall command
  pluginCmd
    .command('uninstall <plugin>')
    .alias('remove')
    .alias('rm')
    .description('Uninstall an installed plugin')
    .option(
      '-s, --scope <scope>',
      'Uninstall from scope: user, project, or local',
      'user',
    )
    .option(
      '--keep-data',
      "Preserve the plugin's persistent data directory (~/.claude/plugins/data/{id}/)",
    )
    .option(
      '--prune',
      'Also remove auto-installed dependencies that are no longer needed (requires -y in non-interactive contexts)',
    )
    .option(
      '-y, --yes',
      'Skip the --prune confirmation prompt (required when stdin or stdout is not a TTY)',
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: {
          scope?: string
          cowork?: boolean
          keepData?: boolean
          prune?: boolean
          yes?: boolean
        },
      ) => {
        const [{ pluginUninstallHandler }, { createSubcommandRoot }] = await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
        await pluginUninstallHandler(await createSubcommandRoot(), plugin, options)
      },
    )

  // Plugin prune command
  pluginCmd
    .command('prune')
    .alias('autoremove')
    .description('Remove auto-installed dependencies that are no longer needed')
    .option(
      '-s, --scope <scope>',
      'Prune at scope: user, project, or local',
      'user',
    )
    .option('--dry-run', 'List what would be removed without removing')
    .option(
      '-y, --yes',
      'Skip the confirmation prompt (required when stdin or stdout is not a TTY)',
    )
    .addOption(coworkOption())
    .action(
      async (options: {
        scope?: string
        cowork?: boolean
        dryRun?: boolean
        yes?: boolean
      }) => {
        const [{ pluginPruneHandler }, { createSubcommandRoot }] = await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
        await pluginPruneHandler(await createSubcommandRoot(), options)
      },
    )

  // Plugin enable command
  pluginCmd
    .command('enable <plugin>')
    .description('Enable a disabled plugin')
    .option(
      '-s, --scope <scope>',
      `Installation scope: ${VALID_INSTALLABLE_SCOPES.join(', ')} (default: auto-detect)`,
    )
    .addOption(coworkOption())
    .action(
      async (plugin: string, options: { scope?: string; cowork?: boolean }) => {
        const [{ pluginEnableHandler }, { createSubcommandRoot }] = await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
        await pluginEnableHandler(await createSubcommandRoot(), plugin, options)
        cliOk()
      },
    )

  // Plugin disable command
  pluginCmd
    .command('disable [plugin]')
    .description('Disable an enabled plugin')
    .option('-a, --all', 'Disable all enabled plugins')
    .option(
      '-s, --scope <scope>',
      `Installation scope: ${VALID_INSTALLABLE_SCOPES.join(', ')} (default: auto-detect)`,
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string | undefined,
        options: { scope?: string; cowork?: boolean; all?: boolean },
      ) => {
        const [{ pluginDisableHandler }, { createSubcommandRoot }] = await Promise.all([
          import('./handlers/plugins.js'),
          import('./handlers/util.js'),
        ])
        await pluginDisableHandler(await createSubcommandRoot(), plugin, options)
      },
    )

  // Plugin update command
  pluginCmd
    .command('update <plugin>')
    .description(
      'Update a plugin to the latest version (restart required to apply)',
    )
    .option(
      '-s, --scope <scope>',
      `Installation scope: ${VALID_UPDATE_SCOPES.join(', ')} (default: user)`,
    )
    .addOption(coworkOption())
    .action(
      async (plugin: string, options: { scope?: string; cowork?: boolean }) => {
        const { pluginUpdateHandler } = await import(
          './handlers/plugins.js'
        )
        await pluginUpdateHandler(plugin, options)
      },
    )
  // END ANT-ONLY
}
