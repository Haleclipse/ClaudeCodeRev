// Client side: make sure a daemon is reachable, starting one when it is not.

import { spawn } from 'child_process'
import {
  bgSupervisorNoun,
  isDaemonCliEnabled,
  isDaemonServiceInstallEnabled,
} from 'src/cli/fleetGate.js'
import {
  logFeatureBad,
  logFeatureOk,
} from 'src/services/analytics/featureHealth.js'
import { logEvent } from 'src/services/analytics/index.js'
import { getDaemonColdStart, getGlobalConfig } from 'src/utils/config.js'
import { getCwd } from 'src/utils/cwd.js'
import { logForDebugging } from 'src/utils/debug.js'
import { errorMessage, getErrnoCode } from 'src/utils/errors.js'
import { killProcess } from 'src/utils/killProcess.js'
import { getPlatform } from 'src/utils/platform.js'
import { plainTextStorage } from 'src/utils/secureStorage/plainTextStorage.js'
import { lstat, readFile } from 'fs/promises'
import { setTimeout as delay } from 'timers/promises'
import { getRelaunchCommand } from '../utils/relaunchCommand.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { readLiveDaemonLock } from './daemonLock.js'
import {
  isServiceExecutableMissing,
  isServiceInstalled,
  isServiceInstallSupported,
  startService,
} from './launchd.js'
import { sendControlRequest } from './link.js'
import { getDaemonControlSockPath } from './paths.js'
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
  let answered = false,
    lastState = 'restarting'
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
      lastState = 'restarting'
      await delay(100)
      continue
    }
    // A daemon too busy to answer in time is still there
    if (!response.ok && response.code === 'ETIMEOUT') {
      answered = true
      lastState = 'etimeout'
      await delay(100)
      continue
    }
    if (!response.ok && response.code === 'ENOCONN') {
      // A live process holding the daemon lock counts as a daemon that is there
      if (!answered && (await readLiveDaemonLock().catch(() => null))) {
        answered = true
      }
      if (!answered) return 'down'
      lastState = 'enoconn'
      await delay(100)
      continue
    }
    return 'up'
  }
  logEvent('tengu_bg_skew_nudge', {
    converged: false,
    restarting: lastState === 'restarting',
    etimeout: lastState === 'etimeout',
    enoconn: lastState === 'enoconn',
  })
  return 'down'
}

/**
 * Make sure the daemon answers. With the service installed, the service is
 * started; a transient daemon is started when it does not answer within 5s, or
 * when it names an executable that is gone. Without the service, when the cold
 * start is to ask about installing it, that is returned and nothing is started.
 * A transient daemon is `claude daemon run --origin transient`, started
 * detached after `onStarting` and after a supervisor that holds the lock but
 * does not answer has been stopped (both once per call).
 */
export async function ensureDaemon(
  options: { forceTransient?: boolean; onStarting?: () => void } = {},
): Promise<EnsureDaemonResult> {
  const startedAt = Date.now()
  if ((await nudgeVersionSkew()) === 'up') {
    logFeatureOk('daemon_ensure_running')
    return { ok: true }
  }
  const usesService = await usesInstalledService()
  const staleExecutable = usesService && (await isServiceExecutableMissing())
  if (staleExecutable) {
    logEvent('tengu_bg_daemon_service_stale_exec', {})
    logForDebugging(
      "daemon service exec path is stale (binary deleted) — falling back to transient spawn. Run 'claude daemon install' to repair.",
      { level: 'warn' },
    )
  }
  // Set once the service has been asked to start
  let usedServicePath = false
  if (usesService && !staleExecutable) {
    usedServicePath = true
    options.onStarting?.()
    const failure = await restartZombieSupervisor()
    if (failure) {
      logFeatureBad(
        'daemon_ensure_running',
        'daemon_ensure_zombie_kill_failed',
      )
      return { ok: false, reason: failure }
    }
    const started = await startService()
    const reachable = await waitForPing(5000)
    logEvent('tengu_bg_daemon_install', {
      outcome_ok: reachable,
      via_service: true,
      fresh_install: false,
      duration_ms: Date.now() - startedAt,
      platform_darwin: getPlatform() === 'macos',
      platform_linux: getPlatform() === 'linux',
      platform_windows: getPlatform() === 'windows',
    })
    if (reachable) {
      logFeatureOk('daemon_ensure_running')
      return { ok: true }
    }
    logEvent('tengu_bg_daemon_service_poll_fallthrough', { sr_ok: started.ok })
    logForDebugging(
      `daemon service did not become reachable within 5s${started.ok ? '' : ` (${started.error})`} — falling back to transient spawn. Run 'claude daemon install' to repair.`,
      { level: 'warn' },
    )
  }
  if (
    !usesService &&
    !options.forceTransient &&
    getDaemonColdStart() === 'ask' &&
    canOfferServiceInstall() &&
    !getGlobalConfig().daemonInstallPromptDismissed
  ) {
    logEvent('tengu_bg_daemon_cold_start_ask', {})
    return {
      ok: false,
      askInstall: true,
      reason:
        "No background daemon is running. Run 'claude daemon install' to set it up as a persistent service.",
    }
  }
  if (!usedServicePath) {
    options.onStarting?.()
    const failure = await restartZombieSupervisor()
    if (failure) {
      logFeatureBad('daemon_ensure_running', 'daemon_ensure_zombie_kill_failed')
      return { ok: false, reason: failure }
    }
  }
  const { cmd, prefixArgs } = getRelaunchCommand()
  const spawnedBy = jsonStringify({
    label: getSpawnedByLabel(),
    cwd: getCwd(),
    pid: process.pid,
  })
  let spawnError: unknown
  try {
    const child = spawn(
      cmd,
      [
        ...prefixArgs,
        'daemon',
        'run',
        '--origin',
        'transient',
        '--spawned-by',
        spawnedBy,
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: daemonSpawnEnv(),
      },
    )
    child.once('error', error => {
      spawnError = error
    })
    child.unref()
  } catch (error) {
    spawnError = error
  }
  // A launch that fails (ENOENT, EACCES) is reported by the child's 'error'
  // event rather than thrown
  await new Promise(resolve => setImmediate(resolve))
  if (spawnError) {
    logEvent('tengu_bg_daemon_spawn_failed', {
      errno_enoent: getErrnoCode(spawnError) === 'ENOENT',
      errno_eacces: getErrnoCode(spawnError) === 'EACCES',
    })
    logFeatureBad('daemon_ensure_running', 'daemon_ensure_spawn_failed')
    return {
      ok: false,
      reason: `spawn ${bgSupervisorNoun()}: ${errorMessage(spawnError)}`,
    }
  }
  const reachable = await waitForPing(10_000)
  logEvent('tengu_bg_daemon_install', {
    outcome_ok: reachable,
    via_service: false,
    fresh_install: false,
    duration_ms: Date.now() - startedAt,
    platform_darwin: getPlatform() === 'macos',
    platform_linux: getPlatform() === 'linux',
    platform_windows: getPlatform() === 'windows',
  })
  if (reachable) {
    void warnIfLogoutKillsDaemon()
    logFeatureOk('daemon_ensure_running')
    return { ok: true }
  }
  logFeatureBad('daemon_ensure_running', 'daemon_ensure_transient_unreachable')
  return {
    ok: false,
    reason: `${bgSupervisorNoun()} did not become reachable within 10s`,
  }
}

/**
 * Stop a supervisor that holds the lock for over 5s without answering on its
 * control socket. It is pinged once more first: an answer, or no answer in
 * time, leaves it running. Returns why it could not be stopped, or null.
 */
async function restartZombieSupervisor(): Promise<string | null> {
  const lock = await readLiveDaemonLock().catch(() => null)
  if (!lock || Date.now() - lock.startedAt! <= 5000) return null
  const recheck = await sendControlRequest(
    { proto: DAEMON_PROTOCOL_VERSION, op: 'ping' },
    { timeoutMs: 1000 },
  )
  const details = {
    started_ago_ms: Date.now() - lock.startedAt!,
    origin_transient: lock.origin === 'transient',
    origin_service: lock.origin === 'service',
    version_skew: lock.version !== MACRO.VERSION,
  }
  if (recheck.ok || recheck.code === 'ETIMEOUT') {
    logEvent('tengu_bg_daemon_zombie_false_positive', {
      ...details,
      recheck_etimeout: !recheck.ok,
    })
    return null
  }
  const socketExists = await lstat(getDaemonControlSockPath()).then(
    () => true,
    () => false,
  )
  logForDebugging(
    `bg: supervisor pid ${lock.pid} alive but control socket unreachable — signalling restart`,
    { level: 'warn' },
  )
  // Only a supervisor that cannot be signalled stops the start
  if ((await killProcess(lock.pid)) === 'eperm') {
    return `${bgSupervisorNoun()} socket missing; could not restart supervisor (EPERM)`
  }
  logEvent('tengu_bg_daemon_zombie_restart', {
    pid: lock.pid,
    ...details,
    sock_exists: socketExists,
  })
  return null
}

/** Whether the daemon is to be run by the installed service. */
async function usesInstalledService(): Promise<boolean> {
  if (process.env.CLAUDE_CONFIG_DIR || !isServiceInstallSupported()) {
    return false
  }
  return isServiceInstalled().catch(() => false)
}

/** The command a transient daemon reports as what started it. */
function getSpawnedByLabel(): string {
  const args = process.argv.slice(2)
  if (args[0] === 'agents') return 'claude agents'
  if (args.includes('--bg')) return 'claude --bg'
  return 'claude'
}

/** Note that logging out would take a transient daemon down with it. */
async function warnIfLogoutKillsDaemon(): Promise<void> {
  const platform = getPlatform()
  if (platform !== 'linux' && platform !== 'wsl') return
  const logindConf = await readFile(
    '/etc/systemd/logind.conf',
    'utf8',
  ).catch(() => '')
  if (!/^\s*KillUserProcesses\s*=\s*yes\b/im.test(logindConf)) return
  logForDebugging(
    'logind KillUserProcesses=yes — SSH disconnect will kill the transient daemon and its background jobs. Run `loginctl enable-linger $USER` or `claude daemon install` to keep it alive across logout.',
    { level: 'warn' },
  )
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
