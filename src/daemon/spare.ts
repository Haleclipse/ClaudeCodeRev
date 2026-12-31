// A pre-warmed spare host for background sessions. The supervisor starts it
// ahead of time, and a dispatch claims it over its claim socket instead of
// starting a new process.

import { randomBytes } from 'crypto'
import { unlinkSync } from 'fs'
import { mkdir, readdir, unlink } from 'fs/promises'
import { connect, type Socket } from 'net'
import { join } from 'path'
import { withFeatureHealth } from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { isInBundledMode } from '../utils/bundledMode.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import { sleep } from '../utils/sleep.js'
import { jsonStringify } from '../utils/slowOperations.js'
import type { AuthSnapshot } from './authManager.js'
import { applyClaim, type ClaimMessage, receiveClaim } from './bgClaim.js'
import {
  BgWorker,
  type PtySpawner,
  STRIPPED_ENV_VARS,
  writeAuthSnapshot,
} from './bgWorker.js'
import {
  getDaemonSpareClaimSockPath,
  getDaemonSpareDir,
  getDaemonSparePtySockPath,
  getPtyErrorPath,
} from './paths.js'
import type { Dispatch } from './protocol.js'
import { encodeControlFrame } from './ptyProtocol.js'
import { setBgExitCause } from './workerExitCause.js'

export type SpareHost = {
  hostPid: number
  ptySock: string
  claimSock: string
  startedAt: number
  cliVersion: string
  dispose(): void
}

/**
 * `--bg-spare <claim sock>`: load the CLI ahead of time, wait for a claim on
 * the socket, then run as that session. Exits when the PTY host is gone.
 */
export async function runBgSpare(argv: string[]): Promise<void> {
  const claimSock = argv[0]
  if (!claimSock) {
    process.stderr.write('[bg-spare] missing claim sock path\n')
    process.exit(2)
  }
  const mainModule = import('../main.js'),
    removeClaimSock = () => {
      try {
        unlinkSync(claimSock)
      } catch {}
    },
    onSignal = () => {
      removeClaimSock()
      process.exit(0)
    },
    onUncaughtException = (error: unknown) => {
      removeClaimSock()
      process.stderr.write(
        `[bg-spare] uncaughtException: ${errorMessage(error)}\n`,
      )
      setBgExitCause('spare_uncaught')
      process.exit(1)
    },
    parentPid = process.ppid,
    parentCheck = setInterval(
      (initialPpid: number, cleanup: () => void) => {
        if (process.ppid !== initialPpid) {
          cleanup()
          process.exit(0)
        }
      },
      2000,
      parentPid,
      removeClaimSock,
    )
  parentCheck.unref()
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
    process.on(signal, onSignal)
  }
  process.on('uncaughtException', onUncaughtException)
  const stopWaiting = () => {
    clearInterval(parentCheck)
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
      process.off(signal, onSignal)
    }
    process.off('uncaughtException', onUncaughtException)
  }
  let claim: ClaimMessage
  try {
    claim = await receiveClaim(claimSock)
  } catch (error) {
    removeClaimSock()
    process.stderr.write(
      `[bg-spare] claim recv failed: ${errorMessage(error)}\n`,
    )
    setBgExitCause('spare_claim_recv')
    process.exit(1)
  }
  stopWaiting()
  try {
    await mainModule
    await applyClaim(claim, mainModule)
  } catch (error) {
    const name =
      getErrnoCode(error) ?? (error instanceof Error ? error.name : 'Error')
    // Into the job directory of the claimed session
    setBgExitCause('spare_postclaim:' + name, claim.env.CLAUDE_JOB_DIR)
    process.stderr.write(
      `[bg-spare] post-claim init failed: ${errorMessage(error)}\n`,
    )
    throw error
  }
}

/**
 * Start a spare: a PTY host running `--bg-spare`, its sockets named by a fresh
 * id. Null on Windows.
 */
export async function spawnSpare(options: {
  log: (message: string) => void
  /** Runs once the host process has exited. */
  onExit: () => void
}): Promise<SpareHost | null> {
  if (getPlatform() === 'windows') return null
  return withFeatureHealth('daemon_bg_spare_refill', async () => {
    const id = randomBytes(4).toString('hex'),
      ptySock = getDaemonSparePtySockPath(id),
      claimSock = getDaemonSpareClaimSockPath(id)
    await mkdir(getDaemonSpareDir(), { recursive: true, mode: 0o700 }).catch(
      () => {},
    )
    await unlink(ptySock).catch(() => {})
    await unlink(claimSock).catch(() => {})
    const [file, ...prefixArgs] = getWorkerExecutablePath(),
      host = Bun.spawn(
        [
          file!,
          ...prefixArgs,
          '--bg-pty-host',
          ptySock,
          '200',
          '50',
          '--',
          file!,
          ...prefixArgs,
          '--bg-spare',
          claimSock,
        ],
        {
          cwd: getDaemonSpareDir(),
          env: buildSpareEnv(),
          stdio: ['ignore', 'ignore', 'ignore'],
          detached: true,
          windowsHide: true,
        },
      )
    host.unref()
    const spare = {
      hostPid: host.pid,
      ptySock,
      claimSock,
      startedAt: Date.now(),
      cliVersion: MACRO.VERSION,
      dispose() {
        try {
          host.kill('SIGTERM')
        } catch {}
      },
    }
    void host.exited.then(() => {
      unlink(ptySock).catch(() => {})
      unlink(claimSock).catch(() => {})
      unlink(getPtyErrorPath(ptySock)).catch(() => {})
      options.onExit()
    })
    options.log(`bg spare spawned host pid=${host.pid}`)
    return spare
  })
}

/**
 * The supervisor's environment without what a worker is not given, marked as a
 * background session. On macOS the inherited OAuth token is dropped too.
 */
function buildSpareEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of STRIPPED_ENV_VARS) delete env[name]
  if (getPlatform() === 'macos') delete env.CLAUDE_CODE_OAUTH_TOKEN
  Object.assign(env, {
    CLAUDE_CODE_SESSION_KIND: 'bg',
    CLAUDE_BG_BACKEND: 'daemon',
    CLAUDE_ENABLE_STREAM_WATCHDOG: '1',
    FORCE_COLOR: '3',
    COLORTERM: 'truecolor',
    BROWSER: 'true',
  })
  return env
}

/**
 * Make the spare the worker of `dispatch`. The claim is sent after the worker
 * is returned; a spare that does not take it is told to terminate.
 */
export function claimSpare(
  dispatch: Dispatch,
  spare: SpareHost,
  spawnPty: PtySpawner | undefined,
  getAuthSnapshot?: () => AuthSnapshot | undefined,
): BgWorker {
  const worker = BgWorker.claim(dispatch, {
    pid: spare.hostPid,
    ptySockPath: spare.ptySock,
    spawnPty,
    getAuthSnapshot,
  })
  // The login snapshot is written first; the claim goes out without it when the
  // write fails
  void writeAuthSnapshot(dispatch.short, getAuthSnapshot?.())
    .then(authSnapshotPath =>
      sendClaimWithRetry(
        spare.claimSock,
        buildClaim(dispatch, authSnapshotPath),
      ),
    )
    .catch(error => {
      logEvent('tengu_bg_sendclaim_failed', {
        short:
          dispatch.short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        errno: getErrnoCode(
          error,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error: errorMessage(error).slice(
          0,
          100,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logForDebugging(`[bg-spare] send-claim failed: ${errorMessage(error)}`, {
        level: 'warn',
      })
      const socket = connect(spare.ptySock)
      socket.on('error', () => {})
      socket.once('connect', () => {
        socket.write(encodeControlFrame({ t: 'kill', sig: 'SIGTERM' }))
        socket.end()
      })
    })
  return worker
}

function buildClaim(
  dispatch: Dispatch,
  authSnapshotPath: string | undefined,
): ClaimMessage {
  const { env, argv } = BgWorker.buildClaimFrame(dispatch, authSnapshotPath)
  return { cwd: dispatch.cwd, env, argv, sessionId: dispatch.sessionId }
}

/** Delays between attempts to send a claim. */
const CLAIM_RETRY_DELAYS_MS = [
  50, 100, 150, 200, 250, 300, 400, 500, 500, 500,
]

/** Retry while the spare is not listening yet, for up to 5 seconds. */
async function sendClaimWithRetry(
  sockPath: string,
  claim: ClaimMessage,
): Promise<void> {
  const startedAt = Date.now()
  const timeoutMs = 5000
  for (let attempt = 0; ; attempt++) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('send-claim timeout')
    }
    try {
      await sendClaim(sockPath, claim)
      return
    } catch (error) {
      const code = getErrnoCode(error)
      if (
        !(code === 'ENOENT' || code === 'ECONNREFUSED') ||
        attempt >= CLAIM_RETRY_DELAYS_MS.length
      ) {
        throw error
      }
      await sleep(CLAIM_RETRY_DELAYS_MS[attempt] ?? 500)
    }
  }
}

function sendClaim(sockPath: string, claim: ClaimMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(sockPath)
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.end(jsonStringify(claim) + '\n', () => resolve())
    })
  })
}

/**
 * Terminate the spare hosts no worker runs on, and remove the claim sockets and
 * the error files left without a PTY socket.
 */
export async function reapOrphanSpares(
  workers: Map<string, BgWorker>,
  log: (message: string) => void,
): Promise<void> {
  if (getPlatform() === 'windows') return
  const inUse = new Set<string>()
  for (const worker of workers.values()) {
    const sock = worker.rosterEntry().ptySock
    if (sock) inUse.add(sock)
  }
  const files = await readdir(getDaemonSpareDir()).catch(() => [] as string[])
  let reaped = 0
  for (const file of files) {
    if (!file.endsWith('.pty.sock')) continue
    const sockPath = join(getDaemonSpareDir(), file)
    if (inUse.has(sockPath)) continue
    reaped++
    const socket = connect(sockPath)
    socket.on('error', () => {
      unlink(sockPath).catch(() => {})
    })
    socket.once('connect', () => {
      socket.resume()
      socket.write(encodeControlFrame({ t: 'kill', sig: 'SIGTERM' }))
      socket.end()
      setTimeout(
        (stale: Socket) => stale.destroy(),
        2000,
        socket,
      ).unref()
    })
  }
  for (const file of files) {
    if (file.endsWith('.pty.sock.err')) {
      const sockName = file.slice(0, -4)
      if (!files.includes(sockName)) {
        unlink(join(getDaemonSpareDir(), file)).catch(() => {})
      }
    }
    if (file.endsWith('.claim.sock')) {
      unlink(join(getDaemonSpareDir(), file)).catch(() => {})
    }
  }
  if (reaped) log(`bg orphan-spare reap: ${reaped}`)
}

/** The command of a worker: the running binary, plus the script without one. */
function getWorkerExecutablePath(): string[] {
  return isInBundledMode()
    ? [process.execPath]
    : [process.execPath, process.argv[1]!]
}
