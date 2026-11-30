import { spawn } from 'child_process'
import chalk from 'chalk'
import { constants } from 'os'
import { getSessionId } from '../../bootstrap/state.js'
import type { LocalCommandCall } from '../../types/command.js'
import { runCleanupFunctions } from '../../utils/cleanupRegistry.js'
import {
  cleanupTerminalModes,
  markShutdownInProgress,
} from '../../utils/gracefulShutdown.js'
import { getRelaunchCommand } from '../../utils/relaunchCommand.js'
import { flushSessionStorage } from '../../utils/sessionStorage.js'
import { withTimeout } from '../../utils/sleep.js'
import { which } from '../../utils/which.js'

/**
 * Command that starts the latest installed Claude Code: the `claude` on PATH
 * when there is one, otherwise the same command a relaunch would use.
 */
export async function resolveLauncher(): Promise<{
  cmd: string
  prefixArgs: string[]
}> {
  const launcher = await which('claude')
  if (launcher) return { cmd: launcher, prefixArgs: [] }
  return getRelaunchCommand()
}

export const call: LocalCommandCall = async (_args, context) => {
  const { cmd, prefixArgs } = await resolveLauncher()
  const sessionId = getSessionId()
  const teamName = context.getAppState().teamContext?.teamName
  const assistantTeamName = teamName?.startsWith('assistant-')
    ? teamName
    : undefined

  markShutdownInProgress()
  setInterval(() => {}, 2 ** 30)
  await withTimeout(flushSessionStorage(), 2000, 'flush timeout').catch(
    () => {},
  )
  cleanupTerminalModes()
  await withTimeout(runCleanupFunctions(), 2000, 'cleanup timeout').catch(
    () => {},
  )
  process.stdout.write(
    chalk.dim(
      `\nSwitching from ${MACRO.VERSION} to latest… conversation will continue\n\n`,
    ),
  )

  const child = spawn(cmd, [...prefixArgs, '--resume', sessionId], {
    stdio: 'inherit',
    env: assistantTeamName
      ? {
          ...process.env,
          CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME: assistantTeamName,
        }
      : process.env,
  })
  child.ref()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.removeAllListeners(signal)
    process.on(signal, () => {})
  }
  const exitCode = await new Promise<number>(resolve => {
    child.on('close', (code, signal) => {
      const signalCode = signal
        ? 128 + (constants.signals[signal] ?? 0)
        : 0
      resolve(code ?? signalCode)
    })
    child.on('error', error => {
      process.stderr.write(
        `Failed to relaunch Claude Code: ${error.message}\n`,
      )
      resolve(1)
    })
  })
  process.exit(exitCode)
}
