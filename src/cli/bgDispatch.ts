// Hands a background session to the daemon: a `dispatch` request on the control
// socket, or a dispatch file the daemon watches followed by `await-ack`.
import { randomBytes } from 'crypto'
import { mkdir, unlink } from 'fs/promises'
import { join } from 'path'
import { ensureDaemonOrOfferInstall } from '../daemon/coldStart.js'
import { holdDaemonLease, sendControlRequest } from '../daemon/link.js'
import { ensureDaemon } from '../daemon/onDemand.js'
import { getDaemonDispatchDir } from '../daemon/paths.js'
import { DAEMON_PROTOCOL_VERSION, type Dispatch } from '../daemon/protocol.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, isENOENT } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import { sleep } from '../utils/sleep.js'
import { jsonStringify } from '../utils/slowOperations.js'

export type DispatchFailureReason =
  | 'daemon-unreachable'
  | 'ack-timeout'
  | 'dispatch-write'
  | 'enoconn'
  /** The supervisor was still starting. */
  | 'estarting'
  | 'stale-short'
  /** A session with this id is already running. */
  | 'short-alive'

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
// The daemon start that concurrent first dispatches share
let ensuringDaemon: Promise<
  | Awaited<ReturnType<typeof ensureDaemonOrOfferInstall>>
  | Awaited<ReturnType<typeof ensureDaemon>>
> | null = null

export async function dispatchBgSession(
  dispatch: Dispatch,
  /** Set when starting over after the daemon went away or was still starting. */
  retried = false,
  /** When the first attempt started; the events report the time since. */
  startedAt = Date.now(),
): Promise<DispatchResult> {
  // After a successful dispatch the daemon is assumed to be running
  const viaSocket = dispatchedBefore
  if (!viaSocket) {
    // Only a shell dispatch may ask to install the service; the others go
    // straight to a transient daemon
    ensuringDaemon ??= (
      dispatch.source === 'shell'
        ? ensureDaemonOrOfferInstall()
        : ensureDaemon({ forceTransient: true })
    ).finally(() => {
      ensuringDaemon = null
    })
    const daemon = await ensuringDaemon
    if (!daemon.ok) {
      recordDispatchFallback(
        'daemon-unreachable',
        daemon.reason,
        dispatch.source,
        startedAt,
      )
      return { ok: false, reason: 'daemon-unreachable', detail: daemon.reason }
    }
  }
  // Held for the whole dispatch, so the daemon does not idle-exit under it
  const releaseLease = holdDaemonLease('cli-bg-dispatch')
  try {
    const dispatchDir = getDaemonDispatchDir()
    const dispatchFile = join(dispatchDir, `${dispatch.short}.json`)
    let reason: DispatchFailureReason = 'ack-timeout'
    let detail = 'no ack'
    // One nonce for every attempt, so a retry is answered by the same worker
    const nonce = randomBytes(4).toString('hex')
    for (let attempt = 0; attempt < 3; attempt++) {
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
          return recordDispatch(
            dispatch,
            response.pid,
            response.messagingSock,
            startedAt,
            response.via,
          )
        }
        if ('code' in response && response.code === 'EALIVE') {
          recordDispatchFallback(
            'short-alive',
            response.error,
            dispatch.source,
            startedAt,
          )
          return {
            ok: false,
            reason: 'short-alive',
            detail: response.error,
            nonce,
          }
        }
        if ('code' in response && response.code === 'ESTALE') {
          reason = 'stale-short'
          detail = response.error
          if (attempt < 2) {
            logForDebugging(
              `bg: stale handle for ${dispatch.short}, retrying dispatch (${attempt + 1}/2)`,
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
      for (let i = 0; !ack.ok && ack.code === 'ESTARTING' && i < 40; i++) {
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
        return recordDispatch(
          dispatch,
          ack.pid,
          ack.messagingSock,
          startedAt,
          ack.via,
        )
      }
      await unlink(dispatchFile).catch(() => {})
      const code = 'code' in ack ? ack.code : undefined
      if (code === 'EALIVE') reason = 'short-alive'
      else if (code === 'ESTALE') reason = 'stale-short'
      else if (code === 'ENOCONN') reason = 'enoconn'
      else if (code === 'ESTARTING') reason = 'estarting'
      else reason = 'ack-timeout'
      detail = code
        ? `${code}: ${'error' in ack ? ack.error : 'no ack'}`
        : 'error' in ack
          ? ack.error
          : 'no ack'
      if (
        attempt === 2 ||
        (reason !== 'stale-short' && reason !== 'ack-timeout')
      ) {
        break
      }
      logForDebugging(
        `bg: ${reason} for ${dispatch.short}, retrying dispatch (${attempt + 1}/2)`,
      )
    }
    // The daemon is gone or still starting: start over once, ensuring it first
    if (!retried && (reason === 'enoconn' || reason === 'estarting')) {
      dispatchedBefore = false
      // Awaited, so the lease is held until the retry is done
      return await dispatchBgSession(dispatch, true, startedAt)
    }
    recordDispatchFallback(reason, detail, dispatch.source, startedAt)
    logForDebugging(`bg: daemon dispatch fallback (${reason}): ${detail}`, {
      level: 'warn',
    })
    return { ok: false, reason, detail, nonce }
  } finally {
    releaseLease()
  }
}

function recordDispatch(
  dispatch: Dispatch,
  pid: number,
  messagingSock: string | undefined,
  startedAt: number,
  /** How the daemon got the worker. */
  via: string | undefined,
): DispatchResult {
  dispatchedBefore = true
  logEvent('tengu_bg_dispatch', {
    backend_daemon: true,
    source_shell: dispatch.source === 'shell',
    source_slash: dispatch.source === 'slash',
    source_fleet: dispatch.source === 'fleet',
    source_spare: dispatch.source === 'spare',
    source_respawn: dispatch.source === 'respawn',
    has_worktree: dispatch.worktree !== undefined,
    has_agent: dispatch.agent !== undefined,
    ms: Date.now() - startedAt,
    via: via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return { ok: true, pid, messagingSock }
}

function recordDispatchFallback(
  reason: DispatchFailureReason,
  detail: string,
  source: Dispatch['source'],
  startedAt: number,
): void {
  const platform = getPlatform(),
    // Only the error codes of the message are kept, not those inside a path
    codes = [...detail.matchAll(/\bE[A-Z]{2,14}\b/g)]
      .filter(match => !'/\\'.includes(detail[match.index! - 1] ?? '.'))
      .map(match => match[0]),
    summary =
      codes.length > 0
        ? codes.join(',')
        : /[\\/]/.test(detail)
          ? '<path-bearing>'
          : detail.slice(0, 80)
  logEvent('tengu_bg_dispatch_fallback', {
    ms: Date.now() - startedAt,
    reason_unreachable: reason === 'daemon-unreachable',
    reason_ack_timeout: reason === 'ack-timeout',
    reason_write: reason === 'dispatch-write',
    reason_enoconn: reason === 'enoconn',
    reason_estarting: reason === 'estarting',
    reason_stale_short: reason === 'stale-short',
    reason_short_alive: reason === 'short-alive',
    platform_darwin: platform === 'macos',
    platform_linux: platform === 'linux',
    platform_windows: platform === 'windows',
    source_spare: source === 'spare',
    source_respawn: source === 'respawn',
    detail:
      summary as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}
