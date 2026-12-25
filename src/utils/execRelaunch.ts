import { spawn } from 'child_process'
import { closeSync } from 'fs'
import { constants } from 'os'
import { isatty } from 'tty'
import { writeExitCause } from '../daemon/workerExitCause.js'
import { getRelaunchCommand } from './relaunchCommand.js'

/**
 * Closes every open TTY file descriptor in 0–31 except 1 and 2.
 */
export function severTtyInputForRelaunch(): void {
  for (let fd = 0; fd < 32; fd++) {
    if (fd === 1 || fd === 2) continue
    try {
      if (isatty(fd)) closeSync(fd)
    } catch {}
  }
}

/**
 * Re-execute Claude Code with the same arguments so the new settings take
 * effect; signals are forwarded and the child's exit code is ours.
 */
export async function execRelaunch(): Promise<never> {
  await new Promise<void>(resolve => setImmediate(resolve))
  const { cmd, prefixArgs } = getRelaunchCommand()
  const args = process.argv.slice(2)
  const child = spawn(cmd, [...prefixArgs, ...args], {
    stdio: 'inherit',
    env: process.env,
  })
  severTtyInputForRelaunch()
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
        ? 128 + (constants.signals[signal] ?? 0)
        : 0
      process.exit(code ?? signalExitCode)
    })
    child.on('error', error => {
      process.stderr.write(`Failed to relaunch Claude Code: ${error.message}\n`)
      writeExitCause('relaunch_child_error')
      process.exit(1)
    })
  })
}
