import { feature } from 'bun:bundle'
import { statSync } from 'fs'
import { chmod, mkdir, readdir, readFile, unlink, writeFile } from 'fs/promises'
import { basename, join } from 'path'
import { z } from 'zod'
import {
  getOriginalCwd,
  getSessionId,
  onOriginalCwdChange,
  onSessionSwitch,
} from '../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage, isENOENT, isFsInaccessible } from './errors.js'
// Side-effect import; no visible usage.
import './execFileNoThrow.js'
import {
  getProcessStartTimeAsync,
  isProcessRunning,
} from './genericProcessUtils.js'
import { lazySchema } from './lazySchema.js'
import { getPlatform } from './platform.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import { getAgentId } from './teammate.js'
import { withResolvers } from './withResolvers.js'

export type SessionKind = 'interactive' | 'bg' | 'daemon' | 'daemon-worker'
export type SessionStatus = 'busy' | 'shell' | 'idle' | 'waiting'

/** Written to the PID file as `peerProtocol`. */
const PEER_PROTOCOL_VERSION = 1

/** The fields of a PID file needed to report a session that never exited. */
const sessionRecordSchema = lazySchema(() =>
  z.object({
    pid: z.number(),
    sessionId: z.string(),
    cwd: z.string().optional(),
    startedAt: z.number(),
    version: z.string().optional(),
    kind: z.enum(['interactive', 'bg', 'daemon', 'daemon-worker']),
  }),
)

// Interactive sessions whose PID files were left behind, newest first.
// Collected once, by the first sweep of this process.
const uncleanExits: z.infer<ReturnType<typeof sessionRecordSchema>>[] = []
let uncleanExitsCollected = false

function getSessionsDir(): string {
  return join(getClaudeConfigHomeDir(), 'sessions')
}

/**
 * Kind override from env. Set by the spawner (`claude --bg`, daemon
 * supervisor) so the child can register without the parent having to
 * write the file for it — cleanup-on-exit wiring then works for free.
 * Gated so the env-var string is DCE'd from external builds.
 */
export function envSessionKind(): SessionKind | undefined {
  if (feature('BG_SESSIONS')) {
    const k = process.env.CLAUDE_CODE_SESSION_KIND
    if (k === 'bg' || k === 'daemon' || k === 'daemon-worker') return k
  }
  return undefined
}

/**
 * True when this REPL is running inside a `claude --bg` tmux session.
 * Exit paths (/exit, ctrl+c, ctrl+d) should detach the attached client
 * instead of killing the process.
 */
export function isBgSession(): boolean {
  return envSessionKind() === 'bg'
}

/** Whether this background session is run by the daemon (not tmux). */
export function isDaemonBgBackend(): boolean {
  return process.env.CLAUDE_BG_BACKEND === 'daemon'
}

// A file in the sessions directory whose recent mtime means the agents view is
// open
const FLEETVIEW_HEARTBEAT_FILE = '.fleetview-heartbeat'
const FLEETVIEW_HEARTBEAT_FRESH_MS = 5000
let heartbeatCache: { at: number; value: boolean } | undefined

export async function removeFleetViewHeartbeat(): Promise<void> {
  try {
    await unlink(join(getSessionsDir(), FLEETVIEW_HEARTBEAT_FILE))
  } catch {}
}

/** Whether the heartbeat file is fresh. The answer is cached for a second. */
export function isFleetViewWatching(): boolean {
  const now = Date.now()
  if (heartbeatCache && now - heartbeatCache.at < 1000) {
    return heartbeatCache.value
  }
  let value = false
  try {
    const { mtimeMs } = statSync(
      join(getSessionsDir(), FLEETVIEW_HEARTBEAT_FILE),
    )
    value = now - mtimeMs < FLEETVIEW_HEARTBEAT_FRESH_MS
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[concurrentSessions] heartbeat stat failed: ${errorMessage(error)}`,
      )
    }
  }
  heartbeatCache = { at: now, value }
  return value
}

/**
 * Write a PID file for this session and register cleanup.
 *
 * Registers all top-level sessions — interactive CLI, SDK (vscode, desktop,
 * typescript, python, -p), bg/daemon spawns — so `claude ps` sees everything
 * the user might be running. Skips only teammates/subagents, which would
 * conflate swarm usage with genuine concurrency and pollute ps with noise.
 *
 * Returns true if registered, false if skipped.
 * Errors logged to debug, never thrown.
 */
export async function registerSession(): Promise<boolean> {
  if (getAgentId() != null) return false

  // PID file updates made while registering wait until the file is written
  const registration = withResolvers<void>()
  pidFileWriteQueue = registration.promise

  const kind: SessionKind = envSessionKind() ?? 'interactive'
  const dir = getSessionsDir()
  const pidFile = join(dir, `${process.pid}.json`)

  registerCleanup(async () => {
    try {
      await unlink(pidFile)
    } catch {
      // ENOENT is fine (already deleted or never written)
    }
  })

  try {
    // Always undefined here
    const tmux: string | undefined = undefined
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    await writeFile(
      pidFile,
      jsonStringify({
        pid: process.pid,
        sessionId: getSessionId(),
        cwd: getOriginalCwd(),
        startedAt: Date.now(),
        procStart: await getProcessStartTimeAsync(process.pid),
        version: MACRO.VERSION,
        peerProtocol: PEER_PROTOCOL_VERSION,
        kind,
        entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
        ...(tmux && { tmux }),
        ...(feature('UDS_INBOX')
          ? { messagingSocketPath: process.env.CLAUDE_CODE_MESSAGING_SOCKET }
          : {}),
        ...(feature('BG_SESSIONS')
          ? {
              name: process.env.CLAUDE_CODE_SESSION_NAME,
              logPath: process.env.CLAUDE_CODE_SESSION_LOG,
              agent: process.env.CLAUDE_CODE_AGENT,
              // Name of the job directory, so a background job can be matched
              // to its process
              jobId:
                kind === 'bg' && process.env.CLAUDE_JOB_DIR
                  ? basename(process.env.CLAUDE_JOB_DIR)
                  : undefined,
            }
          : {}),
      }),
    )
    // --resume / /resume mutates getSessionId() via switchSession, and /clear
    // via regenerateSessionId. Without this, the PID file's sessionId goes
    // stale and `claude ps` sparkline reads the wrong transcript.
    onSessionSwitch(id => {
      void updatePidFile({ sessionId: id })
    })
    onOriginalCwdChange(cwd => {
      void updatePidFile({ cwd })
    })
    return true
  } catch (e) {
    logForDebugging(`[concurrentSessions] register failed: ${errorMessage(e)}`)
    return false
  } finally {
    registration.resolve()
  }
}

// Serializes read-modify-write cycles on the PID file so concurrent updates
// (e.g. session id and name changing together) don't drop each other's fields.
let pidFileWriteQueue: Promise<void> = Promise.resolve()

/**
 * Update this session's name in its PID registry file so ListPeers
 * can surface it. Best-effort: silently no-op if name is falsy, the
 * file doesn't exist (session not registered), or read/write fails.
 */
async function updatePidFile(patch: Record<string, unknown>): Promise<void> {
  const pidFile = join(getSessionsDir(), `${process.pid}.json`)
  const write = pidFileWriteQueue.then(async () => {
    try {
      const data = jsonParse(await readFile(pidFile, 'utf8')) as Record<
        string,
        unknown
      >
      await writeFile(pidFile, jsonStringify({ ...data, ...patch }))
    } catch (e) {
      logForDebugging(
        `[concurrentSessions] updatePidFile failed: ${errorMessage(e)}`,
      )
    }
  })
  pidFileWriteQueue = write
  await write
}

export async function updateSessionName(
  name: string | undefined,
): Promise<void> {
  if (!name) return
  await updatePidFile({ name, updatedAt: Date.now() })
}

/**
 * Record this session's Remote Control session ID so peer enumeration can
 * dedup: a session reachable over both UDS and bridge should only appear
 * once (local wins). Cleared on bridge teardown so stale IDs don't
 * suppress a legitimately-remote session after reconnect.
 */
export async function updateSessionBridgeId(
  bridgeSessionId: string | null,
): Promise<void> {
  await updatePidFile({ bridgeSessionId })
}

/**
 * Push live activity state for `claude ps`. Fire-and-forget from REPL's
 * status-change effect — a dropped write just means ps falls back to
 * transcript-tail derivation for one refresh. The job classifier also writes
 * its `state` / `detail` / `tempo` / `needs` here while FleetView is watching.
 */
export async function updateSessionActivity(patch: {
  status?: SessionStatus
  waitingFor?: string
  state?: string
  detail?: string
  tempo?: string
  needs?: string
}): Promise<void> {
  if (!feature('BG_SESSIONS')) return
  await updatePidFile({ ...patch, updatedAt: Date.now() })
}

/**
 * Count live concurrent CLI sessions (including this one).
 * Filters out stale PID files (crashed sessions) and deletes them.
 * Returns 0 on any error (conservative).
 */
export async function countConcurrentSessions(): Promise<number> {
  const dir = getSessionsDir()
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (e) {
    if (!isFsInaccessible(e)) {
      logForDebugging(`[concurrentSessions] readdir failed: ${errorMessage(e)}`)
    }
    return 0
  }

  let count = 0
  for (const file of files) {
    // Strict filename guard: only `<pid>.json` is a candidate. parseInt's
    // lenient prefix-parsing means `2026-03-14_notes.md` would otherwise
    // parse as PID 2026 and get swept as stale — silent user data loss.
    // See anthropics/claude-code#34210.
    if (!/^\d+\.json$/.test(file)) continue
    const pid = parseInt(file.slice(0, -5), 10)
    if (pid === process.pid) {
      count++
      continue
    }
    if (isProcessRunning(pid)) {
      count++
    } else if (getPlatform() !== 'wsl') {
      // Stale file from a crashed session — sweep it. Skip on WSL: if
      // ~/.claude/sessions/ is shared with Windows-native Claude (symlink
      // or CLAUDE_CONFIG_DIR), a Windows PID won't be probeable from WSL
      // and we'd falsely delete a live session's file. This is just
      // telemetry so conservative undercount is acceptable.
      const path = join(dir, file)
      const record = uncleanExitsCollected
        ? null
        : await readFile(path, 'utf8')
            .then(raw => sessionRecordSchema().safeParse(jsonParse(raw)))
            .catch(() => null)
      const removed = await unlink(path).then(
        () => true,
        () => false,
      )
      if (
        removed &&
        record?.success &&
        record.data.kind === 'interactive'
      ) {
        uncleanExits.push(record.data)
        logForDebugging(
          `Prior session exited uncleanly: ${record.data.sessionId} (v${record.data.version ?? '?'})`,
        )
        logEvent('tengu_unclean_exit', {
          session_age_sec: Math.round(
            (Date.now() - record.data.startedAt) / 1000,
          ),
          prior_version: (record.data.version ??
            'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          on_current_version: record.data.version === MACRO.VERSION,
          prior_session_id: record.data
            .sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }
    }
  }
  if (!uncleanExitsCollected) {
    uncleanExits.sort((a, b) => b.startedAt - a.startedAt)
    uncleanExitsCollected = true
  }
  return count
}
