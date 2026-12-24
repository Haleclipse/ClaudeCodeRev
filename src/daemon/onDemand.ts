// Client side: make sure a daemon is reachable, starting one when it is not.

import { spawn } from 'child_process'
import {
  isDaemonCliEnabled,
  isDaemonServiceInstallEnabled,
} from 'src/cli/fleetGate.js'
import { logEvent } from 'src/services/analytics/index.js'
import { getDaemonColdStart } from 'src/utils/config.js'
import { logForDebugging } from 'src/utils/debug.js'
import { errorMessage, getErrnoCode } from 'src/utils/errors.js'
import { getPlatform } from 'src/utils/platform.js'
import { plainTextStorage } from 'src/utils/secureStorage/plainTextStorage.js'
import { setTimeout as delay } from 'timers/promises'
import { getRelaunchCommand } from '../utils/relaunchCommand.js'
import { readLiveDaemonLock } from './daemonLock.js'
import { isServiceInstallSupported } from './launchd.js'
import { sendControlRequest } from './link.js'
import { DAEMON_PROTOCOL_VERSION } from './protocol.js'

export type EnsureDaemonResult =
  | { ok: true }
  | {
      ok: false
      reason: string
      /** No daemon was started: the caller is to offer the service install. */
      askInstall?: true
    }

/** Ping every 100ms until the daemon answers or `timeoutMs` passes. */
export async function waitForPing(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (
      (
        await sendControlRequest({
          proto: DAEMON_PROTOCOL_VERSION,
          op: 'ping',
        })
      ).ok
    ) {
      return true
    }
    await delay(100)
  }
  return false
}

/**
 * Let a running daemon check its binary and wait while it restarts for an
 * upgrade, for up to 10s. 'down' when no daemon answers.
 */
async function nudgeVersionSkew(): Promise<'up' | 'down'> {
  const startedAt = Date.now()
  let answered = false
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const response = await sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'nudge',
    })
    if (response.ok && response.op === 'nudge') {
      answered = true
      if (!response.restarting) {
        if (Date.now() - startedAt > 200) {
          logEvent('tengu_bg_skew_nudge', {
            converged: true,
            duration_ms: Date.now() - startedAt,
          })
        }
        return 'up'
      }
      await delay(100)
      continue
    }
    if (!response.ok && response.code === 'ENOCONN') {
      if (!answered) return 'down'
      await delay(100)
      continue
    }
    return 'up'
  }
  logEvent('tengu_bg_skew_nudge', { converged: false, restarting: true })
  return 'down'
}

/**
 * Make sure the daemon answers. Without one, unless the cold start is to ask
 * about installing the service and `forceTransient` is not set, `onStarting`
 * is called, a supervisor that holds the lock but does not answer is stopped,
 * and `claude daemon run --origin auto` is started detached.
 */
export async function ensureDaemon(
  options: { forceTransient?: boolean; onStarting?: () => void } = {},
): Promise<EnsureDaemonResult> {
  const startedAt = Date.now()
  if ((await nudgeVersionSkew()) === 'up') return { ok: true }
  if (
    !options.forceTransient &&
    getDaemonColdStart() === 'ask' &&
    canOfferServiceInstall()
  ) {
    logEvent('tengu_bg_daemon_cold_start_ask', {})
    return {
      ok: false,
      askInstall: true,
      reason:
        "No background daemon is running. Run 'claude daemon install' to set it up as a persistent service.",
    }
  }
  options.onStarting?.()
  const lock = await readLiveDaemonLock().catch(() => null)
  if (lock && Date.now() - lock.startedAt! > 5000) {
    logForDebugging(
      `bg: supervisor pid ${lock.pid} alive but control socket unreachable — signalling restart`,
      { level: 'warn' },
    )
    try {
      process.kill(lock.pid, 'SIGTERM')
    } catch (error) {
      // Only a supervisor that cannot be signalled stops the start
      if (getErrnoCode(error) === 'EPERM') {
        return {
          ok: false,
          reason: `daemon socket missing; could not restart supervisor (${errorMessage(error)})`,
        }
      }
    }
    logEvent('tengu_bg_daemon_zombie_restart', { pid: lock.pid })
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      try {
        process.kill(lock.pid, 0)
      } catch {
        break
      }
      await delay(50)
    }
  }
  const { cmd, prefixArgs } = getRelaunchCommand()
  try {
    spawn(cmd, [...prefixArgs, 'daemon', 'run', '--origin', 'auto'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: daemonSpawnEnv(),
    }).unref()
  } catch (error) {
    return { ok: false, reason: `spawn daemon: ${errorMessage(error)}` }
  }
  const reachable = await waitForPing(5000)
  logEvent('tengu_bg_daemon_install', {
    outcome_ok: reachable,
    via_service: false,
    fresh_install: false,
    duration_ms: Date.now() - startedAt,
    platform_darwin: getPlatform() === 'macos',
    platform_linux: getPlatform() === 'linux',
    platform_windows: getPlatform() === 'windows',
  })
  if (reachable) return { ok: true }
  return { ok: false, reason: 'daemon did not become reachable within 5s' }
}

/** Whether the user can be offered the service install. */
function canOfferServiceInstall(): boolean {
  return (
    isDaemonServiceInstallEnabled() &&
    isServiceInstallSupported() &&
    !process.env.CLAUDE_CONFIG_DIR &&
    isDaemonCliEnabled()
  )
}

/**
 * Environment of a daemon started from here. Outside macOS an OAuth token from
 * the environment is dropped when the stored credentials can be refreshed.
 */
export function daemonSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, INVOCATION_ID: '' }
  if (
    getPlatform() !== 'macos' &&
    process.env.CLAUDE_CODE_OAUTH_TOKEN &&
    (
      plainTextStorage.read() as {
        claudeAiOauth?: { refreshToken?: string }
      } | null
    )?.claudeAiOauth?.refreshToken
  ) {
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
  }
  return env
}
