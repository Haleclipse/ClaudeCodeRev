// `claude daemon run`: the supervisor of the configured workers and of the
// background sessions.

import { realpath, stat } from 'fs/promises'
import { isDaemonServiceRecalled } from '../cli/fleetGate.js'
import {
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { initializeGrowthBook } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import {
  getProcessStartTimeAsync,
  isSameProcessAsync,
} from '../utils/genericProcessUtils.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import {
  getRelaunchCommand,
  isRunningFromVersionsDir,
} from '../utils/relaunchCommand.js'
import { sleep } from '../utils/sleep.js'
import { createAuthManager } from './authManager.js'
import { sendControlRequest } from './link.js'
import { startBgSupervisor } from './bgSupervisor.js'
import { DAEMON_PROTOCOL_VERSION, type LeaseClient } from './protocol.js'
import { watchDaemonConfig } from './daemonConfig.js'
import {
  isClaudeDaemonProcess,
  readDaemonLock,
  readLiveDaemonLock,
  removeDaemonLock,
  takeOverDaemonLock,
  tryCreateDaemonLock,
} from './daemonLock.js'
import { openDaemonLog } from './daemonLog.js'
import {
  type ConfiguredWorkers,
  startConfiguredWorkers,
} from './daemonWorkers.js'
import { getServiceExecutablePath, uninstallService } from './launchd.js'
import { WORKER_KINDS } from './workerRegistry.js'

/** How `claude daemon` was started; `transient` is on demand, by a client. */
export type DaemonOrigin = 'service' | 'transient' | 'foreground'

export type SupervisorOptions = {
  jsonPath: string
  logPath: string
  origin: DaemonOrigin
  spawnedBy?: LeaseClient
  signal: AbortSignal
  watch?: typeof watchDaemonConfig
  createAuth?: typeof createAuthManager
  staleCheckIntervalMs?: number
  idleGraceMs?: number
}

/** What the binary at `path` resolves to, or null when it is gone. */
async function statBinary(
  path: string,
): Promise<{ target: string; mtimeMs: number } | null> {
  try {
    const target = await realpath(path)
    const info = await stat(target)
    return { target, mtimeMs: info.mtimeMs }
  } catch (error) {
    if (isENOENT(error)) return null
    throw error
  }
}

const STALE_CHECK_INTERVAL_MS = 60000

/** Grace period without clients before the supervisor exits. */
const IDLE_GRACE_MS = 5000

function binaryChanged(
  before: { target: string; mtimeMs: number },
  after: { target: string; mtimeMs: number },
): boolean {
  if (before.target !== after.target) return true
  return !isRunningFromVersionsDir() && before.mtimeMs !== after.mtimeMs
}

/**
 * Run until aborted, idle without clients, asked to shut down or yield over the
 * control socket, recalled as a service, or the binary changed or was deleted.
 * The result says whether an upgrade was seen and the code to exit with.
 */
export async function runSupervisor(
  options: SupervisorOptions,
): Promise<{ upgradeDetected: boolean; exitCode: number }> {
  const {
    jsonPath,
    logPath,
    origin,
    spawnedBy,
    signal,
    watch = watchDaemonConfig,
    createAuth = createAuthManager,
    staleCheckIntervalMs = STALE_CHECK_INTERVAL_MS,
    idleGraceMs = IDLE_GRACE_MS,
  } = options
  const log = await openDaemonLog(logPath)
  log.write(
    'supervisor',
    `─── daemon start ─── version=${MACRO.VERSION} pid=${process.pid} origin=${origin}`,
  )
  void initializeGrowthBook()
  let running = await readLiveDaemonLock()
  let askedToYield = false
  // A service or foreground start takes over from a transient daemon
  if (running && running.origin === 'transient' && origin !== 'transient') {
    askedToYield = true
    log.write(
      'supervisor',
      `transient daemon running (pid=${running.pid}, origin=transient) — asking it to yield to origin=${origin}`,
    )
    const response = await sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'yield',
    })
    if (response.ok && response.op === 'yield' && response.yielding) {
      const deadline = Date.now() + 5000
      while (running && Date.now() < deadline) {
        await sleep(100)
        running = await readLiveDaemonLock()
      }
      logEvent('tengu_daemon_yield_takeover', {
        ok: !running,
        new_origin:
          origin as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (running) {
        log.write(
          'supervisor',
          'yield acked but lock still held after 5s — refusing to start',
        )
      }
    } else {
      log.write(
        'supervisor',
        response.ok
          ? 'existing daemon refused to yield (it reports origin!=transient)'
          : `existing daemon unreachable on control socket (${(response as { error: string }).error}); not taking over`,
      )
    }
  }
  if (running) {
    const reason = askedToYield
      ? `origin=${running.origin ?? 'unknown'}; asked it to yield but the handover failed (see above)`
      : origin === 'transient'
        ? `origin=${running.origin ?? 'unknown'}; an on-demand daemon never displaces a running one`
        : `origin=${running.origin ?? 'unknown'}; only a transient daemon can be displaced`
    const hint =
      getPlatform() === 'windows'
        ? `Stop it with \`taskkill /PID ${running.pid}\`, then retry.`
        : 'Run `claude daemon stop` to stop it, then retry.'
    log.write(
      'supervisor',
      `another daemon is already running (pid=${running.pid}, version=${running.version}, ${reason}). ${hint}`,
    )
    if (askedToYield) {
      logFeatureSad('daemon_start', 'daemon_start_yield_failed')
    } else {
      logFeatureOk('daemon_start')
    }
    await log.close()
    return { upgradeDetected: false, exitCode: 1 }
  }
  const lock = {
    pid: process.pid,
    version: MACRO.VERSION,
    jsonPath,
    logPath,
    startedAt: Date.now(),
    origin,
    spawnedBy,
    procStart: await getProcessStartTimeAsync(process.pid),
  }
  let locked = await tryCreateDaemonLock(lock)
  if (!locked) {
    const holder = await readDaemonLock()
    if (holder) {
      let holderIsDaemon = false
      try {
        process.kill(holder.pid, 0)
        holderIsDaemon =
          (await isClaudeDaemonProcess(holder.pid)) &&
          (await isSameProcessAsync(holder.pid, holder.procStart))
      } catch (error) {
        if (getErrnoCode(error) !== 'ESRCH') holderIsDaemon = true
      }
      if (holderIsDaemon) {
        log.write(
          'supervisor',
          `another daemon won the lock race (pid=${holder.pid}) — exiting`,
        )
        logFeatureOk('daemon_start')
        await log.close()
        return { upgradeDetected: false, exitCode: 1 }
      }
      locked = await takeOverDaemonLock(lock)
    } else {
      locked = await takeOverDaemonLock(lock)
    }
    if (!locked) {
      log.write('supervisor', 'another daemon won the lock race — exiting')
      logFeatureOk('daemon_start')
      await log.close()
      return { upgradeDetected: false, exitCode: 1 }
    }
  }

  const invocation = getRelaunchCommand({ pinToCurrentBinary: true })
  // A native install is upgraded by repointing the launcher a service starts,
  // anything else by replacing the script or executable that runs
  const binaryPath = isRunningFromVersionsDir()
    ? getServiceExecutablePath()
    : (invocation.prefixArgs[0] ?? invocation.cmd)
  const startBinary = await statBinary(binaryPath).catch(error => {
    logError(error)
    return null
  })
  let configured: ConfiguredWorkers | null = null
  const auth = createAuth(
    signal,
    message => log.write('supervisor', message),
    () => configured?.hasOAuthConsumer() ?? false,
  )
  let upgradeDetected = false
  let shutdownRequested = false
  let recalled = false
  let yielded = false
  let finish: (() => void) | null = null
  const yieldDaemon = () => {
    if (origin !== 'transient') return false
    if (!yielded) {
      yielded = true
      log.write(
        'supervisor',
        'yielding to a foreground/service daemon — bg workers will be re-adopted',
      )
      logEvent('tengu_daemon_yield', {})
      finish?.()
    }
    return true
  }
  const checkBinary = async () => {
    if (upgradeDetected || !startBinary) return upgradeDetected
    let current: Awaited<ReturnType<typeof statBinary>>
    try {
      current = await statBinary(binaryPath)
    } catch (error) {
      logError(error)
      return false
    }
    if (signal.aborted || recalled) return false
    // A binary that is gone counts as upgraded too
    if (current !== null && !binaryChanged(startBinary, current)) return false
    upgradeDetected = true
    if (current === null) {
      log.write(
        'supervisor',
        `binary at ${binaryPath} was deleted (was ${startBinary.target}) — exiting for upgrade`,
      )
    } else {
      const change =
        startBinary.target === current.target
          ? 'mtime changed'
          : `${startBinary.target} → ${current.target}`
      log.write(
        'supervisor',
        `binary at ${binaryPath} changed (${change}) — self-restarting for upgrade`,
      )
    }
    finish?.()
    return true
  }
  const background: {
    manager: Awaited<ReturnType<typeof startBgSupervisor>> | null
  } = { manager: null }
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let idleExit = false
  const clientCount = () =>
    (background.manager?.leaseCount() ?? 0) +
    (background.manager?.liveHandleCount() ?? 0)
  const updateIdleTimer = () => {
    // Only a daemon started on demand exits when it has no clients
    if (origin !== 'transient') return
    if (
      idleExit ||
      upgradeDetected ||
      shutdownRequested ||
      yielded ||
      signal.aborted
    ) {
      return
    }
    if (clientCount() > 0) {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      return
    }
    if (idleTimer) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (signal.aborted || upgradeDetected || clientCount() > 0) return
      idleExit = true
      const workerCount = configured?.workerCount() ?? 0
      log.write(
        'supervisor',
        `idle ${Math.round(idleGraceMs / 1000)}s with no clients — exiting` +
          (workerCount > 0
            ? ` (stopping ${workerCount} configured workers)`
            : ''),
      )
      logEvent('tengu_daemon_idle_exit', {
        grace_ms: idleGraceMs,
        cfg_workers: workerCount,
      })
      finish?.()
    }, idleGraceMs)
    idleTimer.unref()
  }
  // Background sessions start once auth is ready
  void auth.ready
    .then(() =>
      startBgSupervisor(message => log.write('bg', message), {
        // Only a daemon run as a service passes its credentials on
        getAuthSnapshot:
          origin === 'service' ? () => auth.getAuthSnapshot() : undefined,
        onNudge: checkBinary,
        onShutdown: () => {
          shutdownRequested = true
          log.write('supervisor', 'shutdown requested via control socket')
          finish?.()
        },
        onYield: yieldDaemon,
        onKeepAliveChange: updateIdleTimer,
      }),
    )
    .then(manager => {
      if (signal.aborted) return void manager.close()
      background.manager = manager
      updateIdleTimer()
    })
    .catch(logError)

  configured = await startConfiguredWorkers({
    jsonPath,
    invocation,
    logger: log,
    authManager: auth,
    watch,
  })
  const workerCount = configured.workerCount()
  log.write('supervisor', `workers=${workerCount}`)
  if (workerCount > 0) {
    log.write(
      'supervisor',
      'daemon.json has configured workers but they do not pin the supervisor — they stop when the last client lease and bg job are gone',
    )
  }
  logEvent('tengu_daemon_start', {
    worker_kinds: Object.keys(WORKER_KINDS).length,
    worker_count: workerCount,
    origin:
      origin as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logFeatureOk('daemon_start')
  updateIdleTimer()

  await new Promise<void>(resolve => {
    finish = resolve
    if (
      signal.aborted ||
      upgradeDetected ||
      idleExit ||
      shutdownRequested ||
      yielded
    ) {
      return void resolve()
    }
    signal.addEventListener('abort', () => resolve(), { once: true })
    if (!startBinary) {
      log.write(
        'supervisor',
        `binary identity unresolvable at ${binaryPath}; upgrade polling disabled`,
      )
      return
    }
    const poll = setInterval(() => {
      if (signal.aborted || upgradeDetected || recalled) {
        return clearInterval(poll)
      }
      void checkBinary()
      if (origin === 'service' && isDaemonServiceRecalled()) {
        recalled = true
        log.write(
          'supervisor',
          'service recall flag set — draining workers and uninstalling service',
        )
        finish?.()
      }
    }, staleCheckIntervalMs)
    poll.unref()
  })
  finish = null
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (upgradeDetected) logEvent('tengu_daemon_self_restart_on_upgrade', {})
  if (recalled) logEvent('tengu_copper_lantern', {})
  log.write('supervisor', 'shutting down')
  configured.disposeWatcher()
  await configured.drainReloads()
  let released = false
  // Remove the lock only while it is still ours
  const releaseLock = async () => {
    if (released) return
    released = true
    const holder = await readDaemonLock()
    if (
      holder &&
      holder.pid === lock.pid &&
      holder.startedAt === lock.startedAt
    ) {
      await removeDaemonLock()
    }
  }
  // Yielding closes the session manager first; the sessions keep running for
  // the daemon taking over
  if (yielded) {
    await background.manager?.close()
    background.manager = null
  }
  // An idle exit, a recall and a yield release the lock before stopping; only a
  // recall stops the sessions
  if (idleExit || recalled || yielded) {
    await releaseLock()
    if (recalled) background.manager?.killAll('SIGTERM')
  }
  await Promise.all([background.manager?.close(), configured.stop()])
  await releaseLock()
  if (recalled) await uninstallService()
  await log.close()
  auth.dispose()
  return { upgradeDetected, exitCode: 0 }
}
