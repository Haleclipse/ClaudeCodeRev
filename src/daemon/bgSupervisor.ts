// Supervision of the background sessions: dispatches, adoption of the previous
// supervisor's workers, and the records written when a session ends.

import { mkdir, readdir, rm, unlink, writeFile } from 'fs/promises'
import { connect } from 'net'
import {
  getJobDir,
  isSettledJob,
  readJobState,
  writeJobState,
} from '../jobs/state.js'
import { logEvent } from '../services/analytics/index.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import { jsonStringify } from '../utils/slowOperations.js'
import type { AuthSnapshot } from './authManager.js'
import {
  BgWorker,
  createPtySpawner,
  type PtySpawner,
  type SettledOutcome,
} from './bgWorker.js'
import { startControlServer } from './controlServer.js'
import { watchDispatchDir } from './dispatch.js'
import {
  ensureDaemonRuntimeDir,
  getDaemonPtyDir,
  getDaemonPtySockPath,
  getDaemonRuntimeDir,
  getDaemonRvDir,
  getPtyErrorPath,
  getSettledJobPath,
  getSettledJobsDir,
  removeStaleDaemonRuntimeDirs,
} from './paths.js'
import type { Dispatch } from './protocol.js'
import { encodeControlFrame } from './ptyProtocol.js'
import { readRoster, updateRoster } from './roster.js'

export type BgSupervisorOptions = {
  spawnPty?: PtySpawner
  getAuthSnapshot?: () => AuthSnapshot | undefined
  onNudge?: () => Promise<boolean>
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
  const workers = new Map<string, BgWorker>()
  const spawnPty = options.spawnPty ?? createPtySpawner()
  const onKeepAliveChange = options.onKeepAliveChange ?? (() => {})
  let closed = false
  let adopted = false
  const dispatch = (entry: Dispatch, retries = 0) => {
    if (closed) return
    const existing = workers.get(entry.short)
    if (existing) {
      // Wait while the previous session of this id is finishing
      if ((existing.isKilling || existing.record.outcome) && retries < 30) {
        setTimeout(dispatch, 100, entry, retries + 1)
        return
      }
      log(`bg: dup dispatch ${entry.short} dropped (existing handle still live)`)
      return
    }
    const worker = BgWorker.spawn(entry, spawnPty, options.getAuthSnapshot)
    workers.set(entry.short, worker)
    watchWorker(workers, worker, onKeepAliveChange)
    onKeepAliveChange()
    log(`bg spawned ${entry.short} (${entry.source})`)
  }
  await ensureDaemonRuntimeDir()
  const control = await startControlServer(
    workers,
    dispatch,
    options.onNudge ?? (async () => false),
    () => adopted,
  )
  control.onLeaseChange.subscribe(onKeepAliveChange)
  await Promise.all([
    ...(getPlatform() === 'windows'
      ? []
      : [
          mkdir(getDaemonRvDir(), { recursive: true, mode: 0o700 }).catch(
            () => {},
          ),
          mkdir(getDaemonPtyDir(), { recursive: true, mode: 0o700 }).catch(
            () => {},
          ),
        ]),
    mkdir(getSettledJobsDir(), { recursive: true }).catch(() => {}),
  ])
  removeStaleDaemonRuntimeDirs()
  const roster = await readRoster()
  let adoptedCount = 0
  let deadCount = 0
  await Promise.all(
    Object.entries(roster.workers).map(async ([short, entry]) => {
      const worker = await BgWorker.adopt(
        short,
        entry,
        spawnPty,
        options.getAuthSnapshot,
      )
      if (worker) {
        workers.set(short, worker)
        watchWorker(workers, worker, onKeepAliveChange)
        adoptedCount++
      } else {
        deadCount++
        if (getPlatform() !== 'windows') {
          void unlink(entry.rendezvousSock).catch(() => {})
          if (entry.ptySock) {
            void unlink(entry.ptySock).catch(() => {})
            void unlink(getPtyErrorPath(entry.ptySock)).catch(() => {})
            // The session may have left processes in its group
            try {
              process.kill(entry.pid, 0)
            } catch {
              try {
                process.kill(-entry.pid, 'SIGTERM')
              } catch {}
            }
          }
        }
      }
    }),
  )
  if (adoptedCount + deadCount > 0) {
    log(`bg adopt: adopted=${adoptedCount} dead=${deadCount}`)
    logEvent('tengu_bg_adopt', { adopted: adoptedCount, dead: deadCount })
  }
  // PTY hosts can only be told apart from workers while the roster is readable
  if (!roster.parseFailed) void reapOrphanPtys(workers, log)
  await updateRoster(next => {
    next.workers = {}
    for (const [short, worker] of workers) {
      next.workers[short] = worker.rosterEntry()
    }
  }).catch(error => logError(error))
  adopted = true
  onKeepAliveChange()
  const dispatchWatcher = await watchDispatchDir(dispatch)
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
    killAll: (signal: NodeJS.Signals) => {
      for (const worker of workers.values()) {
        if (!worker.record.outcome) worker.kill(signal)
      }
    },
    close: async () => {
      closed = true
      await Promise.all([
        dispatchWatcher.close().catch(() => {}),
        control.close().catch(() => {}),
      ])
      for (const worker of workers.values()) worker.stop()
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
}

/** Keep the job state, the roster and the sockets in step with a worker. */
function watchWorker(
  workers: Map<string, BgWorker>,
  worker: BgWorker,
  onChange: () => void,
): void {
  worker.onSettle.subscribe(outcome => {
    writeSettledRecord(worker, outcome).catch(error => logError(error))
    const jobDir = getJobDir(worker.record.short)
    const jobState =
      outcome === 'done'
        ? 'done'
        : outcome === 'killed'
          ? 'stopped'
          : 'failed'
    const detail = worker.record.detail
    readJobState(jobDir)
      .then(current => {
        if (!current || isSettledJob(current)) return
        const now = new Date().toISOString()
        return writeJobState(jobDir, {
          ...current,
          state: jobState,
          detail: (detail || current.detail).replace(/; respawning$/, ''),
          tempo: 'idle',
          inFlight: undefined,
          needs: undefined,
          updatedAt: now,
          firstTerminalAt: current.firstTerminalAt ?? now,
        })
      })
      .catch(error => logError(error))
    updateRoster(roster => {
      delete roster.workers[worker.record.short]
    }).catch(error => logError(error))
    if (getPlatform() !== 'windows') {
      const entry = worker.rosterEntry()
      void unlink(entry.rendezvousSock).catch(() => {})
      if (entry.ptySock) {
        void unlink(entry.ptySock).catch(() => {})
        void unlink(getPtyErrorPath(entry.ptySock)).catch(() => {})
      }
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
    if (patch.state === 'crashed') {
      const detail = worker.record.detail
      const jobDir = getJobDir(worker.record.short)
      readJobState(jobDir)
        .then(current => {
          if (!current || isSettledJob(current)) return
          return writeJobState(jobDir, {
            ...current,
            state: 'crashed',
            detail,
            tempo: 'idle',
            inFlight: undefined,
            updatedAt: new Date().toISOString(),
          })
        })
        .catch(error => logError(error))
    }
  })
}

/** Record how a session ended under `<jobs>/settled`. */
async function writeSettledRecord(
  worker: BgWorker,
  outcome: SettledOutcome,
): Promise<void> {
  const record = {
    short: worker.record.short,
    sessionId: worker.record.sessionId,
    name: worker.record.name,
    intent: worker.record.intent,
    outcome,
    cwd: worker.record.cwd,
    worktreePath: worker.record.worktreePath,
    startedAt: worker.record.startedAt,
    settledAt: worker.record.settledAt ?? Date.now(),
    attempts: worker.record.attempt,
  }
  await writeFile(
    getSettledJobPath(record.short),
    jsonStringify(record, null, 2),
    'utf8',
  )
}

/**
 * Stop the PTY hosts whose socket has no worker: connect and send a kill
 * frame, or delete the socket when nothing answers.
 */
async function reapOrphanPtys(
  workers: Map<string, BgWorker>,
  log: (message: string) => void,
): Promise<void> {
  if (getPlatform() === 'windows') return
  const files = await readdir(getDaemonPtyDir()).catch(() => [] as string[])
  let reaped = 0
  for (const file of files) {
    if (!file.endsWith('.sock')) continue
    const short = file.slice(0, -5)
    if (workers.has(short)) continue
    reaped++
    const sockPath = getDaemonPtySockPath(short)
    const socket = connect(sockPath)
    socket.on('error', () => {
      void unlink(sockPath).catch(() => {})
      void unlink(getPtyErrorPath(sockPath)).catch(() => {})
    })
    socket.once('connect', () => {
      socket.resume()
      socket.write(encodeControlFrame({ t: 'kill', sig: 'SIGTERM' }))
      socket.end()
      setTimeout(
        (stale: ReturnType<typeof connect>) => stale.destroy(),
        2000,
        socket,
      ).unref()
    })
  }
  if (reaped) {
    log(`bg orphan-reap: ${reaped} roster-less pty sock(s)`)
    logEvent('tengu_bg_orphan_reap', { reaped })
  }
}
