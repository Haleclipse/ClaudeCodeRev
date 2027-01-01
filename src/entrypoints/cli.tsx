import { feature } from 'bun:bundle'
import {
  parseAgentsDispatchArgs,
  resolveAgentsDispatchPaths,
  serializeAgentsDispatchArgs,
} from '../cli/agentsDispatchArgs.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/index.js'
import { setAiAgentEnv } from '../utils/userAgent.js'
import { getVersionSuffix } from '../utils/versionSuffix.js'

// SECURITY: Prevent Windows from executing commands from the current directory
// (PATH hijacking). Set at the very top of the entrypoint so it is in effect
// before anything can spawn; main.tsx sets it as well.
// eslint-disable-next-line custom-rules/no-top-level-side-effects
process.env.NoDefaultCurrentDirectoryInExePath = '1'

// Bugfix for corepack auto-pinning, which adds yarnpkg to peoples' package.jsons
// eslint-disable-next-line custom-rules/no-top-level-side-effects
process.env.COREPACK_ENABLE_AUTO_PIN = '0'

// eslint-disable-next-line custom-rules/no-top-level-side-effects
setAiAgentEnv()

// Set max heap size for child processes in CCR environments (containers have 16GB)
// eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level, custom-rules/safe-env-boolean-check
if (process.env.CLAUDE_CODE_REMOTE === 'true') {
  // eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
  const existing = process.env.NODE_OPTIONS || ''
  // eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
  process.env.NODE_OPTIONS = existing
    ? `${existing} --max-old-space-size=8192`
    : '--max-old-space-size=8192'
}

// Harness-science L0 ablation baseline. Inlined here (not init.ts) because
// BashTool/AgentTool/PowerShellTool capture DISABLE_BACKGROUND_TASKS into
// module-level consts at import time — init() runs too late. feature() gate
// DCEs this entire block from external builds.
// eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
if (feature('ABLATION_BASELINE') && process.env.CLAUDE_CODE_ABLATION_BASELINE) {
  for (const k of [
    'CLAUDE_CODE_SIMPLE',
    'CLAUDE_CODE_DISABLE_THINKING',
    'DISABLE_INTERLEAVED_THINKING',
    'DISABLE_COMPACT',
    'DISABLE_AUTO_COMPACT',
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
    'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
  ]) {
    // eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
    process.env[k] ??= '1'
  }
}

/** Whether `args` are nothing but debug flags. */
function isOnlyDebugArgs(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (
      arg === '--debug' ||
      arg === '-d' ||
      arg === '--debug-to-stderr' ||
      arg === '-d2e' ||
      arg.startsWith('--debug=') ||
      arg.startsWith('--debug-file=')
    ) {
      continue
    }
    if (arg === '--debug-file' && i + 1 < args.length) {
      i++
      continue
    }
    return false
  }
  return true
}

/**
 * Take the dispatch defaults out of the `claude agents` arguments:
 * `--dangerously-skip-permissions` (means bypassPermissions),
 * `--allow-dangerously-skip-permissions` (only allowBypass),
 * `--permission-mode`, `--model` and `--effort`, with `=value` or the next
 * argument.
 */
function extractDispatchDefaults(args: string[]): {
  dispatchDefaults:
    | {
        permissionMode: string | undefined
        model: string | undefined
        effort: string | undefined
        allowBypass: boolean | undefined
      }
    | undefined
  rest: string[]
} {
  let permissionMode: string | undefined
  let model: string | undefined
  let effort: string | undefined
  let allowBypass: boolean | undefined
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const eq = arg.indexOf('=')
    const [name, value] =
      eq > 0 ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg, undefined]
    const hasValue = value !== undefined || i + 1 < args.length
    if (name === '--dangerously-skip-permissions') {
      permissionMode = 'bypassPermissions'
    } else if (name === '--allow-dangerously-skip-permissions') {
      allowBypass = true
    } else if (name === '--permission-mode' && hasValue) {
      permissionMode = value ?? args[++i]
    } else if (name === '--model' && hasValue) {
      model = value ?? args[++i]
    } else if (name === '--effort' && hasValue) {
      effort = value ?? args[++i]
    } else {
      rest.push(arg)
    }
  }
  return {
    dispatchDefaults:
      permissionMode || model || effort || allowBypass
        ? { permissionMode, model, effort, allowBypass }
        : undefined,
    rest,
  }
}

/**
 * Bootstrap entrypoint - checks for special flags before loading the full CLI.
 * Imports here are dynamic to minimize module evaluation for fast paths.
 * Fast-path for --version loads nothing dynamically.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2)

  // Fast-path for --version/-v: zero module loading needed
  if (
    (args.length === 1 || (args.length === 2 && args[1] === '--verbose')) &&
    (args[0] === '--version' || args[0] === '-v' || args[0] === '-V')
  ) {
    // MACRO.VERSION is inlined at build time
    // biome-ignore lint/suspicious/noConsole:: intentional console output
    console.log(`${MACRO.VERSION} (Claude Code)${getVersionSuffix()}`)
    if (args.length === 2 && MACRO.GIT_SHA) {
      // biome-ignore lint/suspicious/noConsole:: intentional console output
      console.log(`Commit: ${MACRO.GIT_SHA}`)
    }
    return
  }

  // For all other paths, load the startup profiler
  const { profileCheckpoint } = await import('../utils/startupProfiler.js')
  profileCheckpoint('cli_entry')

  // Fast-path for --dump-system-prompt: output the rendered system prompt and exit.
  // Used by prompt sensitivity evals to extract the system prompt at a specific commit.
  // Ant-only: eliminated from external builds via feature flag.
  if (feature('DUMP_SYSTEM_PROMPT') && args[0] === '--dump-system-prompt') {
    profileCheckpoint('cli_dump_system_prompt_path')
    const { enableConfigs } = await import('../utils/config.js')
    enableConfigs()
    const { getMainLoopModel } = await import('../utils/model/model.js')
    const modelIdx = args.indexOf('--model')
    const model = (modelIdx !== -1 && args[modelIdx + 1]) || getMainLoopModel()
    const { getSystemPrompt } = await import('../constants/prompts.js')
    const prompt = await getSystemPrompt([], model)
    // biome-ignore lint/suspicious/noConsole:: intentional console output
    console.log(prompt.join('\n'))
    return
  }

  if (process.argv[2] === '--claude-in-chrome-mcp') {
    profileCheckpoint('cli_claude_in_chrome_mcp_path')
    const { runClaudeInChromeMcpServer } = await import(
      '../utils/claudeInChrome/mcpServer.js'
    )
    await runClaudeInChromeMcpServer()
    return
  } else if (process.argv[2] === '--chrome-native-host') {
    profileCheckpoint('cli_chrome_native_host_path')
    const { runChromeNativeHost } = await import(
      '../utils/claudeInChrome/chromeNativeHost.js'
    )
    await runChromeNativeHost()
    return
  } else if (
    feature('CHICAGO_MCP') &&
    process.argv[2] === '--computer-use-mcp'
  ) {
    profileCheckpoint('cli_computer_use_mcp_path')
    const { runComputerUseMcpServer } = await import(
      '../utils/computerUse/mcpServer.js'
    )
    await runComputerUseMcpServer()
    return
  }

  // Fast-path for `--daemon-worker=<kind>` (internal — supervisor spawns this).
  // Must come before the daemon subcommand check: spawned per-worker, so
  // perf-sensitive. No analytics sinks at this layer — workers are lean; the
  // settings and policyHelper are loaded here, and a helper failure is only
  // written to stderr.
  if (feature('DAEMON') && args[0] === '--daemon-worker') {
    const { loadFastPathPolicy } = await import(
      '../utils/settings/fastPathPolicy.js'
    )
    const policyError = await loadFastPathPolicy()
    if (policyError) process.stderr.write(`${policyError}\n`)
    const { runDaemonWorker } = await import('../daemon/workerRegistry.js')
    await runDaemonWorker(args[1])
    return
  }

  // Fast-path for `--bg-pty-host` (internal): the process holding a background
  // session's terminal.
  if (feature('BG_SESSIONS') && args[0] === '--bg-pty-host') {
    const { runPtyHost } = await import('../daemon/ptyHost.js')
    await runPtyHost(args.slice(1))
    return
  }

  // Fast-path for `--bg-spare` (internal): a pre-warmed process waiting to be
  // claimed as a background session.
  if (feature('BG_SESSIONS') && args[0] === '--bg-spare') {
    const { runBgSpare } = await import('../daemon/spare.js')
    await runBgSpare(args.slice(1))
    return
  }

  // Fast-path for `claude remote-control` (also accepts legacy `claude remote` / `claude sync` / `claude bridge`):
  // serve local machine as bridge environment.
  // feature() must stay inline for build-time dead code elimination;
  // isBridgeEnabled() checks the runtime GrowthBook gate.
  if (
    feature('BRIDGE_MODE') &&
    (args[0] === 'remote-control' ||
      args[0] === 'rc' ||
      args[0] === 'remote' ||
      args[0] === 'sync' ||
      args[0] === 'bridge')
  ) {
    profileCheckpoint('cli_bridge_path')
    const { loadFastPathPolicy } = await import(
      '../utils/settings/fastPathPolicy.js'
    )
    {
      const policyError = await loadFastPathPolicy()
      if (policyError) {
        const { exitWithError } = await import('../utils/process.js')
        exitWithError(policyError)
      }
    }

    const {
      getBridgeDisabledReason,
      checkBridgeMinVersion,
      getBridgeAuthDebugInfo,
    } = await import('../bridge/bridgeEnabled.js')
    const { BRIDGE_LOGIN_ERROR } = await import('../bridge/types.js')
    const { bridgeMain } = await import('../bridge/bridgeMain.js')
    const { exitWithError } = await import('../utils/process.js')

    const { getSettingsWithErrors } = await import(
      '../utils/settings/settings.js'
    )
    if (getSettingsWithErrors().settings.disableRemoteControl === true) {
      exitWithError(
        "Error: Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`).",
      )
    }

    // Auth check must come before the GrowthBook gate check — without auth,
    // GrowthBook has no user context and would return a stale/default false.
    // getBridgeDisabledReason awaits GB init, so the returned value is fresh
    // (not the stale disk cache), but init still needs auth headers to work.
    const { getClaudeAIOAuthTokens } = await import('../utils/auth.js')
    if (!getClaudeAIOAuthTokens()?.accessToken) {
      exitWithError(BRIDGE_LOGIN_ERROR + getBridgeAuthDebugInfo())
    }
    const disabledReason = await getBridgeDisabledReason()
    if (disabledReason) {
      exitWithError(`Error: ${disabledReason}` + getBridgeAuthDebugInfo())
    }
    const versionError = checkBridgeMinVersion()
    if (versionError) {
      exitWithError(versionError)
    }

    // Bridge is a remote control feature - check policy limits
    const { waitForPolicyLimitsToLoad, isPolicyAllowed } = await import(
      '../services/policyLimits/index.js'
    )
    await waitForPolicyLimitsToLoad()
    if (!isPolicyAllowed('allow_remote_control')) {
      exitWithError(
        "Error: Remote Control is disabled by your organization's policy.",
      )
    }
    const [
      { initSinks },
      { initialize1PEventLogging, shutdown1PEventLogging },
      { shutdownDatadog },
      { sleep },
    ] = await Promise.all([
      import('../utils/sinks.js'),
      import('../services/analytics/firstPartyEventLogger.js'),
      import('../services/analytics/datadog.js'),
      import('../utils/sleep.js'),
    ])
    initSinks()
    initialize1PEventLogging()

    const { getTrustedDeviceUnenrolledReason, enrollTrustedDeviceIfNeeded } =
      await import('../bridge/trustedDevice.js')
    await enrollTrustedDeviceIfNeeded()
    const unenrolledReason = await getTrustedDeviceUnenrolledReason()
    if (unenrolledReason) {
      await Promise.race([
        Promise.all([shutdown1PEventLogging(), shutdownDatadog()]),
        sleep(500, undefined, { unref: true }),
      ]).catch(() => {})
      exitWithError(`Error: ${unenrolledReason}`)
    }

    await bridgeMain(args.slice(1))
    return
  }

  // Fast-path for `claude daemon [subcommand]`: long-running supervisor.
  if (feature('DAEMON') && args[0] === 'daemon') {
    profileCheckpoint('cli_daemon_path')
    const { ensureFastPathSettingsLoaded } = await import(
      '../utils/settings/fastPathPolicy.js'
    )
    // daemonMain runs the policyHelper for the subcommands that need it
    await ensureFastPathSettingsLoaded()
    const { initSinks } = await import('../utils/sinks.js')
    initSinks()
    const { daemonMain } = await import('../daemon/main.js')
    await daemonMain(args.slice(1))
    return
  }

  // Fast-path for `claude logs|attach|stop|respawn|rm` (`kill` is an alias of
  // `stop`) and `--bg`/`--background`, gated on the agents fleet. Flag literals
  // are inlined so bg.js only loads when actually dispatching.
  if (
    feature('BG_SESSIONS') &&
    (args[0] === 'logs' ||
      args[0] === 'attach' ||
      args[0] === 'stop' ||
      args[0] === 'kill' ||
      args[0] === 'respawn' ||
      args[0] === 'rm' ||
      args.includes('--bg') ||
      args.includes('--background'))
  ) {
    profileCheckpoint('cli_bg_path')
    const { loadFastPathPolicy } = await import(
      '../utils/settings/fastPathPolicy.js'
    )
    {
      const policyError = await loadFastPathPolicy(),
        warnOnly = ['logs', 'stop', 'kill', 'rm'].includes(args[0] ?? '')
      if (policyError) {
        // These go on after a helper failure; the others do not
        if (warnOnly) process.stderr.write(`${policyError}\n`)
        else {
          const { exitWithError } = await import('../utils/process.js')
          exitWithError(policyError)
        }
      }
    }
    const fleetGate = await import('../cli/fleetGate.js')
    await fleetGate.ensureFleetGateHydrated()
    if (!fleetGate.isAgentsFleetEnabled()) {
      const first = args[0]
      const rejected =
        first !== undefined &&
        ['logs', 'attach', 'stop', 'kill', 'respawn', 'rm'].includes(first)
          ? first
          : (args.find(
              a =>
                a === '--bg' ||
                a === '--background' ||
                a === '--routine' ||
                a.startsWith('--routine='),
            ) ?? '--bg')
      return fleetGate.fleetGateRejected(rejected)
    }
    const bg = await import('../cli/bg.js')
    switch (args[0]) {
      case 'logs':
        await bg.logsHandler(args[1])
        break
      case 'attach':
        await bg.attachHandler(args[1])
        break
      case 'stop':
      case 'kill':
      case 'respawn':
      case 'rm': {
        const [
          { initializeAnalyticsSink },
          { initialize1PEventLogging, shutdown1PEventLogging },
          { shutdownDatadog },
          { sleep },
        ] = await Promise.all([
          import('../services/analytics/sink.js'),
          import('../services/analytics/firstPartyEventLogger.js'),
          import('../services/analytics/datadog.js'),
          import('../utils/sleep.js'),
        ])
        initializeAnalyticsSink()
        initialize1PEventLogging()
        if (args[0] === 'respawn') await bg.respawnHandler(args[1])
        else if (args[0] === 'rm') await bg.rmHandler(args[1])
        else await bg.stopHandler(args[1])
        await Promise.race([
          Promise.all([shutdown1PEventLogging(), shutdownDatadog()]),
          sleep(500, undefined, { unref: true }),
        ]).catch(() => {})
        return process.exit(process.exitCode ?? 0)
      }
      default: {
        const [
          { initializeAnalyticsSink },
          { initialize1PEventLogging, shutdown1PEventLogging },
          { shutdownDatadog },
          { logEvent },
          { sleep },
        ] = await Promise.all([
          import('../services/analytics/sink.js'),
          import('../services/analytics/firstPartyEventLogger.js'),
          import('../services/analytics/datadog.js'),
          import('../services/analytics/index.js'),
          import('../utils/sleep.js'),
        ])
        initializeAnalyticsSink()
        initialize1PEventLogging()
        logEvent('tengu_background', {
          via_flag: true,
          via: 'flag' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        await bg.handleBgFlag(args)
        await Promise.race([
          Promise.all([shutdown1PEventLogging(), shutdownDatadog()]),
          sleep(500, undefined, { unref: true }),
        ]).catch(() => {})
        process.exit(process.exitCode ?? 0)
      }
    }
    return
  }

  // Fast-path for the agents view instead of the CLI: `claude agents`, or a bare
  // `claude` at a terminal with `defaultToAgentsView` set
  const agentsArgs = parseAgentsDispatchArgs(args)
  const { dispatchDefaults, rest } = extractDispatchDefaults(agentsArgs.rest)
  const isAgentsCommand =
    agentsArgs.hasAgentsPositional && isOnlyDebugArgs(rest)
  if (
    feature('BG_SESSIONS') &&
    (isAgentsCommand || (isOnlyDebugArgs(args) && process.stdin.isTTY)) &&
    process.stdout.isTTY
  ) {
    const { startCapturingEarlyInput, consumeEarlyInput } = await import(
      '../utils/earlyInput.js'
    )
    startCapturingEarlyInput()
    const { enableConfigs, getGlobalConfig } = await import(
      '../utils/config.js'
    )
    let openAgentsView = false
    let defaultToAgentsView = false
    // A config that cannot be read leaves it to the normal startup
    try {
      enableConfigs()
      defaultToAgentsView = getGlobalConfig().defaultToAgentsView === true
      openAgentsView = isAgentsCommand || defaultToAgentsView
    } catch {}
    if (openAgentsView) {
      // `--settings` and `--plugin-dir` also apply to the view itself
      if (agentsArgs.config.settings) {
        const { loadSettingsFromFlag } = await import(
          '../utils/settings/loadFlagSettings.js'
        )
        loadSettingsFromFlag(agentsArgs.config.settings)
      }
      if (agentsArgs.config.pluginDir.length > 0) {
        const [{ setInlinePlugins }, { clearPluginCache }] = await Promise.all(
          [
            import('../bootstrap/state.js'),
            import('../utils/plugins/pluginLoader.js'),
          ],
        )
        setInlinePlugins(agentsArgs.config.pluginDir)
        clearPluginCache('claude agents --plugin-dir')
      }
      const { loadFastPathPolicy } = await import(
        '../utils/settings/fastPathPolicy.js'
      )
      const policyError = await loadFastPathPolicy()
      if (policyError) {
        const { exitWithError } = await import('../utils/process.js')
        exitWithError(policyError)
      }
      const {
        isAgentsFleetEnabled,
        ensureFleetGateHydrated,
        fleetGateRejected,
        consumeAgentViewRelaunchMarker,
      } = await import('../cli/fleetGate.js')
      await ensureFleetGateHydrated()
      if (isAgentsFleetEnabled()) {
        const { initializeErrorLogSink } = await import(
          '../utils/errorLogSink.js'
        )
        const { initializeAnalyticsSink } = await import(
          '../services/analytics/sink.js'
        )
        const { initialize1PEventLogging } = await import(
          '../services/analytics/firstPartyEventLogger.js'
        )
        const { setupGracefulShutdown, gracefulShutdown } = await import(
          '../utils/gracefulShutdown.js'
        )
        const { setIsInteractive } = await import('../bootstrap/state.js')
        initializeErrorLogSink()
        initializeAnalyticsSink()
        initialize1PEventLogging()
        const { logEvent } = await import('../services/analytics/index.js')
        logEvent('tengu_fleetview', {
          defaultToAgentsView,
          relaunch: consumeAgentViewRelaunchMarker(),
        })
        setIsInteractive(true)
        setupGracefulShutdown()
        const { mountFleetView } = await import('../screens/FleetView.js')
        const { createRoot } = await import('../ink.js')
        // Drop what was typed while loading
        consumeEarlyInput()
        const { resolve } = await import('path')
        const root = await createRoot({ exitOnCtrlC: false })
        await mountFleetView(root, {
          cwdFilter: agentsArgs.cwdFilter,
          dispatchExtraArgs: serializeAgentsDispatchArgs(
            resolveAgentsDispatchPaths(agentsArgs.config, resolve),
          ),
          dispatchDefaults,
        })
        await gracefulShutdown(0, 'other', { suppressResumeHint: true })
        return
      }
      if (isAgentsCommand) return fleetGateRejected('claude agents')
    }
  }

  // Fast-path for template job commands.
  if (
    feature('TEMPLATES') &&
    (args[0] === 'new' || args[0] === 'list' || args[0] === 'reply')
  ) {
    profileCheckpoint('cli_templates_path')
    const { templatesMain } = await import('../cli/handlers/templateJobs.js')
    await templatesMain(args)
    // process.exit (not return) — mountFleetView's Ink TUI can leave event
    // loop handles that prevent natural exit.
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(0)
  }

  // Fast-path for `claude environment-runner`: headless BYOC runner.
  // feature() must stay inline for build-time dead code elimination.
  if (feature('BYOC_ENVIRONMENT_RUNNER') && args[0] === 'environment-runner') {
    profileCheckpoint('cli_environment_runner_path')
    const { environmentRunnerMain } = await import(
      '../environment-runner/main.js'
    )
    await environmentRunnerMain(args.slice(1))
    return
  }

  // Fast-path for `claude self-hosted-runner`: headless self-hosted-runner
  // targeting the SelfHostedRunnerWorkerService API (register + poll; poll IS
  // heartbeat). feature() must stay inline for build-time dead code elimination.
  if (feature('SELF_HOSTED_RUNNER') && args[0] === 'self-hosted-runner') {
    profileCheckpoint('cli_self_hosted_runner_path')
    const { selfHostedRunnerMain } = await import(
      '../self-hosted-runner/main.js'
    )
    await selfHostedRunnerMain(args.slice(1))
    return
  }

  // Fast-path for --worktree --tmux: exec into tmux before loading full CLI
  const hasTmuxFlag = args.includes('--tmux') || args.includes('--tmux=classic')
  if (
    hasTmuxFlag &&
    (args.includes('-w') ||
      args.includes('--worktree') ||
      args.some(a => a.startsWith('--worktree=')))
  ) {
    profileCheckpoint('cli_tmux_worktree_fast_path')
    const { enableConfigs } = await import('../utils/config.js')
    enableConfigs()
    const { isWorktreeModeEnabled } = await import(
      '../utils/worktreeModeEnabled.js'
    )
    if (isWorktreeModeEnabled()) {
      const { execIntoTmuxWorktree } = await import('../utils/worktree.js')
      const result = await execIntoTmuxWorktree(args)
      if (result.handled) {
        return
      }
      // If not handled (e.g., error), fall through to normal CLI
      if (result.error) {
        const { exitWithError } = await import('../utils/process.js')
        exitWithError(result.error)
      }
    }
  }

  // Redirect common update flag mistakes to the update subcommand
  if (
    args.length === 1 &&
    (args[0] === '--update' || args[0] === '--upgrade')
  ) {
    process.argv = [process.argv[0]!, process.argv[1]!, 'update']
  }

  // --bare: set SIMPLE early so gates fire during module eval / commander
  // option building (not just inside the action handler).
  if (args.includes('--bare')) {
    process.env.CLAUDE_CODE_SIMPLE = '1'
  }

  // No special flags detected, load and run the full CLI
  const { startCapturingEarlyInput } = await import('../utils/earlyInput.js')
  startCapturingEarlyInput()
  profileCheckpoint('cli_before_main_import')
  const { main: cliMain } = await import('../main.js')
  profileCheckpoint('cli_after_main_import')
  await cliMain()
  profileCheckpoint('cli_after_main_complete')
}

// eslint-disable-next-line custom-rules/no-top-level-side-effects
void main()
