// Server side of the control socket: one JSON request per line.

import { rm, unlink } from 'fs/promises'
import { createServer, type Socket } from 'net'
import { join } from 'path'
import { StringDecoder } from 'string_decoder'
import type { AttacherCaps } from '../bootstrap/state.js'
import { bgSupervisorNoun } from '../cli/fleetGate.js'
import { CURSOR_HOME, ERASE_LINE, ERASE_SCREEN } from '../ink/termio/csi.js'
import { getJobDir, readJobState } from '../jobs/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { errorMessage } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import {
  canonicalizePath,
  getProjectDir,
  hasConversationMessages,
} from '../utils/sessionStoragePortable.js'
import { createSignal } from '../utils/signal.js'
import { sleep } from '../utils/sleep.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import type { BgWorker } from './bgWorker.js'
import { ensureDaemonRuntimeDir, getDaemonControlSockPath } from './paths.js'
import { isPeerAllowed } from './peerCredentials.js'
import {
  buildDetachSequence,
  controlRequestSchema,
  DAEMON_PROTOCOL_VERSION,
  type Dispatch,
  type LeaseClient,
  MIN_DAEMON_PROTOCOL_VERSION,
} from './protocol.js'

/** Longest request line, and the most output queued for a client. */
const MAX_BUFFERED_BYTES = 1048576
/** Default for how long a silent session is waited for after an attach. */
const DEFAULT_ATTACH_STALL_MS = 5000

export type ControlServer = {
  close(): Promise<void>
  /** Connections that keep the daemon from exiting. */
  leaseCount(): number
  onLeaseChange: ReturnType<typeof createSignal>
}

/** How long an attached session may stay silent; 0 turns the check off. */
function getAttachStallTimeoutMs(): number {
  const timeoutMs = getFeatureValue_CACHED_MAY_BE_STALE<number>(
    'tengu_bg_attach_stall_ms',
    DEFAULT_ATTACH_STALL_MS,
  )
  return timeoutMs === 0 ? 0 : Math.max(2000, timeoutMs)
}

/**
 * Kill and dispatch again a worker that has written nothing to its attached
 * client. A transcript without any message is removed; one with messages is
 * resumed. Nothing is restarted once output arrived, the client left or the
 * worker stopped running.
 */
async function respawnStalledWorker(
  worker: BgWorker,
  socket: Socket,
  dispatch: (entry: Dispatch) => void,
  hasOutput: () => boolean,
): Promise<void> {
  const entry = worker.dispatch,
    state = await readJobState(getJobDir(entry.short)).catch(() => null),
    sessionId = state?.resumeSessionId ?? entry.sessionId,
    transcriptPath = join(
      getProjectDir(await canonicalizePath(entry.cwd)),
      `${sessionId}.jsonl`,
    ),
    hasTranscript = await hasConversationMessages(transcriptPath)
  // A transcript without any message is removed; the respawn then reuses the
  // original launch instead of resuming
  if (!hasTranscript) {
    await rm(transcriptPath, { force: true }).catch(() => {})
  }
  if (worker.getPhase().kind !== 'running' || socket.destroyed || hasOutput()) {
    return
  }
  worker.kill('SIGKILL')
  dispatch({
    ...entry,
    source: 'respawn',
    reattachEnv: undefined,
    attachStallRespawns: (entry.attachStallRespawns ?? 0) + 1,
    launch: hasTranscript
      ? {
          mode: 'resume',
          sessionId,
          fork: false,
          flagArgs: state?.respawnFlags ?? entry.respawnFlags,
        }
      : entry.launch,
  })
}

/**
 * Listen on the control socket. A connection of another user is answered with
 * EPEERUID, a request line over 1MB with ETOOLARGE, and a connection that
 * sends no request line within 30s is closed. Before adoption is done only
 * ping, nudge, yield, lease, leases and shutdown are served; the other
 * requests get ESTARTING.
 */
export async function startControlServer(
  workers: Map<string, BgWorker>,
  dispatch: (entry: Dispatch) => void,
  nudge: () => Promise<boolean>,
  onShutdown: (reapWorkers: boolean) => number = () => 0,
  isReady: () => boolean = () => true,
  onYield: () => boolean = () => false,
): Promise<ControlServer> {
  const sockPath = getDaemonControlSockPath()
  await ensureDaemonRuntimeDir()
  await unlink(sockPath).catch(() => {})
  const connections = new Set<Socket>()
  // Lease connections and, when the client says, who holds them
  const leases = new Map<Socket, LeaseClient | null>()
  const onLeaseChange = createSignal()
  const addLease = (socket: Socket, client: LeaseClient | null) => {
    if (leases.has(socket)) return
    leases.set(socket, client)
    logEvent('tengu_daemon_lease', {
      op: 'open' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      label: (client?.label ??
        null) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    socket.once('close', () => {
      leases.delete(socket)
      logEvent('tengu_daemon_lease', {
        op: 'close' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        label: (client?.label ??
          null) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      onLeaseChange.emit()
    })
    onLeaseChange.emit()
  }
  const listLeaseClients = () => {
    const clients: LeaseClient[] = []
    for (const client of leases.values()) {
      if (client) clients.push(client)
    }
    return clients
  }
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(30000, () => socket.destroy())
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    const rejection = isPeerAllowed(socket)
    if (rejection) {
      logEvent('tengu_daemon_peer_uid_reject', {})
      // Answered once the request starts to arrive; the request is not read
      socket.once('data', () =>
        replyAndClose(socket, {
          ok: false,
          code: 'EPEERUID',
          error: rejection,
        }),
      )
      return
    }
    let pending = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      const newline = pending.indexOf(10)
      if (newline < 0) {
        if (pending.length > MAX_BUFFERED_BYTES) {
          socket.off('data', onData)
          replyAndClose(socket, {
            ok: false,
            code: 'ETOOLARGE',
            error: `request exceeds ${MAX_BUFFERED_BYTES >> 20}MB — shorten the prompt or send in parts`,
          })
        }
        return
      }
      socket.off('data', onData)
      socket.setTimeout(0)
      const line = pending.subarray(0, newline).toString('utf8')
      const rest = pending.subarray(newline + 1)
      handleRequest(
        workers,
        dispatch,
        nudge,
        onShutdown,
        isReady,
        onYield,
        addLease,
        listLeaseClients,
        socket,
        line,
        rest,
      ).catch(error => {
        replyAndClose(socket, {
          ok: false,
          error: errorMessage(error),
          code: 'EUNKNOWN',
        })
      })
    }
    socket.on('data', onData)
  })
  server.on('error', error => logError(error))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(sockPath, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return {
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of connections) socket.destroy()
        server.close(() => {
          unlink(sockPath).catch(() => {})
          resolve()
        })
      }),
    leaseCount: () => leases.size,
    onLeaseChange,
  }
}

function replyAndClose(socket: Socket, message: object): void {
  if (socket.destroyed) return
  socket.end(jsonStringify(message) + '\n')
}

/** Append a line, dropping a client that lets too much pile up. */
function writeLine(socket: Socket, message: object): void {
  if (socket.destroyed) return
  if (socket.writableLength > MAX_BUFFERED_BYTES) {
    socket.destroy()
    return
  }
  socket.write(jsonStringify(message) + '\n')
}

/** Whether the worker has no outcome yet and is not on the way out. */
function isAvailableWorker(worker: BgWorker): boolean {
  return !worker.record.outcome && !worker.isRetiring && !worker.isKilling
}

/**
 * Wait up to 30s for the dispatched worker to show up with its nonce. While a
 * previous dispatch of the id that is no longer usable is still there, the wait
 * is extended once; a previous one that stays usable is reported as the
 * worker.
 */
async function awaitAck(
  workers: Map<string, BgWorker>,
  socket: Socket,
  op: 'await-ack' | 'dispatch',
  short: string,
  nonce: string | undefined,
  timeoutMs: number,
): Promise<void> {
  let deadline = Date.now() + Math.min(timeoutMs, 30000),
    extended = false,
    sawOtherNonce = false,
    usable: BgWorker | undefined
  while (Date.now() < deadline) {
    if (socket.destroyed) return
    const worker = workers.get(short)
    if (worker) {
      if (nonce && worker.record.nonce !== nonce) {
        sawOtherNonce = true
        usable = isAvailableWorker(worker) ? worker : undefined
        if (!usable && !extended) {
          extended = true
          deadline += Math.min(timeoutMs, 30000)
        }
        await sleep(25)
        continue
      }
      return replyAndClose(socket, {
        ok: true,
        op,
        short,
        pid: worker.record.pid,
        messagingSock: worker.record.messagingSock ?? '',
        via: worker.via,
      })
    }
    usable = undefined
    await sleep(25)
  }
  if (sawOtherNonce) {
    if (usable && workers.get(short) === usable && isAvailableWorker(usable)) {
      return replyAndClose(socket, {
        ok: true,
        op,
        short,
        pid: usable.record.pid,
        messagingSock: usable.record.messagingSock ?? '',
        via: usable.via,
      })
    }
    return replyAndClose(socket, {
      ok: false,
      error:
        'a previous dispatch with this id is still being cleaned up — retry in a moment',
      code: 'ESTALE',
    })
  }
  return replyAndClose(socket, {
    ok: false,
    error: `${bgSupervisorNoun()} didn't acknowledge in time — retry`,
    code: 'ETIMEOUT',
  })
}

async function handleRequest(
  workers: Map<string, BgWorker>,
  dispatch: (entry: Dispatch) => void,
  nudge: () => Promise<boolean>,
  onShutdown: (reapWorkers: boolean) => number,
  isReady: () => boolean,
  onYield: () => boolean,
  addLease: (socket: Socket, client: LeaseClient | null) => void,
  listLeaseClients: () => LeaseClient[],
  socket: Socket,
  line: string,
  rest: Buffer,
): Promise<void> {
  let request: any
  try {
    request = jsonParse(line)
  } catch {
    return replyAndClose(socket, {
      ok: false,
      error: 'bad json',
      code: 'EUNKNOWN',
    })
  }
  if (request === null || typeof request !== 'object') {
    return replyAndClose(socket, {
      ok: false,
      error: 'bad json',
      code: 'EUNKNOWN',
    })
  }
  const op = request.op
  if (op === 'ping') {
    return replyAndClose(socket, {
      ok: true,
      op: 'ping',
      version: MACRO.VERSION,
      proto: DAEMON_PROTOCOL_VERSION,
    })
  }
  if (op === 'nudge') {
    return replyAndClose(socket, {
      ok: true,
      op: 'nudge',
      restarting: await nudge(),
    })
  }
  if (op === 'yield') {
    return replyAndClose(socket, {
      ok: true,
      op: 'yield',
      yielding: onYield(),
    })
  }
  if (op === 'lease') {
    addLease(socket, parseLeaseClient(request.client))
    socket.write(jsonStringify({ ok: true, op: 'lease' }) + '\n')
    return
  }
  if (op === 'leases') {
    return replyAndClose(socket, {
      ok: true,
      op: 'leases',
      clients: listLeaseClients(),
    })
  }
  if (op === 'shutdown') {
    const reapWorkers = request.reapWorkers !== false
    const reaped = onShutdown(reapWorkers)
    return replyAndClose(socket, { ok: true, op: 'shutdown', reaped })
  }
  if (!isReady()) {
    return replyAndClose(socket, {
      ok: false,
      error: `${bgSupervisorNoun()} starting (adoption in progress)`,
      code: 'ESTARTING',
    })
  }
  const proto = request.proto
  if (
    typeof proto !== 'number' ||
    !Number.isInteger(proto) ||
    proto < MIN_DAEMON_PROTOCOL_VERSION ||
    proto > DAEMON_PROTOCOL_VERSION
  ) {
    logEvent('tengu_bg_proto_mismatch', {
      client_proto: typeof proto === 'number' ? proto : -1,
      server_proto: DAEMON_PROTOCOL_VERSION,
    })
    return replyAndClose(socket, {
      ok: false,
      error: `proto mismatch (server=${DAEMON_PROTOCOL_VERSION}, client=${proto}) — ${bgSupervisorNoun()} and CLI versions differ; restart claude`,
      code: 'EPROTO',
      serverProto: DAEMON_PROTOCOL_VERSION,
      serverVersion: MACRO.VERSION,
    })
  }
  const parsed = controlRequestSchema().safeParse(request)
  if (!parsed.success) {
    return replyAndClose(socket, {
      ok: false,
      error: `malformed request: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      code: 'EUNKNOWN',
    })
  }
  const message = parsed.data
  switch (message.op) {
    case 'ping':
    case 'nudge':
    case 'yield':
    case 'lease':
    case 'leases':
    case 'shutdown':
      // Answered above
      return
    case 'list':
      return replyAndClose(socket, {
        ok: true,
        op: 'list',
        // Records of workers on the way out are marked
        jobs: Array.from(workers.values()).map(worker =>
          worker.isKilling || worker.isRetiring
            ? { ...worker.record, dying: true }
            : worker.record,
        ),
      })
    case 'has': {
      const worker = workers.get(message.short)
      return replyAndClose(socket, {
        ok: true,
        op: 'has',
        alive: worker !== undefined && isAvailableWorker(worker),
        present: worker !== undefined,
      })
    }
    case 'await-ack':
      return awaitAck(
        workers,
        socket,
        'await-ack',
        message.short,
        message.nonce,
        message.timeoutMs,
      )
    case 'dispatch':
      // Nothing is started for a client that has already gone
      await sleep(0)
      if (socket.readableEnded || socket.destroyed) {
        logEvent('tengu_bg_dispatch_stale_drop', {})
        return
      }
      dispatch(message.d)
      return awaitAck(
        workers,
        socket,
        'dispatch',
        message.d.short,
        message.d.nonce,
        message.timeoutMs,
      )
    case 'reply': {
      const worker = workers.get(message.short)
      if (
        !worker ||
        worker.isRetiring ||
        worker.isKilling ||
        worker.record.outcome
      ) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        })
      }
      if (!(await worker.reply(message.text))) {
        return replyAndClose(socket, {
          ok: false,
          error:
            "job isn't accepting replies — it may be in a non-interactive state",
          code: 'ENOREPLY',
        })
      }
      return replyAndClose(socket, { ok: true, op: 'reply' })
    }
    case 'kill': {
      const worker = workers.get(message.short)
      if (!worker) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        })
      }
      // A finished exec job is only dropped from the table
      if (worker.dispatch.launch.mode === 'exec' && worker.record.outcome) {
        workers.delete(message.short)
        return replyAndClose(socket, { ok: true, op: 'kill' })
      }
      worker.kill(message.signal ?? 'SIGTERM')
      return replyAndClose(socket, { ok: true, op: 'kill' })
    }
    case 'respawn-stale': {
      const worker = workers.get(message.short)
      if (!worker) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        })
      }
      const result = await worker.respawnIfIdleStale()
      return replyAndClose(socket, {
        ok: true,
        op: 'respawn-stale',
        ...result,
      })
    }
    case 'resize': {
      const worker = workers.get(message.short)
      if (!worker) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        })
      }
      if (message.attachId) {
        const size = worker.attachers.get(message.attachId)
        if (!size) return replyAndClose(socket, { ok: true, op: 'resize' })
        size.cols = message.cols
        size.rows = message.rows
        // A finished exec job is drawn again for the new size, not resized
        if (size.repaint) {
          size.repaint()
          return replyAndClose(socket, { ok: true, op: 'resize' })
        }
      }
      worker.resize(message.cols, message.rows)
      return replyAndClose(socket, { ok: true, op: 'resize' })
    }
    case 'attach': {
      const worker = workers.get(message.short)
      if (
        !worker ||
        worker.isKilling ||
        (worker.record.outcome && worker.dispatch.launch.mode !== 'exec')
      ) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        })
      }
      if (worker.isUnverified) {
        return replyAndClose(socket, {
          ok: false,
          error:
            'worker is live but supervisor could not verify its identity — try restarting the supervisor to re-adopt',
          code: 'EUNVERIFIED',
        })
      }
      if (worker.isRetiring) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job is retiring; retry attach',
          code: 'ERESPAWNING',
        })
      }
      // A worker without a PTY host is restarted under one
      if (worker.record.legacy) {
        const entry = worker.dispatch
        const transcriptPath = join(
          getProjectDir(await canonicalizePath(entry.cwd)),
          `${entry.sessionId}.jsonl`,
        )
        const hasTranscript = await hasConversationMessages(transcriptPath)
        if (!hasTranscript) {
          await rm(transcriptPath, { force: true }).catch(() => {})
        }
        if (workers.get(message.short) !== worker || socket.destroyed) {
          return replyAndClose(socket, {
            ok: false,
            error: 'supervisor restarting',
            code: 'ERESPAWNING',
          })
        }
        if (!worker.isKilling) {
          logEvent('tengu_bg_attach_legacy_autorespawn', {})
          worker.kill('SIGTERM')
          dispatch({
            ...entry,
            source: 'respawn',
            launch: hasTranscript
              ? {
                  mode: 'resume',
                  sessionId: entry.sessionId,
                  fork: false,
                  flagArgs: entry.respawnFlags,
                }
              : entry.launch,
          })
        }
        return replyAndClose(socket, {
          ok: false,
          error: 'legacy job respawning with worker-owned PTY; retry attach',
          code: 'ERESPAWNING',
        })
      }
      addLease(socket, null)
      socket.write(
        jsonStringify({
          ok: true,
          op: 'attach',
          decModes: worker.decModeSnapshot(),
          via: worker.via,
          tempo: worker.record.tempo,
          state: worker.record.state,
        }) + '\n',
      )
      logEvent('tengu_bg_attach', {
        tempo: worker.record
          .tempo as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        state: worker.record
          .state as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        via: worker.via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        attachers: worker.attachers.size,
      })
      // Hold the first output until the screen is cleared, 64KB have arrived
      // or 500ms have passed. A session that has written nothing by then gets a
      // placeholder (not when the client is holding a frame) and is asked to
      // repaint every second until a first frame shows or output passes
      // through; one still silent after the stall timeout is restarted twice,
      // then given up on.
      const homeAndClearLine = CURSOR_HOME + ERASE_LINE
      // Carried between chunks so a split sequence is still seen
      const tailLength = 6
      let held: string[] | null = []
      let heldLength = 0
      let previousTail = ''
      let cancelRepaint = () => {}
      let repaintTimer: ReturnType<typeof setInterval> | undefined
      let repaints = 0
      let hasOutput = false
      const stallMs = getAttachStallTimeoutMs()
      // Repaint requests without output after which the session is stalled
      const stallRepaints =
        stallMs === 0 ? 0 : Math.max(1, Math.ceil((stallMs - 500) / 1000))
      const noticeScreen = (notice: string) =>
        ERASE_SCREEN + CURSOR_HOME + `\n  \x1b[2m${notice}\x1b[0m\n`
      const release = (write: boolean) => {
        if (held === null) return
        const chunks = held
        held = null
        clearTimeout(timer)
        if (write && !socket.destroyed) {
          for (const chunk of chunks) socket.write(chunk)
        }
      }
      const timer = setTimeout(() => {
        const nothingWritten = held !== null && heldLength === 0
        // A reconnecting client holding a frame keeps it on screen: nothing is
        // flushed and no notice is written over it
        const keepsFrame = nothingWritten && message.holdingFrame === true
        if (!keepsFrame) release(true)
        if (nothingWritten && !socket.destroyed) {
          if (!keepsFrame) {
            const state = worker.record.state
            const notice =
              state === 'starting' ||
              state === 'resuming' ||
              state === 'adopted' ||
              state === 'crashed'
                ? 'Session is starting — it will appear once ready. Ctrl+Z to detach'
                : 'Waiting for session to redraw… Ctrl+Z to detach'
            socket.write(noticeScreen(notice))
          }
          repaintTimer = setInterval(() => {
            repaints++
            if (
              stallRepaints > 0 &&
              repaints >= stallRepaints &&
              !worker.isKilling &&
              !worker.isRetiring &&
              worker.dispatch.launch.mode !== 'exec'
            ) {
              clearInterval(repaintTimer)
              repaintTimer = undefined
              cancelRepaint()
              const attempt = worker.dispatch.attachStallRespawns ?? 0
              const details = {
                state: worker.record
                  .state as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                via: worker.via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                attempt,
              }
              if (attempt >= 2) {
                logEvent('tengu_bg_attach_stall_gave_up', details)
                socket.write(
                  noticeScreen('Session keeps stalling at startup.') +
                    buildDetachSequence(
                      `ESTALLED: Session ${message.short} keeps stalling at startup — check ${getJobDir(message.short)} for logs.`,
                    ),
                )
                if (!worker.isKilling) {
                  worker.kill(
                    'SIGKILL',
                    'failed',
                    'session keeps stalling at startup',
                  )
                }
                return
              }
              logEvent('tengu_bg_attach_stall_respawn', details)
              socket.write(
                noticeScreen('Session not responding — restarting it…'),
              )
              void respawnStalledWorker(
                worker,
                socket,
                dispatch,
                () => hasOutput,
              )
                .catch(logError)
                .finally(() => {
                  if (!socket.destroyed) {
                    socket.write(
                      buildDetachSequence(
                        'ERESPAWNING: worker stalled, restarting',
                      ),
                    )
                  }
                })
              return
            }
            const size = worker.attachers.get(attacherKey)
            cancelRepaint()
            cancelRepaint = worker.resizeForRepaint(
              size?.cols ?? message.cols,
              size?.rows ?? message.rows,
            )
          }, 1000)
          repaintTimer.unref()
        }
      }, 500)
      const stopRepaints = () => {
        if (repaintTimer) {
          clearInterval(repaintTimer)
          repaintTimer = undefined
        }
      }
      const unsubscribeStream = worker.onStream.subscribe(data => {
        if (socket.destroyed) return
        // Once there is output, a stalled worker is not restarted
        hasOutput = true
        if (held !== null) {
          const joined = previousTail + data
          if (
            joined.includes(ERASE_SCREEN) ||
            joined.includes(homeAndClearLine)
          ) {
            // While output is held, only a first frame ends the repaint
            // requests
            stopRepaints()
            const chunk =
              data.includes(ERASE_SCREEN) || data.includes(homeAndClearLine)
                ? data
                : joined
            // The session is redrawing: no need to nudge it with a resize
            cancelRepaint()
            release(false)
            if (socket.writableLength <= MAX_BUFFERED_BYTES) socket.write(chunk)
            else socket.destroy()
            return
          }
          held.push(data)
          heldLength += data.length
          previousTail = joined.slice(-tailLength)
          if (heldLength > 65536) release(true)
          return
        }
        stopRepaints()
        if (socket.writableLength > MAX_BUFFERED_BYTES) {
          socket.destroy()
          return
        }
        socket.write(data)
      })
      const unsubscribeRepaintDone = worker.onRepaintDone.subscribe(() => {
        cancelRepaint()
        release(true)
      })
      // On Windows a new client takes over from the ones already attached
      if (getPlatform() === 'windows') {
        for (const attacher of worker.attachers.values()) attacher.kick()
      }
      const attacherKey = message.attachId ?? socket
      worker.attachers.set(attacherKey, {
        cols: message.cols,
        rows: message.rows,
        caps: message.caps as AttacherCaps | undefined,
        kick: () => {
          logEvent('tengu_bg_attach_kick', {})
          if (repaintTimer) {
            clearInterval(repaintTimer)
            repaintTimer = undefined
          }
          clearTimeout(timer)
          cancelRepaint()
          unsubscribeStream()
          unsubscribeRepaintDone()
          socket.removeAllListeners('data')
          if (!socket.destroyed) {
            socket.write(
              buildDetachSequence('EKICKED: Session opened in another window'),
            )
            socket.end()
          }
          worker.attachers.delete(attacherKey)
        },
      })
      worker.noteActivity()
      worker.seedFocus(true)
      worker.sendAttacherCaps(
        (message.caps as AttacherCaps | undefined) ?? null,
      )
      // An exec job has no session to repaint: its output is replayed, and once
      // it has finished the client gets a closing line and stays attached
      let showEnd: (() => void) | undefined
      if (worker.dispatch.launch.mode === 'exec') {
        socket.write(ERASE_SCREEN + CURSOR_HOME)
        for (const chunk of worker.ringSnapshot()) socket.write(chunk)
        release(false)
        showEnd = () => {
          const client = worker.attachers.get(attacherKey)
          if (socket.destroyed || !client) return
          const label =
            worker.record.outcome === 'done'
              ? 'done'
              : worker.record.outcome === 'killed'
                ? 'stopped'
                : 'failed'
          const line = `\r\n\x1b[2m— ${label} · Ctrl+Z to return —\x1b[0m\r\n`
          socket.write(line)
          client.repaint = () => {
            if (socket.destroyed) return
            socket.write(ERASE_SCREEN + CURSOR_HOME)
            for (const chunk of worker.ringSnapshot()) socket.write(chunk)
            socket.write(line)
          }
        }
        if (worker.record.outcome) {
          showEnd()
          socket.once('close', () => {
            clearTimeout(timer)
            unsubscribeStream()
            unsubscribeRepaintDone()
            worker.attachers.delete(attacherKey)
          })
          return
        }
      }
      cancelRepaint = worker.resizeForRepaint(message.cols, message.rows)
      const unsubscribeSettle = worker.onSettle.subscribe(() => {
        if (showEnd && worker.record.outcome !== 'killed') return showEnd()
        socket.end()
      })
      const decoder = new StringDecoder('utf8')
      if (rest.length) worker.write(decoder.write(rest))
      socket.on('data', chunk => worker.write(decoder.write(chunk)))
      socket.once('close', () => {
        if (repaintTimer) clearInterval(repaintTimer)
        cancelRepaint()
        release(false)
        unsubscribeStream()
        unsubscribeSettle()
        unsubscribeRepaintDone()
        // A kicked client is already gone from the table
        if (!worker.attachers.delete(attacherKey)) return
        const remainder = decoder.end()
        if (remainder) worker.write(remainder)
        if (worker.attachers.size > 0) {
          // The terminal follows the latest remaining client
          const size = [...worker.attachers.values()].at(-1)!
          worker.resizeForRepaint(size.cols, size.rows)
          worker.sendAttacherCaps(size.caps ?? null)
        } else {
          worker.seedFocus(false)
          worker.sendAttacherCaps(null)
        }
      })
      return
    }
    case 'ensure-spare':
      return replyAndClose(socket, { ok: true, op: 'ensure-spare' })
    case 'permission-response':
      return replyAndClose(socket, { ok: true, op: 'permission-response' })
    case 'subscribe': {
      const worker = workers.get(message.short)
      if (!worker) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        })
      }
      addLease(socket, null)
      writeLine(socket, {
        type: 'snapshot',
        record: worker.record,
        streamTail: worker.tail(message.tail ?? 200),
      })
      if (worker.record.outcome) {
        writeLine(socket, { type: 'settled', outcome: worker.record.outcome })
        socket.end()
        return
      }
      const subscriptions = [
        worker.onStream.subscribe(line =>
          writeLine(socket, { type: 'stream', line }),
        ),
        worker.onState.subscribe(patch =>
          writeLine(socket, { type: 'state', patch }),
        ),
        worker.onSettle.subscribe(outcome => {
          writeLine(socket, { type: 'settled', outcome })
          socket.end()
        }),
      ]
      socket.on('close', () => {
        for (const unsubscribe of subscriptions) unsubscribe()
      })
      return
    }
    default:
      return replyAndClose(socket, {
        ok: false,
        error: `unknown op: ${(message as { op: string }).op}`,
        code: 'EUNKNOWN',
      })
  }
}

/** The client of a lease request, when all its fields are there. */
function parseLeaseClient(value: unknown): LeaseClient | null {
  if (value === null || typeof value !== 'object') return null
  const client = value as Record<string, unknown>
  if (
    typeof client.label === 'string' &&
    typeof client.cwd === 'string' &&
    typeof client.pid === 'number'
  ) {
    return { label: client.label, cwd: client.cwd, pid: client.pid }
  }
  return null
}
