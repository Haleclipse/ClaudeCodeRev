// Operations on background jobs: stop, list and probe, reply, attach, delete.
import { rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { attachToSession } from '../daemon/attach.js'
import { sendControlRequest } from '../daemon/link.js'
import { ensureDaemon } from '../daemon/onDemand.js'
import { DAEMON_PROTOCOL_VERSION } from '../daemon/protocol.js'
import { readRoster } from '../daemon/roster.js'
import { drainStdin } from '../ink/ink.js'
import { leaveAltScreenSequence } from '../ink/terminal.js'
import { cursorPosition } from '../ink/termio/csi.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { isSameProcessStart } from '../utils/genericProcessUtils.js'
import { findCanonicalGitRoot } from '../utils/git.js'
import { redactSecrets } from '../services/teamMemorySync/secretScanner.js'
import { sleep } from '../utils/sleep.js'
import { truncate } from '../utils/truncate.js'
import { listAllLiveSessions, sendToUdsSocket } from '../utils/udsClient.js'
import {
  getAgentWorktreeChanges,
  removeAgentWorktree,
} from '../utils/worktree.js'
import {
  getJobDir,
  isTerminalJobState,
  type JobState,
  readJobState,
  writeJobState,
} from './state.js'

/**
 * End the job's session through the daemon. When the daemon does not know the
 * job, a `bg` session process whose id starts with `short` is sent SIGTERM and
 * given 3 seconds to exit. `peer` records belong to other terminals and are
 * left alone.
 */
export async function stopJob(
  short: string,
  record?: { backend?: string },
): Promise<void> {
  if (record?.backend === 'peer') return
  let response = await sendControlRequest({
    proto: DAEMON_PROTOCOL_VERSION,
    op: 'kill',
    short,
  })
  for (
    let attempt = 0;
    !response.ok && response.code === 'ESTARTING' && attempt < 10;
    attempt++
  ) {
    await sleep(200)
    response = await sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'kill',
      short,
    })
  }
  if (!response.ok && response.code === 'ENOJOB') {
    for (const session of await listAllLiveSessions().catch(() => [])) {
      if (session.kind === 'bg' && session.sessionId?.startsWith(short)) {
        try {
          process.kill(session.pid, 'SIGTERM')
        } catch {}
        const deadline = Date.now() + 3000
        while ((await isWorkerAlive(session.pid)) && Date.now() < deadline) {
          await sleep(100)
        }
      }
    }
  }
}

/** Short ids of the jobs that are running: from the daemon, else the roster. */
export async function listLiveJobIds(): Promise<Set<string>> {
  const response = await sendControlRequest({
    proto: DAEMON_PROTOCOL_VERSION,
    op: 'list',
  })
  if (response.ok && response.op === 'list') {
    return new Set<string>(
      response.jobs.filter(job => !job.outcome).map(job => job.short),
    )
  }
  const roster = await readRoster({ silent: true }),
    workers = Object.entries(roster.workers),
    alive = await Promise.all(
      workers.map(([, worker]) =>
        isWorkerAlive(worker.pid, worker.procStart),
      ),
    )
  return new Set(
    workers.filter((_, i) => alive[i]).map(([short]) => short),
  )
}

export async function isJobAlive(short: string): Promise<boolean> {
  const response = await sendControlRequest({
    proto: DAEMON_PROTOCOL_VERSION,
    op: 'has',
    short,
  })
  if (response.ok && response.op === 'has') return response.alive
  const worker = (await readRoster({ silent: true })).workers[short]
  return (
    worker !== undefined &&
    (await isWorkerAlive(worker.pid, worker.procStart))
  )
}

async function isWorkerAlive(
  pid: number,
  procStart?: string,
): Promise<boolean> {
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = getErrnoCode(error)
    return code !== 'ESRCH' && code !== 'EPERM'
  }
  return isSameProcessStart(pid, procStart)
}

/** The state shown once a reply has been sent, before the job reacts. */
export function withPendingReply(state: JobState, text: string): JobState {
  return {
    ...state,
    detail: truncate(redactSecrets(text), 80, true),
    tempo: 'active',
    needs: undefined,
    output: null,
    updatedAt: new Date().toISOString(),
  }
}

/** Written into a job directory on attach; the session then generates a recap. */
export const RECAP_TRIGGER_FILE = 'recap.trigger'
export const JOB_NOT_RUNNING_MESSAGE =
  "That session isn't running — respawn it first"

/**
 * Send `text` to a job: over its UDS socket for a `peer` record, otherwise
 * through the daemon, after writing the pending state unless the caller passed
 * the state it already wrote. Returns null, or the error to show.
 */
export async function replyToJob(
  short: string,
  text: string,
  record?: { backend?: string; sock?: string },
  writtenState?: JobState,
): Promise<string | null> {
  if (record?.backend === 'peer') {
    if (!record.sock) {
      return "Can't send — that session is running in another terminal"
    }
    try {
      await sendToUdsSocket(record.sock, text)
      return null
    } catch (error) {
      return `Couldn't send to that session — ${errorMessage(error)}`
    }
  }
  const dir = getJobDir(short),
    state = writtenState ?? (await readJobState(dir)),
    [, response] = await Promise.all([
      writtenState || !state
        ? Promise.resolve()
        : writeJobState(dir, withPendingReply(state, text)),
      sendControlRequest({
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'reply',
        short,
        text,
      }),
    ])
  if (response.ok) {
    logEvent('tengu_bg_agent_action', {
      action: 'reply' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      agent: (state?.template ??
        'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      wasTerminal: state ? isTerminalJobState(state.state) : false,
      daemon: true,
    })
    return null
  }
  if (state && !writtenState) await writeJobState(dir, state).catch(() => {})
  if (response.code === 'ENOJOB') return JOB_NOT_RUNNING_MESSAGE
  if (response.code === 'ENOCONN') {
    return "Couldn't reach the daemon — it may be restarting. Press Enter to retry"
  }
  return `Couldn't send your message — ${response.error}`
}

export type AttachResult =
  | { kind: 'detached' }
  | { kind: 'error'; msg: string; orphaned?: boolean }

/**
 * Attach the terminal to a job. Starts the daemon when it cannot be reached,
 * waits for a respawning session and reconnects after a dropped connection.
 */
export async function attachToJob(short: string): Promise<AttachResult> {
  void writeFile(join(getJobDir(short), RECAP_TRIGGER_FILE), '').catch(
    () => {},
  )
  logForDebugging('[PERF:bg-attach-start]')
  drainStdin()
  const UNREACHABLE = /ENOENT|ECONNREFUSED/
  const NOT_READY = /ERESPAWNING|ESTARTING/
  // A dropped link keeps the session's screen up while reconnecting
  const attachOptions = { holdScreenOnDisconnect: true }
  let result = await attachToSession(short, attachOptions)
  let daemon
  if (result.outcome === 'error' && result.msg && UNREACHABLE.test(result.msg)) {
    daemon = await ensureDaemon({ forceTransient: true })
    if (daemon.ok) result = await attachToSession(short, attachOptions)
  }
  for (
    let attempt = 0;
    result.outcome === 'error' &&
    result.msg &&
    NOT_READY.test(result.msg) &&
    attempt < 20;
    attempt++
  ) {
    await sleep(500)
    result = await attachToSession(short, attachOptions)
  }
  if (result.outcome === 'disconnected') {
    // A badge in the top right corner of the screen
    const badge = ' Reconnecting… ',
      column = Math.max(1, (process.stdout.columns ?? 80) - badge.length)
    process.stdout.write(
      `\x1B7${cursorPosition(1, column)}\x1B[2;7m${badge}\x1B[0m\x1B8`,
    )
    const restarted = await ensureDaemon({ forceTransient: true })
    if (restarted.ok) {
      drainStdin()
      result = await attachToSession(short, attachOptions)
      for (
        let attempt = 0;
        result.msg?.includes('ESTARTING') && attempt < 10;
        attempt++
      ) {
        await sleep(200)
        result = await attachToSession(short, attachOptions)
      }
      if (result.msg?.includes('ENOJOB')) {
        process.stdout.write(leaveAltScreenSequence())
        return { kind: 'error', msg: 'That job has exited — back to the list' }
      }
    }
    if (result.outcome === 'disconnected') {
      process.stdout.write(leaveAltScreenSequence())
      return {
        kind: 'error',
        msg: 'Disconnected — the job should still be running. Press Enter to retry',
      }
    }
    if (result.outcome === 'error') {
      process.stdout.write(leaveAltScreenSequence())
    }
  }
  if (result.outcome === 'error') {
    if (result.msg?.includes('ENOJOB')) {
      return {
        kind: 'error',
        orphaned: true,
        msg: 'Background daemon lost track of this job — press Enter to respawn it',
      }
    }
    if (daemon && !daemon.ok) {
      return {
        kind: 'error',
        msg: `Couldn't start the background service — ${daemon.reason}`,
      }
    }
    return {
      kind: 'error',
      msg:
        result.msg && NOT_READY.test(result.msg)
          ? 'Background daemon is still starting — try again in a moment'
          : result.msg && UNREACHABLE.test(result.msg)
            ? "Background daemon didn't respond after starting — try again in a moment"
            : result.msg
              ? `Couldn't attach — ${result.msg}`
              : "Couldn't attach to that session",
    }
  }
  logForDebugging('[PERF:bg-attach-end]')
  return { kind: 'detached' }
}

/**
 * End the job, remove its worktree and delete its directory. A worktree with
 * uncommitted changes is kept.
 */
export async function deleteJob(short: string): Promise<void> {
  const state = await readJobState(getJobDir(short))
  await stopJob(short, state ?? undefined).catch(() => {})
  if (state?.worktreePath) {
    const { dirty, gitError } = await getAgentWorktreeChanges(
      state.worktreePath,
    )
    if (dirty && !gitError) {
      logForDebugging(
        `deleteJob: worktree has uncommitted changes, kept ${state.worktreePath}`,
        { level: 'warn' },
      )
    } else {
      await removeAgentWorktree(
        state.worktreePath,
        state.worktreeBranch,
        findCanonicalGitRoot(state.originCwd ?? state.worktreePath) ??
          undefined,
        state.worktreeHookBased,
        'job_delete',
      ).catch(() => {})
    }
  }
  await rm(getJobDir(short), { recursive: true, force: true }).catch(() => {})
}
