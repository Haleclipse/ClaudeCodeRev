// A worker subprocess of the daemon supervisor.

import { type ChildProcess, spawn } from 'child_process'
import { readdir } from 'fs/promises'
import { join } from 'path'
import { createInterface } from 'readline'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { isInBundledMode } from '../utils/bundledMode.js'
import { isENOENT } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import type { getRelaunchCommand } from '../utils/relaunchCommand.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { getXDGDataHome } from '../utils/xdg.js'
import type { AuthManager } from './authManager.js'
import type { DaemonLog } from './daemonLog.js'
import { EXIT_CODE_PERMANENT, EXIT_CODE_TRANSIENT } from './exitCodes.js'

/** A worker that ran this long resets the crash count. */
const HEALTHY_UPTIME_MS = 60000
/** Between SIGTERM and SIGKILL when stopping a worker. */
const KILL_GRACE_MS = 5000
const MAX_BACKOFF_MS = 300000
/** Base delay after a temporary failure. */
const TEMPFAIL_RETRY_MS = 30000
/** Gap between the starts of two workers. */
export const SPAWN_STAGGER_MS = 2000

/** `ms` scaled by a random factor between 0.5 and 1.5. */
function jitter(ms: number): number {
  return Math.round(ms * (0.5 + Math.random()))
}

function crashBackoffMs(crashes: number): number {
  return jitter(Math.min(1000 * 2 ** crashes, MAX_BACKOFF_MS))
}

/** The newest installed version, for when the running executable is gone. */
async function resolveInstalledExecutable(): Promise<string | null> {
  if (!isInBundledMode()) return null
  const versionsDir = join(getXDGDataHome(), 'claude', 'versions')
  try {
    const versions = (await readdir(versionsDir)).sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true }),
    )
    if (versions.length === 0) return null
    return join(versionsDir, versions.at(-1)!)
  } catch {
    return null
  }
}

export class DaemonWorker {
  private child: ChildProcess | null = null
  private spawnedAt = 0
  private stopping = false
  private consecutiveCrashes = 0
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private exitPromise: Promise<void> | null = null

  constructor(
    readonly id: string,
    readonly kind: string,
    private config: unknown,
    /** The command of a worker, before its `--daemon-worker` arguments. */
    private invocation: ReturnType<typeof getRelaunchCommand>,
    private readonly logger: DaemonLog,
    private readonly authManager: AuthManager | undefined,
    private readonly onStateChange?: () => void,
  ) {}

  get status(): { pid: number; startedAt: number } | null {
    const pid = this.child?.pid
    return pid !== undefined ? { pid, startedAt: this.spawnedAt } : null
  }

  start(delayMs = 0): void {
    this.stopping = false
    if (delayMs > 0) this.scheduleRespawn(delayMs)
    else this.spawn()
  }

  updateConfig(config: unknown): void {
    this.config = config
  }

  /** Ask the worker to shut down, and SIGKILL it after the grace period. */
  async stop(): Promise<void> {
    this.stopping = true
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    const child = this.child
    if (!child) return
    const exited = this.exitPromise
    let sent = false
    if (typeof child.send === 'function') {
      try {
        sent = child.send({ type: 'shutdown' })
      } catch {}
    }
    if (getPlatform() !== 'windows' || !sent) child.kill('SIGTERM')
    const killTimer = setTimeout(
      (stuck: ChildProcess) => stuck.kill('SIGKILL'),
      KILL_GRACE_MS,
      child,
    )
    killTimer.unref()
    if (exited) await exited
    clearTimeout(killTimer)
  }

  private spawn(): void {
    const startedAt = Date.now()
    this.spawnedAt = startedAt
    const child = spawn(
      this.invocation.cmd,
      [...this.invocation.prefixArgs, '--daemon-worker', this.kind],
      {
        stdio: this.authManager
          ? ['pipe', 'pipe', 'pipe', 'ipc']
          : ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    this.child = child
    this.onStateChange?.()
    child.stdin!.on('error', error => {
      this.logger.write(this.id, `stdin write error: ${error.message}`)
    })
    child.stdin!.write(
      jsonStringify({
        config: this.config,
        initialAccessToken: this.authManager?.getAccessToken(),
      }) + '\n',
    )
    child.stdin!.end()
    if (this.authManager) this.authManager.attachWorker(child)
    const stdout = createInterface({ input: child.stdout! })
    stdout.on('line', line => this.logger.write(this.id, line))
    const stderr = createInterface({ input: child.stderr! })
    stderr.on('line', line => this.logger.write(this.id, line))
    child.on('spawn', () => logFeatureOk('daemon_worker_spawn'))
    let finished = false
    this.exitPromise = new Promise<void>(resolve => {
      const onDone = (code: number | null, signal: string | null) => {
        if (finished) return
        finished = true
        stdout.close()
        stderr.close()
        this.child = null
        this.onStateChange?.()
        if (this.authManager) this.authManager.detachWorker(child)
        this.exitPromise = null
        this.onExit(code, signal, startedAt)
        resolve()
      }
      child.on('exit', onDone)
      child.on('error', error => {
        this.logger.write(this.id, `spawn error: ${error.message}`)
        logFeatureBad(
          'daemon_worker_spawn',
          isENOENT(error)
            ? 'daemon_worker_spawn_enoent'
            : 'daemon_worker_spawn_error',
        )
        if (!isENOENT(error)) {
          onDone(null, null)
          return
        }
        void resolveInstalledExecutable().then(execPath => {
          if (execPath && execPath !== this.invocation.cmd) {
            this.logger.write(
              this.id,
              `execPath gone (version GC?) — re-resolved to ${execPath}`,
            )
            this.invocation = { cmd: execPath, prefixArgs: [] }
            this.consecutiveCrashes = 0
          }
          onDone(null, null)
        })
      })
    })
  }

  private onExit(
    code: number | null,
    signal: string | null,
    startedAt: number,
  ): void {
    if (this.stopping) return
    const uptime = Date.now() - startedAt
    if (code === EXIT_CODE_TRANSIENT) {
      const delay = jitter(TEMPFAIL_RETRY_MS)
      this.logger.write(
        this.id,
        `exited tempfail code=${code} uptime=${uptime}ms — retry in ${delay}ms`,
      )
      this.scheduleRespawn(delay)
      return
    }
    if (code === EXIT_CODE_PERMANENT) {
      this.logger.write(
        this.id,
        `exited permanently code=${code} uptime=${uptime}ms — will not respawn`,
      )
      logEvent('tengu_daemon_worker_permanent_exit', {
        exit_code: code ?? undefined,
        uptime_ms: uptime,
        worker_kind:
          this.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return
    }
    const crashed = code !== 0 || uptime < HEALTHY_UPTIME_MS
    if (crashed) {
      this.consecutiveCrashes++
      const delay = crashBackoffMs(this.consecutiveCrashes)
      this.logger.write(
        this.id,
        `exited code=${code} sig=${signal} uptime=${uptime}ms consecutive=${this.consecutiveCrashes} backoff=${delay}ms`,
      )
      logEvent('tengu_daemon_worker_crash', {
        consecutive: this.consecutiveCrashes,
        exit_code: code ?? undefined,
        uptime_ms: uptime,
        worker_kind:
          this.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      this.scheduleRespawn(delay)
    } else {
      this.consecutiveCrashes = 0
      this.logger.write(
        this.id,
        `exited code=${code} sig=${signal} uptime=${uptime}ms (clean) — respawning`,
      )
      this.spawn()
    }
  }

  private scheduleRespawn(delayMs: number): void {
    if (this.backoffTimer) clearTimeout(this.backoffTimer)
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (!this.stopping) this.spawn()
    }, delayMs)
    this.backoffTimer.unref()
  }
}
