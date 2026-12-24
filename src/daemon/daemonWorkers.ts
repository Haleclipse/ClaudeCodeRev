// The configured workers of daemon.json: started once auth is ready, then
// stopped, restarted and added as the file changes.

import { isDaemonWorkerRegistryEnabled } from '../cli/fleetGate.js'
import { logEvent } from '../services/analytics/index.js'
import { logError } from '../utils/log.js'
import type { getRelaunchCommand } from '../utils/relaunchCommand.js'
import type { AuthManager } from './authManager.js'
import {
  diffDaemonConfig,
  emptyDaemonConfig,
  readDaemonConfig,
  watchDaemonConfig,
} from './daemonConfig.js'
import type { DaemonLog } from './daemonLog.js'
import { removeDaemonStatus, writeDaemonStatus } from './statusFile.js'
import { DaemonWorker, SPAWN_STAGGER_MS } from './workerProcess.js'
import { WORKER_KINDS, type WorkerKind } from './workerRegistry.js'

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

export type ConfiguredWorkers = Awaited<
  ReturnType<typeof startConfiguredWorkers>
>

export async function startConfiguredWorkers(options: {
  jsonPath: string
  invocation: ReturnType<typeof getRelaunchCommand>
  logger: DaemonLog
  authManager: AuthManager
  watch?: typeof watchDaemonConfig
}) {
  const {
    jsonPath,
    invocation,
    logger,
    authManager,
    watch = watchDaemonConfig,
  } = options
  const workers = new Map<string, DaemonWorker>()
  let config = emptyDaemonConfig()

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
      logger.write('supervisor', `unknown config key '${key}' — upgrade claude?`)
    }
  } else {
    logger.write(
      'supervisor',
      `config load failed: ${(loaded as { error: string }).error} — idling`,
    )
  }
  await authManager.ready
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
        invocation,
        logger,
        authManager,
        publishStatus,
      )
      workers.set(id, worker)
      worker.start(spawnIndex++ * SPAWN_STAGGER_MS)
      logger.write('supervisor', `spawned ${id}`)
    }
  }
  publishStatus()

  const reload = async () => {
    const next = await readDaemonConfig(jsonPath)
    if (!next.ok) {
      logger.write(
        'supervisor',
        `config reload failed: ${(next as { error: string }).error} — keeping last-good config`,
      )
      return
    }
    for (const key of next.unknownKeys) {
      logger.write('supervisor', `unknown config key '${key}' — upgrade claude?`)
    }
    const diff = diffDaemonConfig(config, next.config)
    config = next.config
    for (const id of diff.stop) {
      const worker = workers.get(id)
      if (worker) {
        await worker.stop()
        workers.delete(id)
        logger.write('supervisor', `stopped ${id}`)
      }
    }
    for (const { id, config: entry } of diff.restart) {
      const worker = workers.get(id)
      if (worker) {
        await worker.stop()
        worker.updateConfig(entry)
        worker.start()
        logger.write('supervisor', `restarted ${id}`)
      }
    }
    let startIndex = 0
    for (const { id, kind, config: entry } of diff.start) {
      if (!isSpawnedWorkerKind(kind)) continue
      const worker = new DaemonWorker(
        id,
        kind,
        entry,
        invocation,
        logger,
        authManager,
        publishStatus,
      )
      workers.set(id, worker)
      worker.start(startIndex++ * SPAWN_STAGGER_MS)
      logger.write('supervisor', `spawned ${id}`)
    }
    if (diff.stop.length + diff.start.length + diff.restart.length > 0) {
      logger.write(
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
  let disposed = false
  function disposeWatcher() {
    if (disposed) return
    disposed = true
    unwatch()
  }
  return {
    workerCount: () => countConfiguredWorkers(config),
    hasOAuthConsumer: () => {
      for (const worker of workers.values()) {
        if (WORKER_KINDS[worker.kind as WorkerKind].needsOAuth) return true
      }
      return false
    },
    disposeWatcher,
    drainReloads: () => reloads,
    stop: async () => {
      disposeWatcher()
      await reloads
      await Promise.all(Array.from(workers.values()).map(worker => worker.stop()))
      await removeDaemonStatus()
    },
  }
}
