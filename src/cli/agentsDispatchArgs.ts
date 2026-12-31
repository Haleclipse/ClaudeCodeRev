/**
 * The `claude agents` options that configure the sessions dispatched from the
 * agents view: parsing them, making their paths absolute and writing them back
 * as arguments. Shared by the fast path in cli.tsx and the `agents`
 * subcommand.
 */

export type AgentsDispatchConfig = {
  addDir: string[]
  pluginDir: string[]
  settings: string | undefined
  mcpConfig: string[]
  strictMcpConfig: boolean
}

export type AgentsDispatchArgs = {
  hasAgentsPositional: boolean
  cwdFilter: string | undefined
  config: AgentsDispatchConfig
  // The arguments that are none of the above
  rest: string[]
}

/**
 * Split the `agents` word, `--cwd` and the dispatch options off the command
 * line. A value option takes `=value` or the next argument; without a value it
 * stays in `rest`.
 */
export function parseAgentsDispatchArgs(argv: string[]): AgentsDispatchArgs {
  let hasAgentsPositional = false
  let cwdFilter: string | undefined
  const config: AgentsDispatchConfig = {
    addDir: [],
    pluginDir: [],
    settings: undefined,
    mcpConfig: [],
    strictMcpConfig: false,
  }
  const rest: string[] = []
  const valueOptions: Record<string, (value: string) => void> = {
    '--cwd': value => {
      cwdFilter = value
    },
    '--settings': value => {
      config.settings = value
    },
    '--add-dir': value => config.addDir.push(value),
    '--plugin-dir': value => config.pluginDir.push(value),
    '--mcp-config': value => config.mcpConfig.push(value),
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === 'agents' && !hasAgentsPositional) {
      hasAgentsPositional = true
      continue
    }
    if (arg === '--strict-mcp-config') {
      config.strictMcpConfig = true
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    const setValue = Object.hasOwn(valueOptions, name)
      ? valueOptions[name]
      : undefined
    if (setValue) {
      if (eq !== -1) setValue(arg.slice(eq + 1))
      else if (i + 1 < argv.length) setValue(argv[++i]!)
      else rest.push(arg)
      continue
    }
    rest.push(arg)
  }
  return { hasAgentsPositional, cwdFilter, config, rest }
}

/**
 * The same options with their paths resolved. An empty value stays as it is,
 * and so does inline JSON given to `--settings` or `--mcp-config`.
 */
export function resolveAgentsDispatchPaths(
  config: AgentsDispatchConfig,
  resolvePath: (path: string) => string,
): AgentsDispatchConfig {
  const resolveValue = (value: string, allowInlineJson: boolean): string =>
    value === '' || (allowInlineJson && value.trimStart().startsWith('{'))
      ? value
      : resolvePath(value)
  return {
    settings:
      config.settings === undefined
        ? undefined
        : resolveValue(config.settings, true),
    pluginDir: config.pluginDir.map(dir => resolveValue(dir, false)),
    addDir: config.addDir.map(dir => resolveValue(dir, false)),
    mcpConfig: config.mcpConfig.map(value => resolveValue(value, true)),
    strictMcpConfig: config.strictMcpConfig,
  }
}

/** The options as command line arguments for the dispatched sessions. */
export function serializeAgentsDispatchArgs(
  config: AgentsDispatchConfig,
): string[] {
  return [
    ...(config.settings ? ['--settings', config.settings] : []),
    ...config.pluginDir.flatMap(dir => ['--plugin-dir', dir]),
    ...config.addDir.flatMap(dir => ['--add-dir', dir]),
    ...config.mcpConfig.flatMap(value => ['--mcp-config', value]),
    ...(config.strictMcpConfig ? ['--strict-mcp-config'] : []),
  ]
}
