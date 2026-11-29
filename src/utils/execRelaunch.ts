import * as os from 'os'
import { getRelaunchCommand } from './relaunchCommand.js'

/**
 * Re-execute Claude Code with the same arguments so the new settings take
 * effect; signals are forwarded and the child's exit code is ours.
 */
export async function execRelaunch(): Promise<never> {
  const { spawn } = await import('child_process')
  const { cmd, prefixArgs } = getRelaunchCommand()
  const args = process.argv.slice(2)
  const child = spawn(cmd, [...prefixArgs, ...args], {
    stdio: 'inherit',
    env: process.env,
  })
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const signal of signals) {
    process.on(signal, () => {
      try {
        child.kill(signal)
      } catch {}
    })
  }
  return new Promise<never>(() => {
    child.on('close', (code, signal) => {
      const signalExitCode = signal
        ? 128 + (os.constants.signals[signal] ?? 0)
        : 0
      process.exit(code ?? signalExitCode)
    })
    child.on('error', error => {
      process.stderr.write(`Failed to relaunch Claude Code: ${error.message}\n`)
      process.exit(1)
    })
  })
}
