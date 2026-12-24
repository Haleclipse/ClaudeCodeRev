// Hands a background session to the daemon: a `dispatch` request on the control
// socket, or a dispatch file the daemon watches followed by `await-ack`.
import { randomBytes } from 'crypto'
import { mkdir, unlink } from 'fs/promises'
import { join } from 'path'
import { ensureDaemonOrOfferInstall } from '../daemon/coldStart.js'
import { sendControlRequest } from '../daemon/link.js'
import { ensureDaemon } from '../daemon/onDemand.js'
import { getDaemonDispatchDir } from '../daemon/paths.js'
import { DAEMON_PROTOCOL_VERSION, type Dispatch } from '../daemon/protocol.js'
import { logEvent } from '../services/analytics/index.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, isENOENT } from '../utils/errors.js'
import { sleep } from '../utils/sleep.js'
import { jsonStringify } from '../utils/slowOperations.js'

export type DispatchFailureReason =
  | 'daemon-unreachable'
  | 'ack-timeout'
  | 'dispatch-write'
  | 'enoconn'
  | 'stale-short'

export type DispatchResult =
  | { ok: true; pid: number; messagingSock: string | undefined }
  | {
      ok: false
      reason: DispatchFailureReason
      detail: string
      /** Tells this dispatch's worker apart in a `list` reply. */
      nonce?: string
    }

// Whether a dispatch from this process has succeeded
let dispatchedBefore = false

export async function dispatchBgSession(
  dispatch: Dispatch,
): Promise<DispatchResult> {
  // After a successful dispatch the daemon is assumed to be running
  const viaSocket = dispatchedBefore
  if (!viaSocket) {
    // Only a shell dispatch may ask to install the service; the others go
    // straight to a transient daemon
    const daemon =
      dispatch.source === 'shell'
        ? await ensureDaemonOrOfferInstall()
        : await ensureDaemon({ forceTransient: true })
    if (!daemon.ok) {
      recordDispatchFallback('daemon-unreachable')
      return { ok: false, reason: 'daemon-unreachable', detail: daemon.reason }
    }
  }
  const dispatchDir = getDaemonDispatchDir()
  const dispatchFile = join(dispatchDir, `${dispatch.short}.json`)
  let nonce = ''
  let reason: DispatchFailureReason = 'ack-timeout'
  let detail = 'no ack'
  for (let attempt = 0; attempt < 2; attempt++) {
    nonce = randomBytes(4).toString('hex')
    if (viaSocket) {
      const response = await sendControlRequest(
        {
          proto: DAEMON_PROTOCOL_VERSION,
          op: 'dispatch',
          d: { ...dispatch, nonce },
          timeoutMs: 5000,
        },
        { timeoutMs: 6000 },
      )
      if (response.ok && response.op === 'dispatch') {
        return recordDispatch(dispatch, response.pid, response.messagingSock)
      }
      if ('code' in response && response.code === 'ESTALE') {
        reason = 'stale-short'
        detail = response.error
        if (attempt === 0) {
          logForDebugging(
            `bg: stale handle for ${dispatch.short}, retrying dispatch once`,
          )
          continue
        }
        break
      }
      logForDebugging(
        `bg: socket dispatch fell through (${'code' in response ? response.code : '?'}), using file path`,
      )
    }
    try {
      const record = jsonStringify({ ...dispatch, nonce })
      await atomicWriteFile(dispatchFile, record, 0o600).catch(async error => {
        if (!isENOENT(error)) throw error
        await mkdir(dispatchDir, { recursive: true, mode: 0o700 })
        await atomicWriteFile(dispatchFile, record, 0o600)
      })
    } catch (error) {
      reason = 'dispatch-write'
      detail = errorMessage(error)
      break
    }
    let ack = await sendControlRequest(
      {
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'await-ack',
        short: dispatch.short,
        nonce,
        timeoutMs: 5000,
      },
      { timeoutMs: 6000 },
    )
    // The supervisor may still be adopting its workers
    for (let i = 0; !ack.ok && ack.code === 'ESTARTING' && i < 10; i++) {
      await sleep(200)
      ack = await sendControlRequest(
        {
          proto: DAEMON_PROTOCOL_VERSION,
          op: 'await-ack',
          short: dispatch.short,
          nonce,
          timeoutMs: 5000,
        },
        { timeoutMs: 6000 },
      )
    }
    if (ack.ok && ack.op === 'await-ack') {
      return recordDispatch(dispatch, ack.pid, ack.messagingSock)
    }
    await unlink(dispatchFile).catch(() => {})
    reason =
      'code' in ack && ack.code === 'ESTALE'
        ? 'stale-short'
        : 'code' in ack &&
            (ack.code === 'ENOCONN' || ack.code === 'ESTARTING')
          ? 'enoconn'
          : 'ack-timeout'
    detail = 'error' in ack ? ack.error : 'no ack'
    if (reason !== 'stale-short' || attempt === 1) break
    logForDebugging(
      `bg: stale handle for ${dispatch.short}, retrying dispatch once`,
    )
  }
  // The daemon answered before and is gone now: start over, ensuring it first
  if (viaSocket && reason === 'enoconn') {
    dispatchedBefore = false
    return dispatchBgSession(dispatch)
  }
  recordDispatchFallback(reason)
  logForDebugging(`bg: daemon dispatch fallback (${reason}): ${detail}`, {
    level: 'warn',
  })
  return { ok: false, reason, detail, nonce }
}

function recordDispatch(
  dispatch: Dispatch,
  pid: number,
  messagingSock: string | undefined,
): DispatchResult {
  dispatchedBefore = true
  logEvent('tengu_bg_dispatch', {
    backend_daemon: true,
    source_shell: dispatch.source === 'shell',
    source_slash: dispatch.source === 'slash',
    source_fleet: dispatch.source === 'fleet',
    has_worktree: dispatch.worktree !== undefined,
    has_agent: dispatch.agent !== undefined,
  })
  return { ok: true, pid, messagingSock }
}

function recordDispatchFallback(reason: DispatchFailureReason): void {
  logEvent('tengu_bg_dispatch_fallback', {
    reason_unreachable: reason === 'daemon-unreachable',
    reason_ack_timeout: reason === 'ack-timeout',
    reason_write: reason === 'dispatch-write',
    reason_enoconn: reason === 'enoconn',
    reason_stale_short: reason === 'stale-short',
  })
}
