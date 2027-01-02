// The supervisor's handle on one background session: the process behind its PTY
// host, restarts, the rendezvous connection and the clients attached to it.

import { access, mkdir, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import type { AttacherCaps } from '../bootstrap/state.js'
import { stripAnsi } from '../ink/stripAnsi.js'
import { FOCUS_IN, FOCUS_OUT } from '../ink/termio/csi.js'
import {
  bridgeReattachEnv,
  getJobDir,
  isSettledJob,
  readJobState,
} from '../jobs/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode, isENOENT } from '../utils/errors.js'
import {
  getProcessStartTimeAsync,
  getProcessStartTime,
} from '../utils/genericProcessUtils.js'
import { getPlatform } from '../utils/platform.js'
import { getRelaunchCommand } from '../utils/relaunchCommand.js'
import {
  canonicalizePath,
  getProjectDir,
  hasConversationMessages,
} from '../utils/sessionStoragePortable.js'
import { createSignal } from '../utils/signal.js'
import type { AuthSnapshot } from './authManager.js'
import { createDecModeTracker } from './decModes.js'
import { createExecTracker, type ExecTracker } from './execTracker.js'
import {
  getDaemonAuthDir,
  getDaemonAuthSnapshotPath,
  getDaemonPtySockPath,
  getDaemonRvSockPath,
  getPtyPidPath,
} from './paths.js'
import {
  buildDetachSequence,
  DAEMON_DETACH_SEQUENCE,
  type Dispatch,
  type WorkerRecord,
} from './protocol.js'
import { connectPtyHost, type PtyHandle } from './ptyClient.js'
import { PTY_RING_BYTES } from './ptyProtocol.js'
import { canConnectSocket, sendPtyKill } from './reap.js'
import {
  connectRendezvous,
  type RendezvousConnection,
} from './rendezvousClient.js'
import { readAndClearBgExitCause } from './workerExitCause.js'

/** Delay before a worker that exited abnormally is started again. */
const RESPAWN_DELAY_MS = 10000
/** Starts after which a worker is recorded as crashed. */
const MAX_ATTEMPTS = 20
/** A failing exit this soon after a start counts towards a crash loop. */
const FAST_CRASH_WINDOW_MS = 5000
/** The most output quoted for a worker that exits before it connects. */
const PRE_INIT_TAIL_CHARS = 200
/** Liveness poll of a worker. */
const PID_POLL_MS = 5000
/** An active worker with no heartbeat for this long is reported as stalled. */
const HEARTBEAT_STALL_MS = 120000
/** A worker taken over from a previous supervisor is not retired this long. */
const RECENT_ADOPT_MS = 120000
/** A conversation that never got content is retired once this old. */
const EMPTY_SESSION_GRACE_MS = 300000
/** Longest string of a dispatch written to the roster. */
const ROSTER_STRING_LIMIT = 4096

export type SettledOutcome = 'done' | 'failed' | 'crashed' | 'killed'

/** What the supervisor knows about a worker. */
export type BgWorkerRecord = {
  short: string
  nonce?: string
  sessionId: string
  pid: number
  attempt: number
  startedAt: number
  cwd: string
  backend: 'daemon'
  tempo: 'active' | 'idle' | 'blocked'
  state: string
  detail: string
  intent: string
  name?: string
  agent?: string
  routine?: string
  worktreePath?: string
  cliVersion?: string
  messagingSock?: string
  source?: Dispatch['source']
  legacy?: boolean
  outcome?: SettledOutcome
  settledAt?: number
}

export type PtySpawnOptions = {
  cols: number
  rows: number
  cwd: string
  env: Record<string, string | undefined>
  ptySock: string
  /** Names the session in the host client's events. */
  short: string
}

export type PtySpawner = (
  file: string,
  args: string[],
  options: PtySpawnOptions,
) => PtyHandle

export type RespawnStaleResult =
  | { respawned: true }
  | {
      respawned: false
      reason:
        | 'in-progress'
        | 'no-state'
        | 'attached'
        | 'settled'
        | 'not-stale'
        | 'busy'
    }

export type RetireResult =
  | { retired: true }
  | {
      retired: false
      reason:
        | 'in-progress'
        | 'no-state'
        | 'attached'
        | 'recent-adopt'
        | 'recent-input'
        | 'not-settled'
        | 'inflight'
        | 'session-cron'
        | 'routine'
        | 'grace'
        | 'empty-idle-grace'
    }

/** A spawner that runs commands under a PTY host process. */
export function createPtySpawner(): PtySpawner {
  return (file, args, options) => {
    // The host runs this version, not the one the launcher points at
    const { cmd, prefixArgs } = getRelaunchCommand({ pinToCurrentBinary: true })
    const host = Bun.spawn(
      [
        cmd,
        ...prefixArgs,
        '--bg-pty-host',
        options.ptySock,
        String(options.cols),
        String(options.rows),
        '--',
        file,
        ...args,
      ],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
        windowsHide: true,
      },
    )
    host.unref()
    return connectPtyHost(
      options.ptySock,
      host.pid,
      undefined,
      options.short,
      host,
    )
  }
}

/**
 * Arguments of the worker session. A restart that has a transcript resumes it.
 * An exec job is always run with its own arguments.
 */
function buildWorkerArgs(
  dispatch: Dispatch,
  attempt: number,
  hasTranscript: boolean,
  /** The session and flags a restart resumes with. */
  sessionId: string,
  respawnFlags: string[],
): string[] {
  if (dispatch.launch.mode === 'exec') return dispatch.launch.args
  if (attempt > 1 && hasTranscript) {
    return ['--resume', sessionId, ...respawnFlags]
  }
  if (dispatch.launch.mode === 'resume') {
    return [
      ...(dispatch.launch.fork
        ? ['--session-id', dispatch.sessionId, '--fork-session']
        : []),
      '--resume',
      dispatch.launch.sessionId,
      ...dispatch.launch.flagArgs,
    ]
  }
  return dispatch.launch.args
}

/** Removed from a worker's environment unless the dispatch sets them. */
export const STRIPPED_ENV_VARS = [
  'CLAUDE_CODE_QUESTION_PREVIEW_FORMAT',
  'GITHUB_ACTIONS',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_EXECPATH',
  // Gated; contents not visible.
  ...[],
  ...[],
  // Which terminal the supervisor was started from
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  '__CFBundleIdentifier',
  'KITTY_WINDOW_ID',
  'WT_SESSION',
  'KONSOLE_VERSION',
  'VTE_VERSION',
  'ZED_TERM',
  'ZELLIJ',
  'TMUX',
  'TMUX_PANE',
  'STY',
  'LC_TERMINAL',
  'SSH_CONNECTION',
  'SSH_CLIENT',
  'SSH_TTY',
  'COLORFGBG',
  'CURSOR_TRACE_ID',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'VSCODE_GIT_ASKPASS_MAIN',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
  'VSCODE_GIT_IPC_HANDLE',
  'TERMINAL_EMULATOR',
  'ITERM_SESSION_ID',
  'GNOME_TERMINAL_SERVICE',
  'XTERM_VERSION',
  'ALACRITTY_LOG',
  'TILIX_ID',
  'TERMINATOR_UUID',
  'ConEmuANSI',
  'ConEmuPID',
  'ConEmuTask',
  'MSYSTEM',
  'CLAUDE_CODE_SSE_PORT',
  'FORCE_CODE_TERMINAL',
]

/**
 * The supervisor's environment, the path of the login snapshot, the dispatched
 * variables, then the variables that mark a background session. With a
 * snapshot the inherited OAuth token is dropped. An exec job runs without the
 * `CLAUDE_` variables other than its job and config directories.
 */
function buildWorkerEnv(
  dispatch: Dispatch,
  jobDir: string,
  authSnapshotPath: string | undefined,
  rendezvousSock: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(authSnapshotPath && {
      CLAUDE_BG_AUTH_SNAPSHOT_PATH: authSnapshotPath,
    }),
    ...(getPlatform() === 'windows' && {
      CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT: '1',
    }),
    ...dispatch.env,
    CLAUDE_CODE_SESSION_KIND: 'bg',
    CLAUDE_BG_BACKEND: 'daemon',
    CLAUDE_ENABLE_STREAM_WATCHDOG: '1',
    CLAUDE_BG_SOURCE: dispatch.source,
    CLAUDE_JOB_DIR: jobDir,
    CLAUDE_CODE_SESSION_NAME:
      dispatch.seed?.name || dispatch.seed?.intent || dispatch.short,
    CLAUDE_BG_RENDEZVOUS_SOCK: rendezvousSock,
    FORCE_COLOR: '3',
    COLORTERM: 'truecolor',
    BROWSER: 'true',
  }
  if (process.env.CLAUDE_CONFIG_DIR) {
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR
  }
  if (dispatch.isolation === 'worktree') env.CLAUDE_BG_ISOLATION = 'worktree'
  for (const name of STRIPPED_ENV_VARS) {
    if (!dispatch.env?.[name]) delete env[name]
  }
  if (authSnapshotPath) delete env.CLAUDE_CODE_OAUTH_TOKEN
  if (dispatch.launch.mode === 'exec') {
    for (const name of Object.keys(env)) {
      if (
        (name.startsWith('CLAUDE_') &&
          name !== 'CLAUDE_JOB_DIR' &&
          name !== 'CLAUDE_CONFIG_DIR') ||
        name.startsWith('OTEL_')
      ) {
        delete env[name]
      }
    }
    delete env.BROWSER
    env.CLAUDE_PTY_HOST_EXEC = '1'
  }
  return env
}

/**
 * On macOS, write the login the supervisor hands a worker to
 * `<runtime dir>/auth/<short>.json` (directory 0700, file 0600). Returns the
 * path, or undefined without a snapshot, off macOS or when the write fails.
 */
export async function writeAuthSnapshot(
  short: string,
  snapshot: AuthSnapshot | undefined,
): Promise<string | undefined> {
  if (!snapshot || getPlatform() !== 'macos') return
  const path = getDaemonAuthSnapshotPath(short)
  try {
    await mkdir(getDaemonAuthDir(), { recursive: true, mode: 0o700 })
    await writeFile(path, JSON.stringify(snapshot), { mode: 0o600 })
    return path
  } catch (error) {
    logForDebugging(`writeAuthSnapshot failed: ${errorMessage(error)}`, {
      level: 'warn',
    })
    return
  }
}

/**
 * Where a worker is between its first start and its recorded outcome. A
 * retiring worker is being reaped (`kill`), let go after its grace period, or
 * left running by a supervisor that stops.
 */
export type WorkerPhase =
  | { kind: 'spawning' }
  | { kind: 'running' }
  | { kind: 'upgrading' }
  | { kind: 'retiring'; reason: 'reap' | 'grace' | 'stop' }
  | { kind: 'retired'; outcome: SettledOutcome }

function describePhase(phase: WorkerPhase): string {
  return phase.kind === 'retiring'
    ? `retiring:${phase.reason}`
    : phase.kind === 'retired'
      ? `retired:${phase.outcome}`
      : phase.kind
}

/** Whether a worker in `from` may move to `to`. */
function canTransition(from: WorkerPhase, to: WorkerPhase): boolean {
  if (from.kind === 'retired') return false
  switch (to.kind) {
    case 'spawning':
      return from.kind === 'upgrading' || from.kind === 'running'
    case 'running':
      return from.kind === 'spawning'
    case 'upgrading':
      return from.kind === 'running'
    case 'retiring':
      return true
    case 'retired':
      return true
  }
}

export class BgWorker {
  record: BgWorkerRecord
  readonly onStream = createSignal<[string]>()
  readonly onState = createSignal<[Partial<BgWorkerRecord>]>()
  readonly onSettle = createSignal<[SettledOutcome]>()
  /** The session finished a repaint it was asked for. */
  readonly onRepaintDone = createSignal()
  /** Terminal size of each attached client, the terminal it runs in, how to
   *  disconnect it, and how to draw a finished exec job again. */
  readonly attachers = new Map<
    unknown,
    {
      cols: number
      rows: number
      caps?: AttacherCaps
      kick: () => void
      repaint?: () => void
    }
  >()
  private pty?: PtyHandle
  private procStart?: string
  private ptyCols = 200
  private ptyRows = 50
  private decModes = createDecModeTracker()
  /** Writes the state of an exec job from what it prints. */
  private execTracker?: ExecTracker
  /** The last line an exec job had printed when it exited. */
  private execLastLine?: string
  private offData?: { dispose(): void }
  private offExit?: { dispose(): void }
  /** The latest output: cut back to 256 KiB once it passes 1.25 times that. */
  private ring: string[] = []
  private ringBytes = 0
  /** Where in the ring the output of the latest process starts. */
  private ringSpawnMark = 0
  private attempt = 0
  /** When the latest process of this worker was started. */
  private lastSpawnAt = 0
  private fastCrashStreak = 0
  /** The exit cause of the latest fast crash. */
  private lastExitCause?: string
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private pidPoll: ReturnType<typeof setInterval> | null = null
  private rv?: RendezvousConnection
  private rvSockPath?: string
  private ptySockPath?: string
  /** PTY socket of a worker tracked by the socket alone. */
  private unverifiedSock?: string
  private phase: WorkerPhase = { kind: 'spawning' }
  /** The session has connected over rendezvous since its latest start. */
  private workerReady = false
  /** A resize waits for the session to connect (Windows). */
  private resizeDeferred = false
  private lastInputAt?: number
  private deleteJobDirOnSettle = false
  /** The job directory goes away with the session. */
  get shouldDeleteJobDir(): boolean {
    return this.deleteJobDirOnSettle
  }
  /** When the worker was taken over from a previous supervisor. */
  private adoptedAt?: number
  private lastRvHeartbeat?: number
  private stalledLogged = false
  private lastCheckPidAt = Date.now()
  /** Replies typed into the PTY, one after another. */
  private replyChain: Promise<unknown> = Promise.resolve()
  /** The outcome recorded for a killed worker. */
  private killOutcome: SettledOutcome = 'killed'

  get isKilling(): boolean {
    return this.phase.kind === 'retiring' && this.phase.reason === 'reap'
  }

  get isRetiring(): boolean {
    return this.phase.kind === 'retiring' && this.phase.reason === 'grace'
  }

  /** Tracked by its PTY socket, its process not verified. */
  get isUnverified(): boolean {
    return this.unverifiedSock !== undefined
  }

  getPhase(): WorkerPhase {
    return this.phase
  }

  /** Between two processes, or on the way out. */
  get isTransitioning(): boolean {
    return (
      this.phase.kind !== 'running' || !this.pty || this.record.pid === 0
    )
  }

  /** Let go by `stop`. */
  private get isDetached(): boolean {
    return this.phase.kind === 'retiring' && this.phase.reason === 'stop'
  }

  private transitionTo(next: WorkerPhase): boolean {
    if (!canTransition(this.phase, next)) {
      logForDebugging(
        `[bg] illegal worker-phase transition ${describePhase(this.phase)} \u2192 ${describePhase(next)} for ${this.record.short}`,
        { level: 'warn' },
      )
      logEvent('tengu_bg_phase_illegal', {})
      return false
    }
    this.phase = next
    return true
  }

  /**
   * Ask the worker to shut down over rendezvous, and SIGTERM it if it does
   * not. Returns whether the request was sent.
   */
  private shutdownWorker(): boolean {
    const rvSent = this.rv?.send({ type: 'shutdown' }) ?? false
    if (!rvSent) {
      this.sigtermWorker()
    } else {
      setTimeout(
        (worker: BgWorker) => {
          const phase = worker.phase
          if (
            (phase.kind === 'upgrading' ||
              (phase.kind === 'retiring' && phase.reason === 'grace')) &&
            !worker.record.outcome
          ) {
            worker.sigtermWorker()
          }
        },
        5000,
        this,
      ).unref()
    }
    return rvSent
  }

  /**
   * Restart an idle, unattached worker that runs another version, unless its
   * job has settled.
   */
  async respawnIfIdleStale(): Promise<RespawnStaleResult> {
    // An exec job runs no claude binary to replace
    if (this.dispatch.launch.mode === 'exec') {
      return { respawned: false, reason: 'not-stale' }
    }
    if (this.isTransitioning) {
      return { respawned: false, reason: 'in-progress' }
    }
    if (this.record.outcome) {
      return { respawned: false, reason: 'no-state' }
    }
    if (this.attachers.size > 0) {
      return { respawned: false, reason: 'attached' }
    }
    const state = await readJobState(getJobDir(this.dispatch.short))
    // The worker may have changed while the state was read
    if (this.isTransitioning) {
      return { respawned: false, reason: 'in-progress' }
    }
    if (this.record.outcome) {
      return { respawned: false, reason: 'no-state' }
    }
    if (this.attachers.size > 0) {
      return { respawned: false, reason: 'attached' }
    }
    if (!state) return { respawned: false, reason: 'no-state' }
    if (isSettledJob(state)) return { respawned: false, reason: 'settled' }
    if (!state.cliVersion || state.cliVersion === MACRO.VERSION) {
      return { respawned: false, reason: 'not-stale' }
    }
    if (state.tempo !== 'idle') return { respawned: false, reason: 'busy' }
    if (!this.transitionTo({ kind: 'upgrading' })) {
      return { respawned: false, reason: 'in-progress' }
    }
    // Writes the roster, which records the pending upgrade
    this.onState.emit({ pid: this.record.pid })
    logEvent('tengu_bg_respawn_stale', {
      short: this.dispatch
        .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      rvSent: this.shutdownWorker(),
    })
    return { respawned: true }
  }

  /**
   * Shut down an unattached worker whose job settled and has had no input,
   * pending work or scheduled run for `graceMs`. A spare with no job state,
   * dispatched longer ago than that, is retired too; a worker adopted less
   * than RECENT_ADOPT_MS ago is left alone. A `bg` job still blocked without
   * a name, an intent or a worktree goes after EMPTY_SESSION_GRACE_MS, and its
   * job directory with it.
   */
  async retireIfSettled(graceMs: number): Promise<RetireResult> {
    if (this.isTransitioning) {
      return { retired: false, reason: 'in-progress' }
    }
    if (this.record.outcome) {
      return { retired: false, reason: 'no-state' }
    }
    if (this.attachers.size > 0) {
      return { retired: false, reason: 'attached' }
    }
    if (this.adoptedAt && Date.now() - this.adoptedAt < RECENT_ADOPT_MS) {
      return { retired: false, reason: 'recent-adopt' }
    }
    if (this.lastInputAt && Date.now() - this.lastInputAt < graceMs) {
      return { retired: false, reason: 'recent-input' }
    }
    const state = await readJobState(getJobDir(this.dispatch.short))
    if (this.isTransitioning || this.attachers.size > 0) {
      return { retired: false, reason: 'in-progress' }
    }
    if (this.lastInputAt && Date.now() - this.lastInputAt < graceMs) {
      return { retired: false, reason: 'recent-input' }
    }
    if (!state) {
      if (
        this.dispatch.source === 'spare' &&
        Date.now() - this.dispatch.createdAt > graceMs
      ) {
        if (!this.transitionTo({ kind: 'retiring', reason: 'grace' })) {
          return { retired: false, reason: 'in-progress' }
        }
        logEvent('tengu_bg_retired', {
          short: this.dispatch
            .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          rvSent: this.shutdownWorker(),
          settledForMs: Date.now() - this.dispatch.createdAt,
          state:
            'stale-spare' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return { retired: true }
      }
      return { retired: false, reason: 'no-state' }
    }
    if (
      this.dispatch.source !== 'shell' &&
      !state.name &&
      !state.intent &&
      !state.worktreePath &&
      state.template === 'bg' &&
      state.state === 'working' &&
      state.tempo === 'blocked'
    ) {
      const age = Date.now() - Date.parse(state.createdAt)
      if (age < EMPTY_SESSION_GRACE_MS) {
        return { retired: false, reason: 'empty-idle-grace' }
      }
      if (!this.transitionTo({ kind: 'retiring', reason: 'grace' })) {
        return { retired: false, reason: 'in-progress' }
      }
      this.deleteJobDirOnSettle = true
      logEvent('tengu_bg_retired', {
        short: this.dispatch
          .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        rvSent: this.shutdownWorker(),
        settledForMs: age,
        state:
          'empty-idle' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return { retired: true }
    }
    if (!isSettledJob(state)) return { retired: false, reason: 'not-settled' }
    // A state without `inFlight` counts as having work in flight
    if (
      (state.inFlight?.tasks ?? 1) > 0 ||
      (state.inFlight?.queued ?? 1) > 0
    ) {
      return { retired: false, reason: 'inflight' }
    }
    if (state.inFlight?.kinds.includes('session_cron')) {
      return { retired: false, reason: 'session-cron' }
    }
    if (state.routine) return { retired: false, reason: 'routine' }
    const settledForMs =
      state.updatedAt && Date.now() - Date.parse(state.updatedAt)
    if (!settledForMs || settledForMs < graceMs) {
      return { retired: false, reason: 'grace' }
    }
    if (!this.transitionTo({ kind: 'retiring', reason: 'grace' })) {
      return { retired: false, reason: 'in-progress' }
    }
    logEvent('tengu_bg_retired', {
      short: this.dispatch
        .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      rvSent: this.shutdownWorker(),
      settledForMs,
      state:
        state.state as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return { retired: true }
  }

  private sigtermWorker(): void {
    try {
      this.pty?.kill('SIGTERM')
    } catch {}
  }

  constructor(
    readonly dispatch: Dispatch,
    private readonly spawnPty: PtySpawner | undefined,
    private readonly getAuthSnapshot?: () => AuthSnapshot | undefined,
    /** How this supervisor came to run the worker. */
    readonly via?: 'cold' | 'spare' | 'adopted',
    initial?: Partial<BgWorkerRecord>,
  ) {
    this.record = {
      short: dispatch.short,
      nonce: dispatch.nonce,
      sessionId: dispatch.sessionId,
      pid: 0,
      attempt: 0,
      startedAt: Date.now(),
      cwd: dispatch.cwd,
      backend: 'daemon',
      tempo: 'active',
      state: 'starting',
      detail: '',
      intent: dispatch.seed?.intent ?? '',
      name: dispatch.seed?.name,
      agent: dispatch.agent,
      routine: dispatch.routine,
      worktreePath: dispatch.worktree?.path,
      cliVersion: MACRO.VERSION,
      source: dispatch.source,
      ...initial,
    }
    if (dispatch.cols) this.ptyCols = dispatch.cols
    if (dispatch.rows) this.ptyRows = dispatch.rows
  }

  static spawn(
    dispatch: Dispatch,
    spawnPty: PtySpawner | undefined,
    getAuthSnapshot?: () => AuthSnapshot | undefined,
    options?: { afterUpgrade?: boolean },
  ): BgWorker {
    const worker = new BgWorker(
      dispatch,
      spawnPty ?? createPtySpawner(),
      getAuthSnapshot,
      'cold',
    )
    // A restart for an upgrade continues the Remote Control session of the job
    if (options?.afterUpgrade) {
      worker.attempt = 1
      void worker
        .buildBridgeReattachEnvFromState()
        .then(env => worker.doSpawn(env))
      return worker
    }
    // Only the first start of a dispatch gets its reattach variables
    void worker.doSpawn(dispatch.reattachEnv)
    return worker
  }

  /** The worker of a dispatch that a spare host is about to run. */
  static claim(
    dispatch: Dispatch,
    spare: {
      pid: number
      ptySockPath: string
      spawnPty: PtySpawner | undefined
      getAuthSnapshot?: () => AuthSnapshot | undefined
    },
  ): BgWorker {
    const worker = new BgWorker(
      dispatch,
      spare.spawnPty,
      spare.getAuthSnapshot,
      'spare',
      {
        pid: spare.pid,
        attempt: 1,
        state: 'running',
        cliVersion: MACRO.VERSION,
      },
    )
    worker.attempt = 1
    worker.ptySockPath = spare.ptySockPath
    worker.rvSockPath = getDaemonRvSockPath(dispatch.short)
    worker.wirePty(
      connectPtyHost(spare.ptySockPath, spare.pid, undefined, dispatch.short),
    )
    worker.resize(dispatch.cols ?? 200, dispatch.rows ?? 50)
    worker.connectRv()
    void getProcessStartTimeAsync(spare.pid, { skipCache: true }).then(procStart => {
      if (
        worker.record.pid !== spare.pid ||
        worker.isDetached ||
        worker.record.outcome
      ) {
        return
      }
      if (procStart) worker.procStart = procStart
      worker.patch({ pid: spare.pid })
    })
    return worker
  }

  /** Environment and arguments a spare host runs a dispatch with. */
  static buildClaimFrame(
    dispatch: Dispatch,
    authSnapshotPath: string | undefined,
  ) {
    const jobDir = getJobDir(dispatch.short)
    const env = buildWorkerEnv(
      dispatch,
      jobDir,
      authSnapshotPath,
      getDaemonRvSockPath(dispatch.short),
    )
    if (dispatch.reattachEnv) Object.assign(env, dispatch.reattachEnv)
    const argv = buildWorkerArgs(
      dispatch,
      1,
      false,
      dispatch.sessionId,
      dispatch.respawnFlags,
    )
    return { env, argv }
  }

  /**
   * Take over a worker of a previous supervisor. Null when its process is gone
   * or the pid now belongs to another one.
   */
  static async adopt(
    short: string,
    entry: WorkerRecord,
    spawnPty: PtySpawner | undefined,
    getAuthSnapshot?: () => AuthSnapshot | undefined,
  ): Promise<BgWorker | null> {
    try {
      process.kill(entry.pid, 0)
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ESRCH' || code === 'EPERM') return null
    }
    const procStart = await getProcessStartTimeAsync(entry.pid)
    // A start time that can be read has to be the one the roster recorded
    if (procStart && entry.procStart !== procStart) {
      return null
    }
    const worker = new BgWorker(
      entry.dispatch,
      spawnPty,
      getAuthSnapshot,
      'adopted',
      {
        pid: entry.pid,
        attempt: entry.attempt,
        startedAt: entry.startedAt,
        messagingSock: entry.messagingSock,
        state: 'adopted',
        detail: 'adopted from previous supervisor',
        cliVersion: entry.cliVersion,
        // A worker without a PTY host is only watched by its pid
        ...(entry.ptySock ? {} : { legacy: true }),
      },
    )
    worker.attempt = entry.attempt
    worker.procStart = entry.procStart
    worker.workerReady = true
    worker.adoptedAt = Date.now()
    worker.rvSockPath = entry.rendezvousSock
    worker.ptySockPath = entry.ptySock
    if (worker.dispatch.launch.mode === 'exec') {
      worker.execTracker = createExecTracker(getJobDir(worker.dispatch.short))
      worker.workerReady = true
    }
    if (entry.ptySock) {
      worker.wirePty(
        connectPtyHost(
          entry.ptySock,
          entry.pid,
          worker.procStart,
          worker.dispatch.short,
        ),
      )
      worker.ptyCols = 0
      worker.seedFocus(false)
    }
    // wirePty starts a fresh tracker: restore the modes the session had on
    if (entry.decModes) worker.decModes.seed(entry.decModes)
    worker.connectRv()
    // The previous supervisor was restarting it for an upgrade
    if (entry.pendingRespawn === 'upgrade') {
      worker.transitionTo({ kind: 'upgrading' })
      setTimeout(
        (adopted: BgWorker) => {
          if (adopted.phase.kind === 'upgrading' && !adopted.record.outcome) {
            adopted.sigtermWorker()
          }
        },
        5000,
        worker,
      ).unref()
    }
    return worker
  }

  /**
   * Track a worker of a previous supervisor whose process cannot be verified:
   * it counts as crashed once its PTY socket takes no connection, and a kill
   * goes through the socket.
   */
  static unverified(short: string, entry: WorkerRecord): BgWorker {
    const worker = new BgWorker(
      entry.dispatch,
      undefined,
      undefined,
      'adopted',
      {
        pid: entry.pid,
        attempt: entry.attempt,
        startedAt: entry.startedAt,
        messagingSock: entry.messagingSock,
        state: 'adopted',
        detail: 'adopted (pid unverifiable; tracking via pty.sock)',
        cliVersion: entry.cliVersion,
      },
    )
    worker.attempt = entry.attempt
    worker.procStart = entry.procStart
    worker.rvSockPath = entry.rendezvousSock
    worker.ptySockPath = entry.ptySock
    worker.unverifiedSock = entry.ptySock
    worker.lastInputAt = Date.now()
    worker.pidPoll = setInterval(
      (tracked: BgWorker) => {
        if (tracked.record.outcome || !tracked.unverifiedSock) return
        void canConnectSocket(tracked.unverifiedSock).then(connected => {
          if (
            connected ||
            tracked.record.outcome ||
            tracked.phase.kind !== 'spawning'
          ) {
            return
          }
          tracked.settle('crashed')
        })
      },
      PID_POLL_MS,
      worker,
    )
    worker.pidPoll.unref()
    logEvent('tengu_bg_adopt_unverified', {
      short: short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return worker
  }

  tail(count: number): string[] {
    return count > 0 ? this.ring.slice(-count) : []
  }

  /** The kept output, as chunks. */
  ringSnapshot(): string[] {
    return this.ring
  }

  /** The end of what the latest process has printed, on one line. */
  private preInitErrorTail(): string | undefined {
    const text = stripAnsi(this.ring.slice(this.ringSpawnMark).join(''))
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) return
    return text.length > PRE_INIT_TAIL_CHARS
      ? `…${text.slice(-PRE_INIT_TAIL_CHARS)}`
      : text
  }

  /** The DEC private modes the session has on. */
  decModeSnapshot(): number[] {
    return this.decModes.snapshot()
  }

  write(data: string): void {
    this.lastInputAt = Date.now()
    this.pty?.write(data)
  }

  /** Count as input, so idle retirement starts over. */
  noteActivity(): void {
    this.lastInputAt = Date.now()
  }

  /**
   * Move the timestamps the grace periods count from forward by `ms`, so that
   * time the machine slept is not taken for idleness.
   */
  shiftGraceClocksForward(ms: number): void {
    if (ms <= 0) return
    if (this.adoptedAt !== undefined) this.adoptedAt += ms
    if (this.lastInputAt !== undefined) this.lastInputAt += ms
  }

  /** Tell the session whether a terminal has focus on it. */
  seedFocus(focused: boolean): void {
    // An exec job's command gets no focus sequences
    if (this.dispatch.launch.mode === 'exec') return
    this.pty?.write(focused ? FOCUS_IN : FOCUS_OUT)
  }

  resize(cols: number, rows: number): void {
    this.ptyCols = cols
    this.ptyRows = rows
    if (getPlatform() === 'windows' && !this.workerReady) {
      this.resizeDeferred = true
      return
    }
    try {
      this.pty?.resize(cols, rows)
    } catch {}
  }

  private signalPtyPgrp(): void {
    if (getPlatform() === 'windows' || !this.record.pid) return
    setTimeout(
      (pid: number) => {
        try {
          process.kill(-pid, 'SIGWINCH')
        } catch {}
      },
      15,
      this.record.pid,
    )
  }

  /**
   * Resize for a (re)attached client and have the session repaint; when the
   * size is unchanged, shrink by one column shortly after asking for the
   * repaint, unless the session confirms the repaint first. Returns a function
   * that cancels the pending shrink.
   */
  resizeForRepaint(cols: number, rows: number): () => void {
    if (cols !== this.ptyCols || rows !== this.ptyRows) {
      this.resize(cols, rows)
      this.signalPtyPgrp()
      this.rv?.send({ type: 'repaint' })
      return () => {}
    }
    const repaintSent = this.rv?.send({ type: 'repaint' }) === true
    let unsubscribe = () => {}
    const timer = setTimeout(
      (fullCols: number, fullRows: number) => {
        unsubscribe()
        if (this.ptyCols !== fullCols || this.ptyRows !== fullRows) return
        const narrowed = Math.max(2, fullCols - 1)
        this.resize(narrowed, fullRows)
        this.signalPtyPgrp()
        setTimeout(
          (restoreCols: number, restoreRows: number, shrunk: number) => {
            if (this.ptyCols === shrunk && this.ptyRows === restoreRows) {
              this.resize(restoreCols, restoreRows)
              this.signalPtyPgrp()
            }
          },
          30,
          fullCols,
          fullRows,
          narrowed,
        )
      },
      repaintSent ? 50 : 0,
      cols,
      rows,
    )
    if (repaintSent) {
      unsubscribe = this.onRepaintDone.subscribe(() => {
        unsubscribe()
        clearTimeout(timer)
      })
    }
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }

  rosterEntry(): WorkerRecord {
    return {
      pid: this.record.pid,
      procStart: this.procStart,
      sessionId: this.record.sessionId,
      rendezvousSock:
        this.rvSockPath ?? getDaemonRvSockPath(this.dispatch.short),
      ptySock: this.record.legacy
        ? undefined
        : (this.ptySockPath ?? getDaemonPtySockPath(this.dispatch.short)),
      messagingSock: this.record.messagingSock,
      cliVersion: this.record.cliVersion,
      startedAt: this.record.startedAt,
      attempt: this.attempt,
      cwd: this.dispatch.cwd,
      worktreePath: this.dispatch.worktree?.path,
      dispatch: this.cappedDispatch(),
      pendingRespawn: this.phase.kind === 'upgrading' ? 'upgrade' : undefined,
      decModes: this.decModes.snapshot(),
    }
  }

  /**
   * The dispatch with long strings truncated, without reattach variables and
   * the count of stall restarts.
   */
  private cappedDispatch(): Dispatch {
    // eslint-disable-next-line custom-rules/no-direct-json-operations
    return JSON.parse(
      // eslint-disable-next-line custom-rules/no-direct-json-operations
      JSON.stringify(this.dispatch, (key, value) =>
        key === 'reattachEnv' || key === 'attachStallRespawns'
          ? undefined
          : typeof value === 'string' && value.length > ROSTER_STRING_LIMIT
            ? value.slice(0, ROSTER_STRING_LIMIT)
            : value,
      ),
    )
  }

  /**
   * Send text to the session: over rendezvous while its job is blocked,
   * otherwise typed into its PTY (as a paste, except for an exec job), or over
   * rendezvous without one.
   */
  async reply(text: string): Promise<boolean> {
    this.lastInputAt = Date.now()
    const state = await readJobState(getJobDir(this.dispatch.short))
    if (
      (state?.tempo ?? this.record.tempo) === 'blocked' &&
      this.rv?.send({ type: 'reply', text })
    ) {
      return true
    }
    if (this.pty) {
      const asPaste = this.dispatch.launch.mode !== 'exec'
      this.replyChain = this.replyChain.then(
        () =>
          new Promise<void>(resolve => {
            this.pty?.write(asPaste ? `\x1B[200~${text}\x1B[201~` : text)
            setTimeout(
              (done: () => void) => {
                this.pty?.write('\r')
                done()
              },
              10,
              resolve,
            )
          }),
      )
      return true
    }
    return this.rv?.send({ type: 'reply', text }) ?? false
  }

  /** Pass the session the terminal of its attached client, or none. */
  sendAttacherCaps(caps: AttacherCaps | null): boolean {
    return this.rv?.send({ type: 'attacher-caps', caps }) ?? false
  }

  kill(
    signal: NodeJS.Signals = 'SIGTERM',
    outcome: SettledOutcome = 'killed',
    detail?: string,
  ): void {
    if (this.phase.kind === 'retired') return
    this.killOutcome = outcome
    if (detail) this.patch({ detail })
    this.transitionTo({ kind: 'retiring', reason: 'reap' })
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    if (this.unverifiedSock) {
      void sendPtyKill(this.unverifiedSock).finally(() =>
        this.settle(this.killOutcome),
      )
      return
    }
    if (this.pty) {
      try {
        this.pty.kill(signal)
      } catch {}
    } else if (this.record.pid && !this.pidRecycled()) {
      try {
        process.kill(-this.record.pid, signal)
      } catch {
        try {
          process.kill(this.record.pid, signal)
        } catch {}
      }
    }
    if (!this.pty) this.settle(this.killOutcome)
  }

  /** Let go of the worker; its process keeps running. */
  stop(): void {
    if (this.phase.kind === 'retiring' && this.phase.reason === 'reap') {
      this.settle(this.killOutcome)
    } else if (
      this.phase.kind === 'retiring' &&
      this.phase.reason === 'grace'
    ) {
      this.settle('done')
    } else if (this.phase.kind !== 'retired') {
      this.transitionTo({ kind: 'retiring', reason: 'stop' })
    }
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    this.clearLiveness()
    this.offData?.dispose()
    this.offExit?.dispose()
    this.execTracker?.dispose()
    this.execTracker = undefined
    this.pty?.dispose()
    this.pty = undefined
  }

  private async doSpawn(reattachEnv?: Record<string, string>): Promise<void> {
    this.attempt++
    this.workerReady = false
    this.resizeDeferred = false
    this.ringSpawnMark = this.ring.length
    this.lastSpawnAt = Date.now()
    const dispatch = this.dispatch
    const jobDir = getJobDir(dispatch.short)
    await mkdir(jobDir, { recursive: true }).catch(() => {})
    // An exec job gets no login snapshot
    const authSnapshotPath =
      dispatch.launch.mode === 'exec'
        ? undefined
        : await writeAuthSnapshot(dispatch.short, this.getAuthSnapshot?.())
    const sourceSessionId =
      dispatch.launch.mode === 'resume' ? dispatch.launch.sessionId : undefined
    let hasTranscript = false
    let sourceMissing = false
    let sessionId = dispatch.sessionId
    let respawnFlags = dispatch.respawnFlags
    if (this.attempt > 1) {
      // The job record follows session switches and changes made since dispatch
      const state = await readJobState(jobDir)
      sessionId = state?.resumeSessionId ?? dispatch.sessionId
      respawnFlags = state?.respawnFlags ?? dispatch.respawnFlags
      const cwd = await canonicalizePath(dispatch.cwd)
      const transcriptPath = join(getProjectDir(cwd), `${sessionId}.jsonl`)
      hasTranscript = await hasConversationMessages(transcriptPath)
      sourceMissing =
        !hasTranscript &&
        sourceSessionId !== undefined &&
        !(await hasConversationMessages(
          join(getProjectDir(cwd), `${sourceSessionId}.jsonl`),
        ))
      // A transcript without any message would stop the restart
      if (!hasTranscript) await unlink(transcriptPath).catch(() => {})
    }
    if (
      this.phase.kind === 'retiring' ||
      this.phase.kind === 'retired' ||
      this.record.outcome
    ) {
      return
    }
    if (sourceMissing) {
      this.patch({
        state: 'crashed',
        detail: `source session ${sourceSessionId} not found`,
      })
      return this.settle('crashed')
    }
    if (!this.spawnPty) {
      this.patch({
        state: 'crashed',
        detail: 'Bun.Terminal unavailable (running under Node?)',
      })
      logEvent('tengu_bg_pty_unavailable', {
        short: this.dispatch
          .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return this.settle('crashed')
    }
    const args = buildWorkerArgs(
      dispatch,
      this.attempt,
      hasTranscript,
      sessionId,
      respawnFlags,
    )
    const env = buildWorkerEnv(
      dispatch,
      jobDir,
      authSnapshotPath,
      this.rvSockPath ?? getDaemonRvSockPath(dispatch.short),
    )
    if (this.attempt > 1 && hasTranscript) {
      env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = '1'
    }
    if (reattachEnv) Object.assign(env, reattachEnv)
    const cols = this.ptyCols || (dispatch.cols ?? 200)
    const rows = this.ptyRows || (dispatch.rows ?? 50)
    let pty: PtyHandle
    try {
      // An exec job runs its command, not this binary
      const { cmd, prefixArgs } =
        dispatch.launch.mode === 'exec'
          ? { cmd: dispatch.launch.cmd, prefixArgs: [] }
          : getRelaunchCommand({ pinToCurrentBinary: true })
      pty = this.spawnPty(cmd, [...prefixArgs, ...args], {
        cols,
        rows,
        cwd: dispatch.cwd,
        env,
        ptySock: this.ptySockPath ?? getDaemonPtySockPath(dispatch.short),
        short: dispatch.short,
      })
    } catch (error) {
      // ENOENT ends the job as crashed instead of respawning it: the working
      // directory is gone, or else the binary was deleted (for an exec job, its
      // command is not found)
      if (isENOENT(error)) {
        const cwdExists = await access(dispatch.cwd).then(
          () => true,
          () => false,
        )
        if (this.record.outcome) return
        if (!cwdExists) {
          const detail = `working directory no longer exists: ${dispatch.cwd}`
          logEvent('tengu_bg_spawn_cwd_gone', {
            short: this.dispatch
              .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            attempt: this.attempt,
          })
          this.patch({ state: 'crashed', detail })
          const notice = `\r\n\x1b[2m[${detail} — this job cannot be respawned]\x1b[0m\r\n`
          this.pushRing(notice)
          this.onStream.emit(notice)
          return this.settle('crashed')
        }
        const detail =
          dispatch.launch.mode === 'exec'
            ? `${dispatch.launch.cmd}: command not found`
            : 'daemon binary was deleted (upgrade in progress) — run your command again to use the new version'
        logEvent('tengu_bg_spawn_binary_gone', {
          short: this.dispatch
            .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          attempt: this.attempt,
        })
        this.patch({ state: 'crashed', detail })
        const notice = `\r\n\x1b[2m[${detail}]\x1b[0m\r\n`
        this.pushRing(notice)
        this.onStream.emit(notice)
        return this.settle('crashed')
      }
      return this.scheduleRespawn(errorMessage(error))
    }
    // An exec job never connects over rendezvous, so it counts as ready
    if (dispatch.launch.mode === 'exec') {
      this.execTracker?.dispose()
      this.execTracker = createExecTracker(jobDir)
      this.workerReady = true
    }
    // Windows has no PTY socket directory to find hosts by
    if (getPlatform() === 'windows') {
      void writeFile(getPtyPidPath(dispatch.short), String(pty.pid)).catch(
        () => {},
      )
    }
    this.wirePty(pty)
    this.rv?.close()
    this.rv = undefined
    this.lastRvHeartbeat = undefined
    this.stalledLogged = false
    this.connectRv()
    this.patch({
      pid: pty.pid,
      attempt: this.attempt,
      state: this.attempt > 1 ? 'resuming' : 'running',
      detail: '',
      cliVersion: MACRO.VERSION,
    })
    logEvent('tengu_bg_worker_spawn', {
      short: this.dispatch
        .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      attempt: this.attempt,
      source: this.dispatch
        .source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      launch_mode: this.dispatch.launch
        .mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    void getProcessStartTimeAsync(pty.pid, { skipCache: true }).then(procStart => {
      if (
        !procStart ||
        this.record.pid !== pty.pid ||
        this.isDetached ||
        this.record.outcome
      ) {
        return
      }
      this.procStart = procStart
      this.patch({ pid: pty.pid })
    })
  }

  private wirePty(pty: PtyHandle): void {
    this.pty = pty
    this.transitionTo({ kind: 'running' })
    this.decModes = createDecModeTracker()
    pty.onResume?.(() => {
      this.rv?.send({ type: 'repaint' })
    })
    this.offData = pty.onData(data => {
      // The roster records the modes the session has on
      if (this.decModes.feed(data) && this.record.pid) {
        this.onState.emit({ pid: this.record.pid })
      }
      this.execTracker?.feed(data)
      // The replay buffer drops detach sequences
      this.pushRing(
        data.includes(DAEMON_DETACH_SEQUENCE)
          ? data.replaceAll(DAEMON_DETACH_SEQUENCE, '')
          : data,
      )
      this.onStream.emit(data)
    })
    let exited = false
    this.offExit = pty.onExit(({ exitCode, signal }) => {
      if (exited) return
      exited = true
      this.offData?.dispose()
      this.execLastLine = this.execTracker?.lastLine
      this.execTracker?.dispose()
      this.execTracker = undefined
      this.pty = undefined
      this.onExit(exitCode, signal)
    })
  }

  private pushRing(data: string): void {
    this.ring.push(data)
    this.ringBytes += data.length
    if (this.ringBytes > PTY_RING_BYTES * 1.25 && this.ring.length > 1) {
      let dropCount = 0
      let dropBytes = 0
      while (
        this.ringBytes - dropBytes > PTY_RING_BYTES &&
        dropCount < this.ring.length - 1
      ) {
        dropBytes += this.ring[dropCount]!.length
        dropCount++
      }
      this.ring.splice(0, dropCount)
      this.ringBytes -= dropBytes
      this.ringSpawnMark = Math.max(0, this.ringSpawnMark - dropCount)
    }
  }

  private patch(changes: Partial<BgWorkerRecord>): void {
    Object.assign(this.record, changes)
    this.onState.emit(changes)
  }

  private onExit(code: number, signal?: string): void {
    if (this.isDetached) return
    if (this.phase.kind === 'retired') return
    const uptimeMs = this.lastSpawnAt
      ? Date.now() - this.lastSpawnAt
      : undefined
    // A claimed or adopted process has no start time here and is not counted
    const fastCrash =
      uptimeMs !== undefined && uptimeMs < FAST_CRASH_WINDOW_MS && code !== 0
    if (fastCrash) {
      this.fastCrashStreak++
    } else {
      this.fastCrashStreak = 0
    }
    const crashLooping = this.fastCrashStreak >= 3,
      // What a process that never connected printed last is quoted with the cause
      output = this.workerReady ? undefined : this.preInitErrorTail(),
      exitCause =
        code !== 0
          ? readAndClearBgExitCause(getJobDir(this.dispatch.short))
          : undefined,
      // A fast crash with the same exit cause as the one before it
      repeatedCause =
        fastCrash && !!exitCause && exitCause === this.lastExitCause
    this.lastExitCause = fastCrash ? exitCause : undefined
    const suffix = output ? ` — ${output}` : exitCause ? ` — ${exitCause}` : ''
    // An exec job stopped from its terminal
    const interrupted =
      this.dispatch.launch.mode === 'exec' &&
      (signal === 'SIGINT' || signal === 'SIGQUIT')
    // The outcome this exit leads to, when it ends the worker
    let outcome: SettledOutcome | undefined
    if (this.phase.kind === 'retiring' && this.phase.reason === 'reap') {
      outcome = this.killOutcome
    } else if (
      this.phase.kind === 'retiring' &&
      this.phase.reason === 'grace'
    ) {
      outcome = 'done'
    } else if (this.phase.kind === 'upgrading') {
      outcome = undefined
    } else if (code === 0) {
      outcome = 'done'
    } else if (this.dispatch.launch.mode === 'exec') {
      outcome = interrupted ? 'killed' : 'crashed'
    } else if (
      (!this.workerReady && (this.attempt >= 2 || output)) ||
      crashLooping ||
      repeatedCause ||
      this.attempt >= MAX_ATTEMPTS
    ) {
      outcome = 'crashed'
    }
    logEvent('tengu_bg_worker_exit', {
      short: this.dispatch
        .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      code: code ?? undefined,
      signal: signal as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      attempt: this.attempt,
      procUptimeMs: uptimeMs,
      source: this.dispatch
        .source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      launch_mode: this.dispatch.launch
        .mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      outcome:
        outcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      exitCause:
        exitCause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (this.phase.kind === 'retiring') {
      return this.settle(
        this.phase.reason === 'reap' ? this.killOutcome : 'done',
      )
    }
    if (this.phase.kind === 'upgrading') {
      this.transitionTo({ kind: 'spawning' })
      this.attempt = 1
      this.fastCrashStreak = 0
      this.lastExitCause = undefined
      this.patch({ pid: 0, state: 'starting', detail: 'upgrading' })
      this.procStart = undefined
      void this.buildBridgeReattachEnvFromState().then(env =>
        this.doSpawn(env),
      )
      return
    }
    if (code === 0) {
      // An exec job shows what it printed last
      if (this.dispatch.launch.mode === 'exec') {
        this.patch({ detail: this.execLastLine || '(no output)' })
      }
      return this.settle('done')
    }
    const cause = signal ? `${signal} (${code})` : `exit ${code}`
    // A failed exec job is not run again
    if (this.dispatch.launch.mode === 'exec') {
      const lastLine = this.execLastLine
      this.patch({
        state: interrupted ? 'stopped' : 'crashed',
        detail: lastLine ? `${cause} — ${lastLine}` : `${cause}${suffix}`,
      })
      return this.settle(interrupted ? 'killed' : 'crashed')
    }
    // A process that exits before the session connects is not tried again when
    // it printed anything, or when it was a restart
    if (!this.workerReady && (this.attempt >= 2 || output)) {
      this.patch({ state: 'crashed', detail: `${cause} before init${suffix}` })
      return this.settle('crashed')
    }
    if (crashLooping || repeatedCause) {
      this.patch({
        state: 'crashed',
        detail: repeatedCause
          ? `${cause} ×${this.attempt}${suffix}`
          : `${cause} within ${FAST_CRASH_WINDOW_MS / 1000}s of spawn ×${this.fastCrashStreak}${suffix}`,
      })
      return this.settle('crashed')
    }
    this.scheduleRespawn(`${cause}${suffix}`)
  }

  /** What lets the next process continue the Remote Control session. */
  private async buildBridgeReattachEnvFromState() {
    const state = await readJobState(getJobDir(this.dispatch.short)).catch(
      () => null,
    )
    if (!state) return
    return bridgeReattachEnv(state.bridgeSessionId, state.bridgeSessionSeq)
  }

  private scheduleRespawn(reason: string): void {
    if (this.attempt >= MAX_ATTEMPTS) {
      logEvent('tengu_bg_respawn_exhausted', {
        short: this.dispatch
          .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        attempts: this.attempt,
      })
      this.patch({ state: 'crashed', detail: reason })
      return this.settle('crashed')
    }
    if (this.phase.kind === 'running') this.transitionTo({ kind: 'spawning' })
    this.patch({ pid: 0, state: 'crashed', detail: `${reason}; respawning` })
    this.procStart = undefined
    // Shown to attached clients and kept for later ones
    const notice = `\r\n\x1B[2m[worker crashed (${reason}) — respawning…]\x1B[0m\r\n`
    this.pushRing(notice)
    this.onStream.emit(notice)
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (this.phase.kind !== 'retiring' && this.phase.kind !== 'retired') {
        void this.doSpawn()
      }
    }, RESPAWN_DELAY_MS)
    this.backoffTimer.unref()
  }

  private settle(outcome: SettledOutcome): void {
    if (this.record.outcome) return
    logEvent('tengu_bg_settle', {
      short: this.dispatch
        .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      outcome:
        outcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      uptimeMs: Date.now() - this.record.startedAt,
      attempt: this.attempt,
    })
    this.transitionTo({ kind: 'retired', outcome })
    this.clearLiveness()
    this.patch({ outcome, settledAt: Date.now(), tempo: 'idle' })
    this.onSettle.emit(outcome)
  }

  private connectRv(): void {
    if (this.rv || this.isDetached || this.record.outcome) return
    // An exec job has no rendezvous; only its pid is polled
    if (this.dispatch.launch.mode === 'exec') {
      this.startPidPoll()
      return
    }
    this.rv = connectRendezvous(
      this.rvSockPath ?? getDaemonRvSockPath(this.dispatch.short),
      message => {
        if (message.type === 'heartbeat') this.lastRvHeartbeat = Date.now()
        else if (message.type === 'done') this.settle(message.outcome)
        else if (message.type === 'state') this.patch(message.patch)
        else if (message.type === 'detach-request') {
          this.onStream.emit(buildDetachSequence(message.msg))
        } else if (message.type === 'repaint-done') this.onRepaintDone.emit()
      },
      () => void this.checkPid(),
      () => {
        this.workerReady = true
        if (this.resizeDeferred) {
          this.resizeDeferred = false
          this.resize(this.ptyCols, this.ptyRows)
        }
        // The latest attacher's terminal is the one the session goes by
        if (this.attachers.size > 0) {
          const latest = [...this.attachers.values()].at(-1)!
          this.sendAttacherCaps(latest.caps ?? null)
        } else {
          this.sendAttacherCaps(null)
        }
      },
    )
    this.startPidPoll()
  }

  private startPidPoll(): void {
    if (this.pidPoll) return
    this.lastCheckPidAt = Date.now()
    this.pidPoll = setInterval(() => void this.checkPid(true), PID_POLL_MS)
    this.pidPoll.unref()
  }

  private pidRecycled(): boolean {
    if (!this.procStart || !this.record.pid) return false
    const current = getProcessStartTime(this.record.pid)
    return current !== undefined && current !== this.procStart
  }

  private async pidRecycledAsync(): Promise<boolean> {
    if (!this.procStart || !this.record.pid) return false
    const current = await getProcessStartTimeAsync(this.record.pid)
    return current !== undefined && current !== this.procStart
  }

  private pidPollTick = 0

  private async checkPid(fromPoll = false): Promise<void> {
    if (this.record.outcome || !this.record.pid) return
    // A gap of more than three polls since the last check means the process
    // was suspended (sleep, App Nap): the heartbeat is not judged this time
    const sinceLastCheck = Date.now() - this.lastCheckPidAt
    this.lastCheckPidAt = Date.now()
    const resumedFromSleep = sinceLastCheck > PID_POLL_MS * 3
    if (resumedFromSleep && this.lastRvHeartbeat !== undefined)
      this.lastRvHeartbeat = Date.now()
    // With a PTY host, its client reports the exit
    if (!this.pty) {
      try {
        process.kill(this.record.pid, 0)
      } catch (error) {
        const code = getErrnoCode(error)
        if (code === 'ESRCH' || code === 'EPERM') {
          this.logVanished(false, fromPoll)
          this.settle(this.isKilling ? 'killed' : 'crashed')
        }
        return
      }
    }
    const heartbeatAt = this.lastRvHeartbeat
    if (
      !resumedFromSleep &&
      !this.stalledLogged &&
      heartbeatAt !== undefined &&
      Date.now() - heartbeatAt > HEARTBEAT_STALL_MS
    ) {
      const state = await readJobState(getJobDir(this.dispatch.short))
      // Reported once per stall; the process is left running
      if (
        !this.stalledLogged &&
        (state?.tempo ?? this.record.tempo) === 'active'
      ) {
        this.stalledLogged = true
        logEvent('tengu_bg_worker_stalled', {
          short: this.dispatch
            .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          sinceMs: Date.now() - heartbeatAt,
        })
      }
    }
    if (this.pty) return
    // The poll reads the start time on every 12th tick only
    if (fromPoll && this.pidPollTick++ % 12 !== 0) return
    if (await this.pidRecycledAsync()) {
      // Settled, or a PTY attached, while the start time was read
      if (this.record.outcome || this.pty) return
      this.logVanished(true, fromPoll)
      this.settle(this.isKilling ? 'killed' : 'crashed')
    }
  }

  private logVanished(recycled: boolean, fromPoll: boolean): void {
    if (this.isKilling) return
    logEvent('tengu_bg_worker_vanished', {
      short: this.dispatch
        .short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      recycled,
      fromPoll,
      uptimeMs: Date.now() - this.record.startedAt,
    })
  }

  private clearLiveness(): void {
    if (this.pidPoll) {
      clearInterval(this.pidPoll)
      this.pidPoll = null
    }
    this.rv?.close()
    this.rv = undefined
    this.lastRvHeartbeat = undefined
    this.stalledLogged = false
  }
}
