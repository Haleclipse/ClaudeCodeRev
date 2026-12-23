import { spawn } from 'child_process'
import { stat } from 'fs/promises'
import { constants } from 'os'
import { dirname } from 'path'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
} from '../bootstrap/state.js'
import { runCleanupFunctions } from './cleanupRegistry.js'
import {
  cleanupTerminalModes,
  markShutdownInProgress,
} from './gracefulShutdown.js'
import { severTtyInputForRelaunch } from './execRelaunch.js'
import { getRelaunchCommand } from './relaunchCommand.js'
import {
  flushSessionStorage,
  getMaterializedSessionFile,
  getProjectDir,
} from './sessionStorage.js'
import { withTimeout } from './sleep.js'

export type RelaunchOptions = {
  // Command to start; defaults to getRelaunchCommand().
  launcher?: { cmd: string; prefixArgs: string[] }
  // Arguments for the child, used instead of --resume <sessionId>.
  args?: string[]
  // Start without --resume when the current session's transcript is empty.
  freshIfNoTranscript?: boolean
  // Runs after cleanup, right before the child is spawned.
  preSpawn?: () => void
  // Added to the child's environment.
  env?: Record<string, string>
  // Removed from the child's environment.
  dropEnv?: string[]
}

/**
 * Restart Claude Code and resume the current session: flush and clean up,
 * spawn the launcher with `--resume <sessionId>` (or `options.args`), then
 * exit with the child's exit code (128 + n when it was killed by signal n).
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
  markShutdownInProgress()
  setInterval(() => {}, 2 ** 30)
  await withTimeout(flushSessionStorage(), 2000, 'flush timeout').catch(
    () => {},
  )
  cleanupTerminalModes()
  await withTimeout(runCleanupFunctions(), 2000, 'cleanup timeout').catch(
    () => {},
  )
  options.preSpawn?.()

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CLAUDE_CODE_TUI_JUST_SWITCHED
  delete env.CLAUDE_BRIDGE_REATTACH_SESSION
  delete env.CLAUDE_BRIDGE_REATTACH_SEQ
  Object.assign(env, options.env)
  for (const key of options.dropEnv ?? []) delete env[key]

  const child = spawn(cmd, [...prefixArgs, ...childArgs], {
    stdio: 'inherit',
    env,
    cwd: getRelaunchCwd(),
  })
  child.ref()
  severTtyInputForRelaunch()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.removeAllListeners(signal)
    process.on(signal, () => {})
  }
  return new Promise<never>(() => {
    child.on('close', (code, signal) => {
      const signalExitCode = signal
        ? 128 + (constants.signals[signal] ?? 0)
        : 0
      process.exit(code ?? signalExitCode)
    })
    child.on('error', error => {
      process.stderr.write(`Failed to relaunch Claude Code: ${error.message}\n`)
      process.exit(1)
    })
  })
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
