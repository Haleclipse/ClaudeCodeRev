import { spawnSync } from 'child_process'
import { stat } from 'fs/promises'
import { constants } from 'os'
import { dirname } from 'path'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
} from '../bootstrap/state.js'
import { setBgExitCause } from '../daemon/workerExitCause.js'
import { runCleanupFunctions } from './cleanupRegistry.js'
import { execReplaceProcess } from './execReplaceProcess.js'
import {
  cleanupTerminalModes,
  emitScrollTelemetrySummary,
  claimShutdown,
  flushAnalyticsSinks,
} from './gracefulShutdown.js'
import { getRelaunchCommand } from './relaunchCommand.js'
import { getProjectDir } from './sessionPaths.js'
import {
  flushSessionStorage,
  getMaterializedSessionFile,
} from './sessionStorage.js'
import { withTimeout } from './sleep.js'

export type RelaunchOptions = {
  // Command to start; defaults to getRelaunchCommand().
  launcher?: { cmd: string; prefixArgs: string[] }
  // Arguments for the launched program, used instead of --resume <sessionId>.
  args?: string[]
  // Start without --resume when the current session's transcript is empty.
  freshIfNoTranscript?: boolean
  // Runs after cleanup, right before the program is launched.
  preSpawn?: () => void
  // Added to the launched program's environment.
  env?: Record<string, string>
  // Removed from the launched program's environment.
  dropEnv?: string[]
}

/**
 * Restart Claude Code and resume the current session: reset the terminal, flush
 * and clean up, then replace this process with the launcher run with
 * `--resume <sessionId>` (or `options.args`). Where that is not possible, run it
 * while this process blocks, then exit with the child's exit code. A child
 * killed by a signal has that signal raised here as well.
 */
export async function relaunchSession(
  options: RelaunchOptions = {},
): Promise<never> {
  const { cmd, prefixArgs } = options.launcher ?? getRelaunchCommand()
  const sessionFile = getMaterializedSessionFile()
  let childArgs: string[]
  if (options.args) {
    childArgs = options.args
  } else if (
    options.freshIfNoTranscript &&
    (!sessionFile ||
      !(await stat(sessionFile).then(
        s => s.size > 0,
        () => false,
      )))
  ) {
    childArgs = []
  } else {
    childArgs = ['--resume', getSessionId()]
  }
  claimShutdown()
  cleanupTerminalModes()
  emitScrollTelemetrySummary()
  await Promise.all([
    withTimeout(
      flushSessionStorage(),
      30000,
      'flush timeout (relaunch)',
    ).catch(() => {}),
    withTimeout(runCleanupFunctions(), 2000, 'cleanup timeout')
      .catch(() => {})
      .then(() =>
        withTimeout(
          flushAnalyticsSinks(),
          1000,
          'analytics flush timeout',
        ).catch(() => {}),
      ),
  ])
  options.preSpawn?.()

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CLAUDE_CODE_TUI_JUST_SWITCHED
  delete env.CLAUDE_BRIDGE_REATTACH_SESSION
  delete env.CLAUDE_BRIDGE_REATTACH_SEQ
  Object.assign(env, options.env)
  for (const key of options.dropEnv ?? []) delete env[key]

  // Replace this process with the new one; spawn only when that returns
  const cwd = getRelaunchCwd()
  execReplaceProcess(cmd, [cmd, ...prefixArgs, ...childArgs], env, cwd)

  // Signals meant for the child do not end this process
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.removeAllListeners(signal)
    process.on(signal, () => {})
  }
  const child = spawnSync(cmd, [...prefixArgs, ...childArgs], {
    stdio: 'inherit',
    env,
    cwd,
  })
  process.removeAllListeners('beforeExit')
  process.removeAllListeners('exit')
  if (child.error) {
    process.stderr.write(
      `Failed to relaunch Claude Code: ${child.error.message}\n`,
    )
    setBgExitCause('relaunch_spawn_error')
    process.exit(1)
  }
  if (child.signal) {
    process.removeAllListeners(child.signal)
    process.kill(process.pid, child.signal)
    process.exit(128 + (constants.signals[child.signal] ?? 0))
  }
  process.exit(child.status ?? (child.signal ? 1 : 0))
}

/**
 * Working directory for the relaunched process: originalCwd when the current
 * session file is in that directory's project dir, otherwise the project root.
 */
export function getRelaunchCwd(): string {
  const sessionFile = getMaterializedSessionFile()
  const originalCwd = getOriginalCwd()
  if (sessionFile && dirname(sessionFile) === getProjectDir(originalCwd)) {
    return originalCwd
  }
  return getProjectRoot()
}
