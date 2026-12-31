import { isEnvTruthy } from './envUtils.js'

const KNOWN_ENTRYPOINTS = new Set([
  'cli',
  'mcp',
  'sdk-cli',
  'sdk-ts',
  'sdk-py',
  'bench',
  'claude-vscode',
  'claude-code-github-action',
  'local-agent',
  'claude-desktop',
  'remote',
  'remote_baku',
  'remote_desktop',
  'remote_mobile',
  'claude_in_slack',
  'claude-desktop-3p',
  'ssh-remote',
])

/** CLAUDE_CODE_ENTRYPOINT, when it is one of the known entrypoints */
export function getKnownEntrypoint(): string | undefined {
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  return entrypoint && KNOWN_ENTRYPOINTS.has(entrypoint)
    ? entrypoint
    : undefined
}

// Entrypoints whose host injects the session's credentials and environment
const HOST_MANAGED_ENTRYPOINTS = new Set([
  'claude-desktop',
  'claude-desktop-3p',
  'local-agent',
])

/** Whether a host such as Claude Desktop manages the session. */
export function isHostManagedEntrypoint(): boolean {
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  return entrypoint !== undefined && HOST_MANAGED_ENTRYPOINTS.has(entrypoint)
}

/** Whether the session is driven by an SDK or by `claude -p`. */
export function isSdkEntrypoint(): boolean {
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  return (
    entrypoint === 'sdk-ts' ||
    entrypoint === 'sdk-py' ||
    entrypoint === 'sdk-cli'
  )
}

export function initializeEntrypoint(isNonInteractive: boolean): void {
  // Skip if already set (e.g., by SDK or other entrypoints)
  if (process.env.CLAUDE_CODE_ENTRYPOINT) {
    if (process.env.CLAUDE_CODE_ENTRYPOINT === 'cli' && isNonInteractive) {
      process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli'
    }
    return
  }

  const cliArgs = process.argv.slice(2)

  // Check for MCP serve command (handle flags before mcp serve, e.g., --debug mcp serve)
  const mcpIndex = cliArgs.indexOf('mcp')
  if (mcpIndex !== -1 && cliArgs[mcpIndex + 1] === 'serve') {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'mcp'
    return
  }

  if (isEnvTruthy(process.env.CLAUDE_CODE_ACTION)) {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-code-github-action'
    return
  }

  // Note: 'local-agent' entrypoint is set by the local agent mode launcher
  // via CLAUDE_CODE_ENTRYPOINT env var (handled by early return above)

  // Set based on interactive status
  process.env.CLAUDE_CODE_ENTRYPOINT = isNonInteractive ? 'sdk-cli' : 'cli'
}

/**
 * How this launch starts its session, read from the command line. Arguments
 * after "--" are not options, so they are not looked at.
 */
export function detectSessionStartType(
  args: string[],
): 'fresh' | 'resume' | 'continue' {
  const separator = args.indexOf('--')
  const options = separator === -1 ? args : args.slice(0, separator)
  if (
    options.includes('-r') ||
    options.includes('--resume') ||
    options.includes('--from-pr') ||
    options.some(
      arg => arg.startsWith('--resume=') || arg.startsWith('--from-pr='),
    )
  ) {
    return 'resume'
  }
  if (options.includes('-c') || options.includes('--continue')) {
    return 'continue'
  }
  return 'fresh'
}
