// Cold start of the background daemon from a shell command: offer to install
// it as a service before starting a transient one.

import { createInterface } from 'readline'
import { bgSupervisorNoun } from '../cli/fleetGate.js'
import { logEvent } from '../services/analytics/index.js'
import { getGlobalConfig, saveGlobalConfig } from '../utils/config.js'
import { env } from '../utils/env.js'
import { getDaemonConfigPath, getDaemonLogPath } from './files.js'
import { installService } from './launchd.js'
import {
  ensureDaemon,
  type EnsureDaemonResult,
  waitForPing,
} from './onDemand.js'

const announceDaemonStart = () =>
  process.stderr.write(`Starting ${bgSupervisorNoun()}…\n`)

/**
 * ensureDaemon that answers an `askInstall` result: on a terminal outside CI,
 * ask whether to install the service; a dismissed prompt starts a transient
 * daemon.
 */
export async function ensureDaemonOrOfferInstall(): Promise<EnsureDaemonResult> {
  const daemon = await ensureDaemon({ onStarting: announceDaemonStart })
  if (daemon.ok || !daemon.askInstall) return daemon
  if (getGlobalConfig().daemonInstallPromptDismissed) {
    return ensureDaemon({
      forceTransient: true,
      onStarting: announceDaemonStart,
    })
  }
  if (!process.stdin.isTTY || env.isCI) return daemon
  process.stderr.write(
    'No background daemon is running.\nInstalling it as a service keeps scheduled and remote-control workers running across reboot.\n',
  )
  const answer = await askInstallChoice(
    "Install as a service now? [Y/n/never, or 'once' for this login session] ",
  )
  logEvent('tengu_bg_daemon_cold_start_ask_answer', {
    answer_yes: answer === 'yes',
    answer_once: answer === 'once',
    answer_never: answer === 'never',
  })
  switch (answer) {
    case 'yes': {
      const installed = await installService({
        jsonPath: getDaemonConfigPath(),
        logPath: getDaemonLogPath(),
      })
      if (!installed.ok) {
        process.stderr.write(
          `Service install failed (${installed.error}). Falling back to a transient daemon for this session.\n`,
        )
        return ensureDaemon({
          forceTransient: true,
          onStarting: announceDaemonStart,
        })
      }
      process.stderr.write(`Installed: ${installed.servicePath}\n`)
      return (await waitForPing(5000))
        ? { ok: true }
        : {
            ok: false,
            reason:
              "service installed but the daemon did not become reachable within 5s — check 'claude daemon status'",
          }
    }
    case 'once':
      return ensureDaemon({
        forceTransient: true,
        onStarting: announceDaemonStart,
      })
    case 'never':
      saveGlobalConfig(current =>
        current.daemonInstallPromptDismissed
          ? current
          : { ...current, daemonInstallPromptDismissed: true },
      )
      return ensureDaemon({
        forceTransient: true,
        onStarting: announceDaemonStart,
      })
    case 'no':
      return daemon
  }
}

/** One question, on stderr. A closed stdin counts as "n". */
async function askInstallChoice(
  question: string,
): Promise<'yes' | 'once' | 'never' | 'no'> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const line = await new Promise<string>(resolve => {
      rl.once('close', () => resolve('n'))
      rl.question(question, resolve)
    })
    const answer = line.trim().toLowerCase()
    if (answer === '' || answer === 'y' || answer === 'yes') return 'yes'
    if (answer === 'once' || answer === 'o') return 'once'
    if (answer === 'never') return 'never'
    return 'no'
  } finally {
    rl.close()
  }
}
