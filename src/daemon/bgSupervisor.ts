// Supervision of the background sessions: dispatches and the spare host kept
// for the next one, adoption of the previous supervisor's workers, and the job
// state of ended sessions.

import { mkdir, readdir, readFile, rm, unlink } from 'fs/promises'
import { freemem } from 'os'
import { join } from 'path'
import {
  getJobDir,
  isSettledJob,
  type JobState,
  readJobState,
  settleJob,
  writeJobState,
} from '../jobs/state.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
  withFeatureHealth,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getErrnoCode } from '../utils/errors.js'
import {
  getProcessStartTime,
  isProcessRunning,
  sigtermWithEscalation,
} from '../utils/genericProcessUtils.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import type { AuthSnapshot } from './authManager.js'
import {
  BgWorker,
  createPtySpawner,
  type PtySpawner,
  type SettledOutcome,
} from './bgWorker.js'
import { startControlServer } from './controlServer.js'
import { startDispatchWatcher } from './dispatch.js'
import { getLowMemoryThreshold } from './lowMemory.js'
import {
  ensureDaemonConfigDir,
  ensureDaemonRuntimeDir,
  getDaemonAuthSnapshotPath,
  getDaemonPtyDir,
  getDaemonPtySockPath,
  getDaemonRuntimeDir,
  getDaemonRvDir,
  getPtyErrorPath,
  getPtyPidDir,
  getPtyPidPath,
  removeStaleDaemonRuntimeDirs,
} from './paths.js'
import type { Dispatch } from './protocol.js'
import { canConnectSocket, sendPtyKill } from './reap.js'
import { readRoster, updateRoster } from './roster.js'
import {
  claimSpare,
  reapOrphanSpares,
  type SpareHost,
  spawnSpare,
} from './spare.js'

/** How long a settled worker stays before it is retired. */
const RETIRE_GRACE_MS = 3600000,
  // The same while free memory is low
  LOW_MEMORY_RETIRE_GRACE_MS = 60000,
  // How often the workers are swept
  RETIRE_SWEEP_INTERVAL_MS = 60000

export type BgSupervisorOptions = {
  spawnPty?: PtySpawner
  getAuthSnapshot?: () => AuthSnapshot | undefined
  onNudge?: () => Promise<boolean>
  /** Runs for a shutdown request on the control socket. */
  onShutdown?: () => void
  /** Whether the daemon gives way to another one that asks it to. */
  onYield?: () => boolean
  /** Runs when the number of leases or live sessions may have changed. */
  onKeepAliveChange?: () => void
}

/**
 * Open the control socket, adopt the workers in the roster and start taking
 * dispatches from the socket and from the dispatch directory.
 */
export async function startBgSupervisor(
  log: (message: string) => void,
  options: BgSupervisorOptions = {},
) {
  return withFeatureHealth('daemon_bg_manager_start', async () => {
    const workers = new Map<string, BgWorker>()
    // Records and files being written or removed for ended sessions
    const pendingWrites = new Set<Promise<unknown>>()
    const spawnPty = options.spawnPty ?? createPtySpawner()
    const onKeepAliveChange = options.onKeepAliveChange ?? (() => {})
    let closed = false
    let adopted = false
    // A host already running, ready to take the next dispatch
    let spare: SpareHost | null = null
    let spareStarting = false
    // Spares are warmed once there is work: a dispatch, a lease or an adopted
    // worker
    let spareWanted = false
    // A spare runs under a PTY host of its own, not under a given spawner
    const sparesAllowed = options.spawnPty === undefined
    const prepareSpare = () => {
      // With the flag off, a host already running goes too
      if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_bg_spare_enable', true)) {
        if (spare) {
          spare.dispose()
          spare = null
        }
        return
      }
      const threshold = getLowMemoryThreshold()
      if (threshold > 0 && freemem() < threshold) {
        if (spare) {
          spare.dispose()
          spare = null
        }
        return
      }
      if (
        !spareWanted ||
        spare ||
        spareStarting ||
        closed ||
        !adopted ||
        !spawnPty ||
        !sparesAllowed ||
        getPlatform() === 'windows'
      ) {
        return
      }
      spareStarting = true
      let started: SpareHost | null = null
      let exitedEarly = false
      spawnSpare({
        log,
        onExit: () => {
          if (started === null) {
            exitedEarly = true
            return
          }
          if (spare === started) {
            spare = null
            // One that exits within 2s of its start is not replaced
            if (Date.now() - started.startedAt >= 2000) prepareSpare()
          }
        },
      })
        .then(host => {
          started = host
          if (!host || closed || exitedEarly) {
            host?.dispose()
            return
          }
          spare = host
          logEvent('tengu_bg_spare_spawn', {})
        })
        .catch(error => logError(error))
        .finally(() => {
          spareStarting = false
        })
    }
    const dispatch = (
      entry: Dispatch,
      retries = 0,
      afterUpgrade?: boolean,
    ) => {
      if (closed) return
      spareWanted = true
      const existing = workers.get(entry.short)
      if (existing) {
        // Wait while the previous session of this id is finishing
        if (
          (existing.isKilling ||
            existing.isRetiring ||
            existing.record.outcome) &&
          retries < 30
        ) {
          if (retries === 15 && (existing.isKilling || existing.isRetiring)) {
            logEvent('tengu_bg_dispatch_sigkill_escalate', {})
            existing.kill('SIGKILL')
          }
          setTimeout(dispatch, 100, entry, retries + 1, afterUpgrade)
          return
        }
        // Still finishing after the waits, or a session that is still live
        const stillSettling =
          existing.isKilling || existing.isRetiring || existing.record.outcome
        log(
          stillSettling
            ? `bg: dispatch ${entry.short} dropped — retry budget exhausted (handle still settling)`
            : `bg: dup dispatch ${entry.short} dropped (existing handle still live)`,
        )
        if (stillSettling) {
          logFeatureBad('daemon_bg_session_create', 'dup_retry_exhausted')
        } else {
          logFeatureOk('daemon_bg_session_create')
        }
        return
      }
      const freeMemory = freemem()
      const threshold = getLowMemoryThreshold()
      if (threshold > 0 && freeMemory < threshold && workers.size > 0) {
        const freeMb = Math.round(freeMemory / 1024 / 1024)
        log(
          `bg: low memory (${freeMb}MB free) — retiring settled workers before spawning ${entry.short}`,
        )
        logEvent('tengu_bg_dispatch_low_mem', {
          free_mb: freeMb,
          handles: workers.size,
        })
        for (const worker of workers.values()) {
          worker
            .retireIfSettled(LOW_MEMORY_RETIRE_GRACE_MS)
            .catch(error => logError(error))
        }
      }
      // A spare dispatch only warms a session up
      if (
        entry.source === 'spare' &&
        threshold > 0 &&
        freeMemory < threshold
      ) {
        log(`bg: low memory — skipping spare dispatch ${entry.short}`)
        return
      }
      // A restart for an upgrade is not handed to the spare, nor is an exec job
      if (
        spare &&
        !afterUpgrade &&
        entry.launch.mode !== 'exec' &&
        spare.cliVersion === MACRO.VERSION &&
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_bg_spare_enable', true)
      ) {
        const claimed = spare
        spare = null
        try {
          const worker = claimSpare(
            entry,
            claimed,
            spawnPty,
            options.getAuthSnapshot,
          )
          workers.set(entry.short, worker)
          watchWorker(workers, worker, onKeepAliveChange, pendingWrites, log)
          onKeepAliveChange()
          logEvent('tengu_bg_spare_claim', {
            age_ms: Date.now() - claimed.startedAt,
          })
          log(`bg claimed-spare ${entry.short} (${entry.source})`)
          logFeatureOk('daemon_bg_session_create')
          prepareSpare()
          return
        } catch (error) {
          const code = getErrnoCode(error)
          const reason =
            code === 'ENOENT'
              ? 'enoent'
              : code === 'ECONNREFUSED'
                ? 'econnrefused'
                : error instanceof Error
                  ? 'error'
                  : 'unknown'
          logEvent('tengu_bg_spare_claim_fail', {
            reason:
              reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          claimed.dispose()
        }
      }
      const worker = BgWorker.spawn(
        entry,
        spawnPty,
        options.getAuthSnapshot,
        afterUpgrade ? { afterUpgrade } : undefined,
      )
      workers.set(entry.short, worker)
      watchWorker(workers, worker, onKeepAliveChange, pendingWrites, log)
      onKeepAliveChange()
      prepareSpare()
      log(`bg spawned ${entry.short} (${entry.source})`)
      logFeatureOk('daemon_bg_session_create')
    }
    const killAll = (signal: NodeJS.Signals = 'SIGTERM') => {
      let count = 0
      for (const worker of workers.values()) {
        if (!worker.record.outcome) {
          worker.kill(signal)
          count++
        }
      }
      return count
    }
    await ensureDaemonRuntimeDir()
    await ensureDaemonConfigDir()
    const control = await startControlServer(
      workers,
      dispatch,
      options.onNudge ?? (async () => false),
      reapWorkers => {
        const reaped = reapWorkers ? killAll('SIGTERM') : 0
        options.onShutdown?.()
        return reaped
      },
      () => adopted,
      options.onYield ?? (() => false),
    )
    control.onLeaseChange.subscribe(onKeepAliveChange)
    control.onLeaseChange.subscribe(() => {
      if (control.leaseCount() > 0 && !spareWanted) {
        spareWanted = true
        prepareSpare()
      }
    })
    await Promise.all(
      getPlatform() === 'windows'
        ? [mkdir(getPtyPidDir(), { recursive: true }).catch(() => {})]
        : [
            mkdir(getDaemonRvDir(), { recursive: true, mode: 0o700 }).catch(
              () => {},
            ),
            mkdir(getDaemonPtyDir(), { recursive: true, mode: 0o700 }).catch(
              () => {},
            ),
          ],
    )
    removeStaleDaemonRuntimeDirs()
    const roster = await readRoster()
    let adoptedCount = 0
    let deadCount = 0
    let respawnedCount = 0
    await Promise.all(
      Object.entries(roster.workers).map(async ([short, entry]) => {
        let worker: BgWorker | null
        try {
          worker = await BgWorker.adopt(
            short,
            entry,
            spawnPty,
            options.getAuthSnapshot,
          )
        } catch (error) {
          // Its PTY host is then reaped as one without a worker
          logError(error)
          deadCount++
          return
        }
        // Without a recorded start time a PTY socket that answers is enough: read
        // the start time and try again, else track the worker by the socket
        if (
          !worker &&
          entry.procStart === undefined &&
          entry.ptySock &&
          (await canConnectSocket(entry.ptySock))
        ) {
          entry.procStart = await getProcessStartTime(entry.pid)
          try {
            worker = await BgWorker.adopt(
              short,
              entry,
              spawnPty,
              options.getAuthSnapshot,
            )
          } catch (error) {
            logError(error)
            worker = null
          }
          worker ??= BgWorker.unverified(short, entry)
        }
        if (worker) {
          workers.set(short, worker)
          watchWorker(workers, worker, onKeepAliveChange, pendingWrites, log)
          adoptedCount++
        } else if (entry.pendingRespawn === 'upgrade') {
          respawnedCount++
          logEvent('tengu_bg_adopt_upgrade_respawn', {})
          dispatch(entry.dispatch, 0, true)
        } else {
          deadCount++
          void settleJob(
            short,
            'failed',
            'process gone while supervisor was down',
          )
          if (getPlatform() === 'windows') {
            void unlink(getPtyPidPath(short)).catch(() => {})
            void unlink(getPtyErrorPath(getDaemonPtySockPath(short))).catch(
              () => {},
            )
          } else {
            void unlink(getDaemonAuthSnapshotPath(short)).catch(() => {})
            void unlink(entry.rendezvousSock).catch(() => {})
            if (entry.ptySock) {
              void unlink(entry.ptySock).catch(() => {})
              void unlink(getPtyErrorPath(entry.ptySock)).catch(() => {})
              // The session may have left processes in its group
              try {
                process.kill(entry.pid, 0)
              } catch {
                sigtermWithEscalation([-entry.pid])
              }
            }
          }
        }
      }),
    )
    if (adoptedCount + deadCount + respawnedCount > 0) {
      log(
        `bg adopt: adopted=${adoptedCount} respawned=${respawnedCount} dead=${deadCount}`,
      )
      logEvent('tengu_bg_adopt', {
        adopted: adoptedCount,
        respawned: respawnedCount,
        dead: deadCount,
      })
      if (deadCount === 0) logFeatureOk('daemon_bg_adopt')
      else if (adoptedCount > 0 || respawnedCount > 0)
        logFeatureSad('daemon_bg_adopt', 'partial')
      else logFeatureBad('daemon_bg_adopt', 'all_workers_dead')
    }
    // PTY hosts can only be told apart from workers while the roster is readable
    if (!roster.parseFailed) void reapOrphanPtys(workers, log)
    if (!roster.parseFailed) await reapOrphanSpares(workers, log)
    await updateRoster(next => {
      next.workers = {}
      for (const [short, worker] of workers) {
        next.workers[short] = worker.rosterEntry()
      }
    }).catch(error => logError(error))
    const dispatchWatcher = await startDispatchWatcher(dispatch)
    adopted = true
    onKeepAliveChange()
    if (workers.size > 0) spareWanted = true
    prepareSpare()
    let lastTick = Date.now()
    const retireTimer = setInterval(
      (handles: Map<string, BgWorker>, replenishSpare: () => void) => {
        // A gap much longer than the interval means the machine slept or the
        // clock jumped: move the workers' grace clocks on instead of retiring
        const now = Date.now()
        const drift = now - lastTick - RETIRE_SWEEP_INTERVAL_MS
        lastTick = now
        if (drift > RETIRE_SWEEP_INTERVAL_MS) {
          for (const worker of handles.values()) {
            worker.shiftGraceClocksForward(drift)
          }
          replenishSpare()
          return
        }
        const threshold = getLowMemoryThreshold()
        const grace =
          threshold > 0 && freemem() < threshold
            ? LOW_MEMORY_RETIRE_GRACE_MS
            : RETIRE_GRACE_MS
        for (const worker of handles.values()) {
          worker.retireIfSettled(grace).catch(error => logError(error))
        }
        replenishSpare()
      },
      RETIRE_SWEEP_INTERVAL_MS,
      workers,
      prepareSpare,
    )
    retireTimer.unref()
    return {
      handles: workers,
      dispatch: (entry: Dispatch) => dispatch(entry),
      leaseCount: control.leaseCount,
      liveHandleCount: () => {
        let count = 0
        for (const worker of workers.values()) {
          if (!worker.record.outcome) count++
        }
        return count
      },
      pendingSettleWrites: () => pendingWrites.size,
      killAll,
      close: async () => {
        closed = true
        clearInterval(retireTimer)
        if (spare) {
          spare.dispose()
          spare = null
        }
        await Promise.all([
          dispatchWatcher.close().catch(() => {}),
          control.close().catch(() => {}),
        ])
        for (const worker of workers.values()) worker.stop()
        // Let the records of ended sessions land before the runtime dir goes
        await Promise.allSettled([...pendingWrites])
        if (
          workers.size === 0 &&
          !roster.parseFailed &&
          getPlatform() !== 'windows'
        ) {
          await rm(getDaemonRuntimeDir(), {
            recursive: true,
            force: true,
          }).catch(() => {})
        }
      },
    }
  })
}

/**
 * Keep the job state, the roster and the sockets in step with a worker. The
 * writes of an ended session stay in `pendingWrites` until they finish.
 */
function watchWorker(
  workers: Map<string, BgWorker>,
  worker: BgWorker,
  onChange: () => void,
  pendingWrites: Set<Promise<unknown>>,
  log: (message: string) => void,
): void {
  const track = (write: Promise<unknown>) => {
    pendingWrites.add(write)
    void write.finally(() => pendingWrites.delete(write))
  }
  worker.onSettle.subscribe((outcome: SettledOutcome) => {
    log(`bg settled ${worker.record.short} (${outcome})`)
    const jobDir = getJobDir(worker.record.short)
    const jobState =
      outcome === 'done'
        ? 'done'
        : outcome === 'killed'
          ? 'stopped'
          : 'failed'
    const detail = worker.record.detail
    if (worker.shouldDeleteJobDir) {
      track(
        rm(jobDir, { recursive: true, force: true }).catch(error =>
          logError(error),
        ),
      )
    } else {
      track(
        readJobState(jobDir)
          .then(current => {
            // A job waiting on the user stays blocked when its session ends
            // well (an exec job is recorded done). A settled state is kept,
            // except that a crash rewrites a failed one, and leaves a state
            // file behind for a job that had none
            if (
              current
                ? (isSettledJob(current) &&
                    !(outcome === 'crashed' && current.state === 'failed')) ||
                  (outcome === 'done' &&
                    current.state === 'blocked' &&
                    worker.dispatch.launch.mode !== 'exec')
                : outcome !== 'crashed'
            ) {
              return
            }
            const now = new Date().toISOString()
            const base: JobState = current ?? {
              state: 'working',
              detail: '',
              tempo: 'active',
              output: null,
              children: null,
              linkScanOffset: 0,
              template:
                worker.dispatch.launch.mode === 'exec'
                  ? 'exec'
                  : (worker.dispatch.agent ?? worker.dispatch.routine ?? 'bg'),
              routine: worker.dispatch.routine,
              respawnFlags: [...worker.dispatch.respawnFlags],
              intent: worker.record.intent,
              name: worker.record.name,
              sessionId: worker.record.sessionId,
              cwd: worker.record.cwd,
              worktreePath:
                worker.dispatch.worktree?.path ?? worker.record.worktreePath,
              createdAt: new Date(worker.dispatch.createdAt).toISOString(),
              updatedAt: now,
              firstTerminalAt: null,
              backend: 'daemon',
            }
            return writeJobState(jobDir, {
              ...base,
              state: jobState,
              detail:
                jobState === 'stopped'
                  ? 'stopped'
                  : (detail || base.detail).replace(/; respawning$/, ''),
              tempo: 'idle',
              inFlight: undefined,
              needs: undefined,
              block: undefined,
              updatedAt: now,
              firstTerminalAt: base.firstTerminalAt ?? now,
            })
          })
          .catch(error => logError(error)),
      )
    }
    track(
      updateRoster(roster => {
        delete roster.workers[worker.record.short]
      }).catch(error => logError(error)),
    )
    if (getPlatform() === 'windows') {
      track(unlink(getPtyPidPath(worker.record.short)).catch(() => {}))
      track(
        unlink(
          getPtyErrorPath(getDaemonPtySockPath(worker.record.short)),
        ).catch(() => {}),
      )
    } else {
      track(
        unlink(getDaemonAuthSnapshotPath(worker.record.short)).catch(() => {}),
      )
      const entry = worker.rosterEntry()
      track(unlink(entry.rendezvousSock).catch(() => {}))
      if (entry.ptySock) {
        track(unlink(entry.ptySock).catch(() => {}))
        track(unlink(getPtyErrorPath(entry.ptySock)).catch(() => {}))
      }
    }
    // A finished exec job stays listed for a while, so its output can still be
    // attached to
    if (worker.dispatch.launch.mode === 'exec' && outcome !== 'killed') {
      onChange()
      const timer = setTimeout(
        (
          handles: Map<string, BgWorker>,
          short: string,
          finished: BgWorker,
        ) => {
          if (handles.get(short) === finished) handles.delete(short)
        },
        300_000,
        workers,
        worker.record.short,
        worker,
      )
      timer.unref()
      return
    }
    workers.delete(worker.record.short)
    onChange()
  })
  worker.onState.subscribe(patch => {
    if (patch.pid) {
      updateRoster(roster => {
        roster.workers[worker.record.short] = worker.rosterEntry()
      }).catch(error => logError(error))
    }
    if (patch.state === 'crashed' || patch.state === 'resuming') {
      const state = patch.state
      const detail = worker.record.detail
      const tempo = state === 'crashed' ? 'idle' : 'active'
      const jobDir = getJobDir(worker.record.short)
      readJobState(jobDir)
        .then(current => {
          if (
            worker.record.outcome ||
            !current ||
            isSettledJob(current) ||
            current.state === 'blocked'
          ) {
            return
          }
          // A restart only takes back the state a crash left
          if (state === 'resuming' && current.state !== 'crashed') return
          return writeJobState(jobDir, {
            ...current,
            state,
            detail,
            tempo,
            inFlight: undefined,
            updatedAt: new Date().toISOString(),
          })
        })
        .catch(error => logError(error))
    }
  })
}

/**
 * Stop the PTY hosts that have no worker, found by their sockets (on Windows by
 * their pid files). Error files without a socket are removed. Their jobs are
 * marked failed, on Windows only once the kill is answered or the host process
 * has exited.
 */
async function reapOrphanPtys(
  workers: Map<string, BgWorker>,
  log: (message: string) => void,
): Promise<void> {
  const isWindows = getPlatform() === 'windows'
  const [hostDir, extension] = isWindows
    ? [getPtyPidDir(), '.pid']
    : [getDaemonPtyDir(), '.sock']
  const files = await readdir(hostDir).catch(() => [] as string[])
  const hosts = new Set(files.filter(file => file.endsWith(extension)))
  let reaped = 0
  for (const file of files) {
    if (!file.endsWith(extension)) {
      if (file.endsWith('.sock.err') && !hosts.has(file.slice(0, -4))) {
        void unlink(join(hostDir, file)).catch(() => {})
      }
      continue
    }
    const short = file.slice(0, -extension.length)
    if (workers.has(short)) continue
    reaped++
    const pidPath = getPtyPidPath(short)
    void sendPtyKill(getDaemonPtySockPath(short)).then(sent => {
      if (!isWindows) {
        void settleJob(short, 'failed', 'reaped (roster gap)')
        return
      }
      const errorPath = getPtyErrorPath(getDaemonPtySockPath(short))
      if (sent) {
        void settleJob(short, 'failed', 'reaped (roster gap)')
        void unlink(pidPath).catch(() => {})
        void unlink(errorPath).catch(() => {})
        return
      }
      // A host that did not answer keeps its files while its process runs
      void readFile(pidPath, 'utf8')
        .then(pid => {
          if (!isProcessRunning(Number(pid))) {
            void settleJob(short, 'failed', 'reaped (roster gap)')
            void unlink(pidPath).catch(() => {})
            void unlink(errorPath).catch(() => {})
          }
        })
        .catch(() => {})
    })
  }
  if (reaped) {
    log(`bg orphan-reap: ${reaped} roster-less pty host(s)`)
    logEvent('tengu_bg_orphan_reap', { reaped })
  }
}
