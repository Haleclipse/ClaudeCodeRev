// `claude daemon run`: the supervisor of the configured workers and of the
// background sessions.

/* eslint-disable custom-rules/no-process-exit */

import { realpath, stat } from 'fs/promises'
import { isDaemonWorkerRegistryEnabled } from '../cli/fleetGate.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { isInBundledMode } from '../utils/bundledMode.js'
import { getErrnoCode } from '../utils/errors.js'
import {
  getProcessStartTime,
  isSameProcessStart,
} from '../utils/genericProcessUtils.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import { createAuthManager } from './authManager.js'
import { startBgSupervisor } from './bgSupervisor.js'
import {
  diffDaemonConfig,
  emptyDaemonConfig,
  readDaemonConfig,
  watchDaemonConfig,
} from './daemonConfig.js'
import {
  isClaudeDaemonProcess,
  readDaemonLock,
  readLiveDaemonLock,
  removeDaemonLock,
  takeOverDaemonLock,
  tryCreateDaemonLock,
} from './daemonLock.js'
import { openDaemonLog } from './daemonLog.js'
import { getServiceExecutablePath } from './launchd.js'
import { removeDaemonStatus, writeDaemonStatus } from './statusFile.js'
import { DaemonWorker, SPAWN_STAGGER_MS } from './workerProcess.js'
import { WORKER_KINDS, type WorkerKind } from './workerRegistry.js'

/** How `claude daemon` was started. */
export type DaemonOrigin = 'service' | 'cli' | 'auto' | 'foreground'

export type SupervisorOptions = {
  jsonPath: string
  logPath: string
  origin: DaemonOrigin
  signal: AbortSignal
  watch?: typeof watchDaemonConfig
  createAuth?: typeof createAuthManager
  staleCheckIntervalMs?: number
  idleGraceMs?: number
}

/** The program workers are spawned with. */
function resolveSelfPath(): string {
  return isInBundledMode() ? process.execPath : process.argv[1]!
}

/** What the binary at `path` resolves to, or null. */
async function statBinary(
  path: string,
): Promise<{ target: string; mtimeMs: number } | null> {
  try {
    const target = await realpath(path)
    const info = await stat(target)
    return { target, mtimeMs: info.mtimeMs }
  } catch {
    return null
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
  return !isInBundledMode() && before.mtimeMs !== after.mtimeMs
}

/** Configured workers other than the heartbeat need the worker registry. */
function isSpawnedWorkerKind(kind: WorkerKind): boolean {
  return kind === 'heartbeat' || isDaemonWorkerRegistryEnabled()
}

function countConfiguredWorkers(config: Record<string, any>): number {
  let count = 0
  for (const kind of Object.keys(WORKER_KINDS)) {
    count += (config[kind] ?? []).length
  }
  return count
}

/**
 * Run until aborted, idle without clients, or the binary changed; the result
 * says whether an upgrade was seen.
 */
export async function runSupervisor(
  options: SupervisorOptions,
): Promise<{ upgradeDetected: boolean }> {
  const {
    jsonPath,
    logPath,
    origin,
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
  const running = await readLiveDaemonLock()
  if (running) {
    const hint =
      getPlatform() === 'windows'
        ? `Stop it with \`taskkill /PID ${running.pid}\`, then retry.`
        : 'Run `claude daemon stop` to stop it, then retry.'
    log.write(
      'supervisor',
      `another daemon is already running (pid=${running.pid}, version=${running.version}). ${hint}`,
    )
    await log.close()
    process.exit(1)
  }
  const lock = {
    pid: process.pid,
    version: MACRO.VERSION,
    jsonPath,
    logPath,
    startedAt: Date.now(),
    origin,
    procStart: await getProcessStartTime(process.pid),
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
          (await isSameProcessStart(holder.pid, holder.procStart))
      } catch (error) {
        if (getErrnoCode(error) !== 'ESRCH') holderIsDaemon = true
      }
      if (holderIsDaemon) {
        log.write(
          'supervisor',
          `another daemon won the lock race (pid=${holder.pid}) — exiting`,
        )
        await log.close()
        process.exit(1)
      }
      locked = await takeOverDaemonLock(lock)
    } else {
      locked = await takeOverDaemonLock(lock)
    }
    if (!locked) {
      log.write('supervisor', 'another daemon won the lock race — exiting')
      await log.close()
      process.exit(1)
    }
  }

  const workerExecPath = resolveSelfPath()
  const binaryPath = getServiceExecutablePath()
  const startBinary = await statBinary(binaryPath)
  const workers = new Map<string, DaemonWorker>()
  const auth = createAuth(
    signal,
    message => log.write('supervisor', message),
    () => {
      for (const worker of workers.values()) {
        if (WORKER_KINDS[worker.kind as WorkerKind].needsOAuth) return true
      }
      return false
    },
  )
  let config = emptyDaemonConfig()
  let upgradeDetected = false
  let finish: (() => void) | null = null
  const checkBinary = async () => {
    if (upgradeDetected || !startBinary) return upgradeDetected
    const current = await statBinary(binaryPath)
    if (signal.aborted || !current || !binaryChanged(startBinary, current)) {
      return false
    }
    upgradeDetected = true
    log.write(
      'supervisor',
      `binary at ${binaryPath} changed (${startBinary.target} → ${current.target}) — self-restarting for upgrade`,
    )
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
    // Started by a service manager: stays up without clients
    if (origin === 'service') return
    if (idleExit || upgradeDetected || signal.aborted) return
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
      const handles = background.manager?.liveHandleCount() ?? 0
      const configured = countConfiguredWorkers(config)
      log.write(
        'supervisor',
        `idle ${Math.round(idleGraceMs / 1000)}s with no clients — exiting` +
          (handles + configured > 0
            ? ` (terminating ${handles} bg + ${configured} configured workers)`
            : ''),
      )
      logEvent('tengu_daemon_idle_exit', {
        grace_ms: idleGraceMs,
        bg_handles: handles,
        cfg_workers: configured,
      })
      finish?.()
    }, idleGraceMs)
    idleTimer.unref()
  }
  // Background sessions start once auth is ready
  void auth.ready
    .then(() =>
      startBgSupervisor(message => log.write('bg', message), {
        getAuthSnapshot: () => auth.getAuthSnapshot(),
        onNudge: checkBinary,
        onKeepAliveChange: updateIdleTimer,
      }),
    )
    .then(manager => {
      if (signal.aborted) return void manager.close()
      background.manager = manager
      updateIdleTimer()
    })
    .catch(logError)

  function publishStatus() {
    const status: Record<string, { pid: number; startedAt: number }> = {}
    for (const [id, worker] of workers) {
      const current = worker.status
      if (current) status[id] = current
    }
    void writeDaemonStatus(status)
  }

  const loaded = await readDaemonConfig(jsonPath)
  if (loaded.ok) {
    config = loaded.config
    for (const key of loaded.unknownKeys) {
      log.write('supervisor', `unknown config key '${key}' — upgrade claude?`)
    }
  } else {
    log.write('supervisor', `config load failed: ${(loaded as { error: string }).error} — idling`)
  }
  await auth.ready
  let spawnIndex = 0
  for (const kind of Object.keys(WORKER_KINDS) as WorkerKind[]) {
    if (!isSpawnedWorkerKind(kind)) continue
    const entries = config[kind] ?? []
    for (let i = 0; i < entries.length; i++) {
      const id = `${kind}:${i}`
      const worker = new DaemonWorker(
        id,
        kind,
        entries[i],
        workerExecPath,
        log,
        auth,
        publishStatus,
      )
      workers.set(id, worker)
      worker.start(spawnIndex++ * SPAWN_STAGGER_MS)
      log.write('supervisor', `spawned ${id}`)
    }
  }
  publishStatus()
  const workerCount = countConfiguredWorkers(config)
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
  updateIdleTimer()

  const reload = async () => {
    const next = await readDaemonConfig(jsonPath)
    if (!next.ok) {
      log.write(
        'supervisor',
        `config reload failed: ${(next as { error: string }).error} — keeping last-good config`,
      )
      return
    }
    for (const key of next.unknownKeys) {
      log.write('supervisor', `unknown config key '${key}' — upgrade claude?`)
    }
    const diff = diffDaemonConfig(config, next.config)
    config = next.config
    for (const id of diff.stop) {
      const worker = workers.get(id)
      if (worker) {
        await worker.stop()
        workers.delete(id)
        log.write('supervisor', `stopped ${id}`)
      }
    }
    for (const { id, config: entry } of diff.restart) {
      const worker = workers.get(id)
      if (worker) {
        await worker.stop()
        worker.updateConfig(entry)
        worker.start()
        log.write('supervisor', `restarted ${id}`)
      }
    }
    let startIndex = 0
    for (const { id, kind, config: entry } of diff.start) {
      if (!isSpawnedWorkerKind(kind)) continue
      const worker = new DaemonWorker(
        id,
        kind,
        entry,
        workerExecPath,
        log,
        auth,
        publishStatus,
      )
      workers.set(id, worker)
      worker.start(startIndex++ * SPAWN_STAGGER_MS)
      log.write('supervisor', `spawned ${id}`)
    }
    if (diff.stop.length + diff.start.length + diff.restart.length > 0) {
      log.write(
        'supervisor',
        `reload: stopped=${diff.stop.length} started=${diff.start.length} restarted=${diff.restart.length}`,
      )
      logEvent('tengu_daemon_config_reload', {
        stopped: diff.stop.length,
        started: diff.start.length,
        restarted: diff.restart.length,
      })
    }
  }
  // Reloads run one at a time
  let reloads = Promise.resolve()
  const unwatch = watch(jsonPath, () => {
    reloads = reloads.then(reload).catch(error => logError(error))
  })

  await new Promise<void>(resolve => {
    finish = resolve
    if (signal.aborted || upgradeDetected || idleExit) return void resolve()
    signal.addEventListener('abort', () => resolve(), { once: true })
    if (!startBinary) {
      log.write(
        'supervisor',
        `binary identity unresolvable at ${binaryPath}; upgrade polling disabled`,
      )
      return
    }
    const poll = setInterval(() => {
      if (signal.aborted || upgradeDetected) return clearInterval(poll)
      void checkBinary()
    }, staleCheckIntervalMs)
    poll.unref()
  })
  finish = null
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (upgradeDetected) logEvent('tengu_daemon_self_restart_on_upgrade', {})
  log.write('supervisor', 'shutting down')
  unwatch()
  await reloads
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
  // Only an idle exit releases the lock first and then stops the sessions;
  // after an abort or an upgrade restart they keep running for the next
  // supervisor
  if (idleExit) {
    await releaseLock()
    background.manager?.killAll('SIGTERM')
  }
  await background.manager?.close()
  await Promise.all(Array.from(workers.values()).map(worker => worker.stop()))
  await removeDaemonStatus()
  await releaseLock()
  await log.close()
  auth.dispose()
  return { upgradeDetected }
}
