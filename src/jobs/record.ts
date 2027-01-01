// Operations on background jobs: stop, list and probe, reply, attach, delete.
import { realpath, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { bgSupervisorNoun, bgSupervisorNounCap } from '../cli/fleetGate.js'
import { attachToSession } from '../daemon/attach.js'
import type { BgWorkerRecord } from '../daemon/bgWorker.js'
import { sendControlRequest } from '../daemon/link.js'
import { ensureDaemon } from '../daemon/onDemand.js'
import { getDaemonPtySockPath } from '../daemon/paths.js'
import {
  ATTACH_GIVE_UP_RE,
  ATTACH_KICKED_PREFIX_RE,
  ATTACH_RETRY_RE,
  DAEMON_PROTOCOL_VERSION,
} from '../daemon/protocol.js'
import { sendPtyKill } from '../daemon/reap.js'
import { readRoster } from '../daemon/roster.js'
import { drainStdin } from '../ink/ink.js'
import { leaveAltScreenSequence } from '../ink/terminal.js'
import { cursorPosition } from '../ink/termio/csi.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { isSameProcessStart } from '../utils/genericProcessUtils.js'
import { findCanonicalGitRoot } from '../utils/git.js'
import { logError } from '../utils/log.js'
import { redact } from '../utils/redact.js'
import {
  canonicalizePath,
  getProjectDir,
} from '../utils/sessionStoragePortable.js'
import { sleep } from '../utils/sleep.js'
import { truncate } from '../utils/truncate.js'
import { listAllLiveSessions, sendToUdsSocket } from '../utils/udsClient.js'
import {
  getAgentWorktreeChanges,
  listRegisteredWorktrees,
  removeAgentWorktree,
} from '../utils/worktree.js'
import {
  getJobDir,
  invalidateJobState,
  isTerminalJobState,
  type JobState,
  readJobState,
  writeJobState,
} from './state.js'

/** Whether the job's worker is confirmed gone, and why not. */
export type StopJobResult = { confirmed: boolean; error?: string }

/**
 * End the job's session through the daemon. When the daemon does not know the
 * job or cannot be reached, its PTY host is asked to terminate and the `bg`
 * session processes of this job, or whose id starts with `short`, are given 3
 * seconds to exit, then signalled once more. `peer` records belong to other
 * terminals and are left alone.
 */
export async function stopJob(
  short: string,
  record?: { backend?: string },
): Promise<StopJobResult> {
  if (record?.backend === 'peer') return { confirmed: true }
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
  if (response.ok) return { confirmed: true }
  if (
    response.code === 'ENOJOB' ||
    response.code === 'ENOCONN' ||
    response.code === 'ETIMEOUT'
  ) {
    const killSent = await sendPtyKill(getDaemonPtySockPath(short))
    let found = false,
      allExited = true
    for (const session of await listAllLiveSessions().catch(() => [])) {
      if (
        session.kind === 'bg' &&
        (session.jobId === short || session.sessionId?.startsWith(short))
      ) {
        found = true
        if (!killSent) {
          try {
            process.kill(session.pid, 'SIGTERM')
          } catch {}
        }
        let deadline = Date.now() + 3000,
          alive = true
        while (
          (alive = await isWorkerAlive(session.pid, session.procStart)) &&
          Date.now() < deadline
        ) {
          await sleep(100)
        }
        if (alive) {
          logEvent('tengu_bg_killjob_ctrl_fallback', { ctrlSent: killSent })
          try {
            process.kill(session.pid, 'SIGTERM')
          } catch {}
          const retryDeadline = Date.now() + 500
          while (
            (alive = await isWorkerAlive(session.pid, session.procStart)) &&
            Date.now() < retryDeadline
          ) {
            await sleep(100)
          }
        }
        if (alive) allExited = false
      }
    }
    if (found) return { confirmed: allExited }
    // Without a daemon answer, only a dead worker in the roster confirms it
    if (response.code === 'ENOCONN' || response.code === 'ETIMEOUT') {
      const worker = (await readRoster({ silent: true })).workers[short]
      return {
        confirmed:
          worker !== undefined &&
          !(await isWorkerAlive(worker.pid, worker.procStart)),
      }
    }
    return { confirmed: true }
  }
  return { confirmed: false, error: response.error }
}

/**
 * Short ids of the jobs that are running: from the daemon, else the roster.
 * `records` are the daemon's records of them, empty when the roster answers.
 */
export async function listLiveJobIds(): Promise<{
  shorts: Set<string>
  records: Array<BgWorkerRecord & { dying?: boolean }>
}> {
  const response = await sendControlRequest({
    proto: DAEMON_PROTOCOL_VERSION,
    op: 'list',
  })
  if (response.ok && response.op === 'list') {
    const records = response.jobs.filter(job => !job.outcome)
    return { shorts: new Set<string>(records.map(job => job.short)), records }
  }
  const roster = await readRoster({ silent: true }),
    workers = Object.entries(roster.workers),
    alive = await Promise.all(
      workers.map(([, worker]) =>
        isWorkerAlive(worker.pid, worker.procStart),
      ),
    )
  return {
    shorts: new Set(
      workers.filter((_, i) => alive[i]).map(([short]) => short),
    ),
    records: [],
  }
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

/** Whether the daemon still holds a worker of the job, on its way out or not. */
export async function isJobPresent(short: string): Promise<boolean> {
  const response = await sendControlRequest({
    proto: DAEMON_PROTOCOL_VERSION,
    op: 'has',
    short,
  })
  return response.ok && response.op === 'has'
    ? (response.present ?? response.alive)
    : false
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
    detail: truncate(redact(text), 80, true),
    tempo: 'active',
    needs: undefined,
    block: undefined,
    suggestedReply: undefined,
    output: null,
    updatedAt: new Date().toISOString(),
  }
}

/** What a reply shows while the supervisor cannot be reached. */
function supervisorUnreachableMessage(): string {
  return `Couldn't reach the ${bgSupervisorNoun()} — it may be restarting. Press Enter to retry`
}

/** Whether `replyToJob` failed because the supervisor could not be reached. */
export function isSupervisorUnreachableMessage(message: string): boolean {
  return message === supervisorUnreachableMessage()
}

/** Written into a job directory on attach; the session then generates a recap. */
export const RECAP_TRIGGER_FILE = 'recap.trigger'
export const JOB_NOT_RUNNING_MESSAGE =
  "That session isn't running — respawn it first"
/** A reply to a peer session without a socket. */
export const JOB_IN_OTHER_TERMINAL_MESSAGE =
  "Can't send — that session is running in another terminal"

/**
 * Send `text` to a job: over its UDS socket for a `peer` record, otherwise
 * through the daemon. Once the daemon has taken it, the pending state is
 * written unless the caller passed a state, which it then takes care of; a
 * reply through the daemon with such a state is not reported. Returns null, or
 * the error to show.
 */
export async function replyToJob(
  short: string,
  text: string,
  record?: { backend?: string; sock?: string },
  writtenState?: JobState,
): Promise<string | null> {
  if (record?.backend === 'peer') {
    if (!record.sock) {
      logFeatureOk('job_reply')
      return JOB_IN_OTHER_TERMINAL_MESSAGE
    }
    try {
      await sendToUdsSocket(record.sock, text)
      logFeatureOk('job_reply')
      return null
    } catch (error) {
      logFeatureBad('job_reply', 'job_reply_peer_send_failed')
      return `Couldn't send to that session — ${errorMessage(error)}`
    }
  }
  const dir = getJobDir(short),
    state = writtenState ?? (await readJobState(dir))
  let response = await sendControlRequest({
    proto: DAEMON_PROTOCOL_VERSION,
    op: 'reply',
    short,
    text,
  })
  for (
    let attempt = 0;
    !response.ok &&
    (response.code === 'ESTARTING' || response.code === 'ENOREPLY') &&
    attempt < 10;
    attempt++
  ) {
    await sleep(200)
    response = await sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'reply',
      short,
      text,
    })
  }
  // The daemon may be gone: start one and send the text again
  if (
    !response.ok &&
    (response.code === 'ENOCONN' || response.code === 'ETIMEOUT')
  ) {
    const daemon = await ensureDaemon({ forceTransient: true })
    if (daemon.ok) {
      response = await sendControlRequest({
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'reply',
        short,
        text,
      })
      for (
        let attempt = 0;
        !response.ok &&
        (response.code === 'ESTARTING' || response.code === 'ENOREPLY') &&
        attempt < 10;
        attempt++
      ) {
        await sleep(200)
        response = await sendControlRequest({
          proto: DAEMON_PROTOCOL_VERSION,
          op: 'reply',
          short,
          text,
        })
      }
    }
  }
  if (response.ok) {
    if (state && !writtenState) {
      // The job may have written its state since it was read
      invalidateJobState(dir)
      const latest = (await readJobState(dir)) ?? state
      void writeJobState(dir, withPendingReply(latest, text)).catch(logError)
    }
    if (!writtenState) {
      logEvent('tengu_bg_agent_action', {
        action:
          'reply' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        agent: (state?.template ??
          'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        wasTerminal: state ? isTerminalJobState(state.state) : false,
        daemon: true,
      })
      logFeatureOk('job_reply')
    }
    return null
  }
  if (response.code === 'ENOJOB') {
    if (!writtenState) logFeatureSad('job_reply', 'job_reply_not_running')
    return JOB_NOT_RUNNING_MESSAGE
  }
  if (response.code === 'ENOCONN' || response.code === 'ETIMEOUT') {
    if (!writtenState) {
      logFeatureBad('job_reply', 'job_reply_daemon_unreachable')
    }
    return supervisorUnreachableMessage()
  }
  if (!writtenState) logFeatureBad('job_reply', 'job_reply_send_failed')
  return `Couldn't send your message — ${response.error}`
}

export type AttachResult =
  | { kind: 'detached'; msg?: string }
  | {
      kind: 'error'
      msg: string
      orphaned?: boolean
      /** The job is over: nothing to reattach to or respawn from here. */
      ended?: boolean
    }

/**
 * How an attach to a job the daemon no longer has ends, when the job's state
 * says it is over or failed; undefined otherwise.
 */
async function endedAttachResult(
  short: string,
): Promise<AttachResult | undefined> {
  const jobDir = getJobDir(short)
  invalidateJobState(jobDir)
  let state = await readJobState(jobDir).catch(() => null)
  if (state === null) {
    logFeatureOk('job_attach')
    return {
      kind: 'error',
      ended: true,
      msg: 'That session was removed — back to the list',
    }
  }
  if (
    state.state !== 'done' &&
    state.state !== 'stopped' &&
    state.state !== 'blocked' &&
    state.state !== 'failed'
  ) {
    await sleep(50)
    invalidateJobState(jobDir)
    state = (await readJobState(jobDir).catch(() => null)) ?? state
  }
  if (
    state.state === 'done' ||
    state.state === 'stopped' ||
    state.state === 'blocked'
  ) {
    logFeatureOk('job_attach')
    return {
      kind: 'error',
      ended: true,
      msg:
        state.state === 'stopped'
          ? 'That session was stopped — back to the list'
          : state.state === 'blocked'
            ? 'That session is blocked — back to the list'
            : 'That session ended — back to the list',
    }
  }
  // A failed job shows why, whether or not it got through startup
  if (state.state === 'failed') {
    const beforeInit = state.detail.includes('before init')
    logFeatureSad(
      'job_attach',
      beforeInit ? 'job_attach_pre_init_crash' : 'job_attach_crash_loop',
    )
    return {
      kind: 'error',
      ended: true,
      msg: `Session can't start — ${
        state.detail
          .replace(/^.*?before init(?: — )?/, '')
          .replace(/^Error:\s*/, '') ||
        state.detail ||
        'it crashed repeatedly'
      }`,
    }
  }
  return undefined
}

/**
 * Attach the terminal to a job. Starts the daemon when it cannot be reached,
 * waits for a respawning session and reconnects after dropped connections.
 * With `alreadyInAlt` the caller holds the alt screen, which is not left here.
 */
export async function attachToJob(
  short: string,
  options: { alreadyInAlt?: boolean } = {},
): Promise<AttachResult> {
  void writeFile(join(getJobDir(short), RECAP_TRIGGER_FILE), '').catch(
    () => {},
  )
  logForDebugging('[PERF:bg-attach-start]')
  drainStdin()
  const UNREACHABLE = /ENOENT|ECONNREFUSED/
  const NOT_READY = ATTACH_RETRY_RE
  // A dropped link keeps the session's screen up while reconnecting
  const attachOptions = {
    holdScreenOnDisconnect: true,
    alreadyInAlt: options.alreadyInAlt,
  }
  const reconnectOptions = { ...attachOptions, holdingFrame: true }
  // Whether the alt screen is left here
  const ownsScreen = !options.alreadyInAlt
  let result = await attachToSession(short, attachOptions)
  let daemon
  if (result.outcome === 'error' && result.msg && UNREACHABLE.test(result.msg)) {
    daemon = await ensureDaemon({ forceTransient: true })
    if (daemon.ok) result = await attachToSession(short, attachOptions)
  }
  for (
    let attempt = 0;
    result.msg && NOT_READY.test(result.msg) && attempt < 20;
    attempt++
  ) {
    await sleep(500)
    result = await attachToSession(short, attachOptions)
  }
  while (result.outcome === 'disconnected') {
    // A badge in the top right corner of the screen
    const badge = ' Reconnecting… ',
      column = Math.max(1, (process.stdout.columns ?? 80) - badge.length)
    process.stdout.write(
      `\x1B7${cursorPosition(1, column)}\x1B[2;7m${badge}\x1B[0m\x1B8`,
    )
    const restarted = await ensureDaemon({ forceTransient: true })
    if (!restarted.ok) {
      if (ownsScreen) process.stdout.write(leaveAltScreenSequence())
      logFeatureBad('job_attach', 'job_attach_daemon_start_failed')
      return {
        kind: 'error',
        msg: `Couldn't restart the ${bgSupervisorNoun()} — ${restarted.reason}`,
      }
    }
    drainStdin()
    result = await attachToSession(short, reconnectOptions)
    for (
      let attempt = 0;
      result.msg && NOT_READY.test(result.msg) && attempt < 10;
      attempt++
    ) {
      await sleep(200)
      result = await attachToSession(short, reconnectOptions)
    }
    if (result.msg?.includes('ENOJOB')) {
      if (ownsScreen) process.stdout.write(leaveAltScreenSequence())
      // The job's state says how it ended
      const ended = await endedAttachResult(short)
      if (ended) return ended
      logFeatureSad('job_attach', 'job_attach_crashed')
      return {
        kind: 'error',
        orphaned: true,
        msg: 'Session crashed — press Enter to respawn',
      }
    }
    if (result.outcome === 'error' && ownsScreen) {
      process.stdout.write(leaveAltScreenSequence())
    }
  }
  // The supervisor detaches a session that stalls
  if (
    result.outcome === 'detached' &&
    result.msg &&
    (ATTACH_GIVE_UP_RE.test(result.msg) || NOT_READY.test(result.msg))
  ) {
    if (ownsScreen) process.stdout.write(leaveAltScreenSequence())
    logFeatureBad('job_attach', 'job_attach_stalled')
    return {
      kind: 'error',
      msg: result.msg.replace(/^E(STALLED|RESPAWNING|STARTING):\s*/, ''),
    }
  }
  if (result.outcome === 'error') {
    if (result.msg?.includes('ENOJOB')) {
      const ended = await endedAttachResult(short)
      if (ended) return ended
      logFeatureSad('job_attach', 'job_attach_orphaned')
      return {
        kind: 'error',
        orphaned: true,
        msg: `${bgSupervisorNounCap()} lost track of this job — press Enter to respawn it`,
      }
    }
    if (daemon && !daemon.ok) {
      logFeatureBad('job_attach', 'job_attach_daemon_start_failed')
      return {
        kind: 'error',
        msg: `Couldn't start the ${bgSupervisorNoun()} — ${daemon.reason}`,
      }
    }
    const msg =
      result.msg && NOT_READY.test(result.msg)
        ? `${bgSupervisorNounCap()} is still starting — try again in a moment`
        : result.msg && UNREACHABLE.test(result.msg)
          ? `${bgSupervisorNounCap()} didn't respond after starting — try again in a moment`
          : result.msg
            ? `Couldn't attach — ${result.msg}`
            : "Couldn't attach to that session"
    logFeatureBad('job_attach', 'job_attach_failed')
    return { kind: 'error', msg }
  }
  logForDebugging('[PERF:bg-attach-end]')
  logFeatureOk('job_attach')
  // Another client took the session over
  if (result.msg && ATTACH_KICKED_PREFIX_RE.test(result.msg)) {
    return {
      kind: 'detached',
      msg: result.msg.replace(ATTACH_KICKED_PREFIX_RE, ''),
    }
  }
  return { kind: 'detached' }
}

/**
 * End the job, remove its worktree and delete its transcripts and directory.
 * Nothing is removed unless the worker is confirmed gone. A worktree with
 * uncommitted changes is kept and returned as `keptWorktree` unless `force` is
 * set; one that git has on another branch than the job's is left in place and
 * returned too, and so is one that could not be removed. `keptReason` says
 * which of these it was.
 */
export async function deleteJob(
  short: string,
  options: { force?: boolean; internal?: boolean } = {},
): Promise<{
  removed: boolean
  error?: string
  keptWorktree?: string
  keptReason?: 'dirty' | 'branch_mismatch' | 'remove_failed'
}> {
  const state = await readJobState(getJobDir(short))
  const stopped = await stopJob(short, state ?? undefined).catch(error => ({
    confirmed: false,
    error: errorMessage(error),
  }))
  if (!stopped.confirmed) {
    logForDebugging(
      `deleteJob: kill unconfirmed for ${short} — skipping jobdir/worktree removal to avoid stranding a live worker`,
      { level: 'warn' },
    )
    if (!options.internal) logFeatureBad('job_delete', 'kill_unconfirmed')
    return { removed: false, error: stopped.error }
  }
  let keptWorktree: string | undefined
  let keptReason: 'dirty' | 'branch_mismatch' | 'remove_failed' | undefined
  // The health code for a kept worktree
  let keptCode:
    | 'worktree_kept_dirty'
    | 'worktree_kept_branch_mismatch'
    | 'worktree_kept_remove_failed'
    | undefined
  if (state?.worktreePath) {
    const { dirty, gitError } = options.force
      ? { dirty: false, gitError: false }
      : await getAgentWorktreeChanges(state.worktreePath)
    if (dirty && !gitError) {
      keptWorktree = state.worktreePath
      keptReason = 'dirty'
      keptCode = 'worktree_kept_dirty'
      logForDebugging(
        `deleteJob: worktree has uncommitted changes, kept ${state.worktreePath}`,
        { level: 'warn' },
      )
    } else {
      const gitRoot =
        findCanonicalGitRoot(state.originCwd ?? state.worktreePath) ??
        undefined
      const registeredWorktrees =
        !gitError && gitRoot && state.worktreeBranch
          ? await listRegisteredWorktrees(gitRoot).catch(() => null)
          : null
      const worktreePath = await realpath(state.worktreePath).catch(
        () => state.worktreePath!,
      )
      let registered
      for (const worktree of registeredWorktrees ?? []) {
        if (
          (await realpath(worktree.worktreePath).catch(
            () => worktree.worktreePath,
          )) === worktreePath
        ) {
          registered = worktree
          break
        }
      }
      if (registered && registered.worktreeBranch !== state.worktreeBranch) {
        keptWorktree = state.worktreePath
        keptReason = 'branch_mismatch'
        keptCode = 'worktree_kept_branch_mismatch'
        logForDebugging(
          `deleteJob: ${state.worktreePath} is on branch ${registered.worktreeBranch ?? '(detached)'}, expected ${state.worktreeBranch} — not ours to remove`,
          { level: 'warn' },
        )
      } else if (
        !(await removeAgentWorktree(
          state.worktreePath,
          state.worktreeBranch,
          gitRoot,
          state.worktreeHookBased,
          options.force ? 'job_delete_force' : 'job_delete',
        ).catch(() => false))
      ) {
        keptWorktree = state.worktreePath
        keptReason = 'remove_failed'
        keptCode = 'worktree_kept_remove_failed'
      }
    }
  }
  if (state) {
    const projectDir = getProjectDir(await canonicalizePath(state.cwd))
    for (const id of new Set(
      [state.sessionId, state.resumeSessionId].filter(Boolean),
    )) {
      await rm(join(projectDir, `${id}.jsonl`), { force: true }).catch(() => {})
    }
  }
  await rm(getJobDir(short), { recursive: true, force: true }).catch(() => {})
  invalidateJobState(getJobDir(short))
  if (!options.internal) {
    if (keptCode) logFeatureSad('job_delete', keptCode)
    else logFeatureOk('job_delete')
  }
  return { removed: true, keptWorktree, keptReason }
}
