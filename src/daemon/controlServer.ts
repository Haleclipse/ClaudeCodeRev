// Server side of the control socket: one JSON request per line.

import { rm, unlink } from 'fs/promises'
import { createServer, type Socket } from 'net'
import { join } from 'path'
import { StringDecoder } from 'string_decoder'
import { bgSupervisorNoun } from '../cli/fleetGate.js'
import { CURSOR_HOME, ERASE_LINE, ERASE_SCREEN } from '../ink/termio/csi.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { errorMessage } from '../utils/errors.js'
import { logError } from '../utils/log.js'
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
  controlRequestSchema,
  DAEMON_PROTOCOL_VERSION,
  type Dispatch,
  type LeaseClient,
  MIN_DAEMON_PROTOCOL_VERSION,
} from './protocol.js'

/** Longest request line, and the most output queued for a client. */
const MAX_BUFFERED_BYTES = 1048576

export type ControlServer = {
  close(): Promise<void>
  /** Connections that keep the daemon from exiting. */
  leaseCount(): number
  onLeaseChange: ReturnType<typeof createSignal>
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
    })
    socket.once('close', () => {
      leases.delete(socket)
      logEvent('tengu_daemon_lease', {
        op: 'close' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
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
        jobs: Array.from(workers.values()).map(worker => worker.record),
      })
    case 'has': {
      const worker = workers.get(message.short)
      return replyAndClose(socket, {
        ok: true,
        op: 'has',
        alive: worker !== undefined && isAvailableWorker(worker),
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
      }
      worker.resize(message.cols, message.rows)
      return replyAndClose(socket, { ok: true, op: 'resize' })
    }
    case 'attach': {
      const worker = workers.get(message.short)
      if (!worker || worker.isKilling || worker.record.outcome) {
        return replyAndClose(socket, {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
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
        }) + '\n',
      )
      logEvent('tengu_bg_attach', {})
      // Hold the first output until the screen is cleared, 64KB have arrived
      // or 500ms have passed. A session that has written nothing by then gets a
      // placeholder and is asked to repaint every second until it clears the
      // screen.
      const homeAndClearLine = CURSOR_HOME + ERASE_LINE
      // Carried between chunks so a split sequence is still seen
      const tailLength = 6
      let held: string[] | null = []
      let heldLength = 0
      let previousTail = ''
      let cancelRepaint = () => {}
      let repaintTimer: ReturnType<typeof setInterval> | undefined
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
        release(true)
        if (nothingWritten && !socket.destroyed) {
          const state = worker.record.state
          const notice =
            state === 'starting' ||
            state === 'resuming' ||
            state === 'adopted' ||
            state === 'crashed'
              ? 'Session is starting — it will appear once ready. Ctrl+B then d to detach'
              : 'Waiting for session to redraw… Ctrl+B then d to detach'
          socket.write(
            ERASE_SCREEN + CURSOR_HOME + `\n  \x1b[2m${notice}\x1b[0m\n`,
          )
          repaintTimer = setInterval(() => {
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
      const unsubscribeStream = worker.onStream.subscribe(data => {
        if (socket.destroyed) return
        if (
          repaintTimer &&
          (data.includes(ERASE_SCREEN) || data.includes(homeAndClearLine))
        ) {
          clearInterval(repaintTimer)
          repaintTimer = undefined
        }
        if (held !== null) {
          const joined = previousTail + data
          if (
            joined.includes(ERASE_SCREEN) ||
            joined.includes(homeAndClearLine)
          ) {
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
        if (socket.writableLength > MAX_BUFFERED_BYTES) {
          socket.destroy()
          return
        }
        socket.write(data)
      })
      const attacherKey = message.attachId ?? socket
      worker.attachers.set(attacherKey, {
        cols: message.cols,
        rows: message.rows,
      })
      worker.noteActivity()
      cancelRepaint = worker.resizeForRepaint(message.cols, message.rows)
      const unsubscribeSettle = worker.onSettle.subscribe(() => socket.end())
      const decoder = new StringDecoder('utf8')
      if (rest.length) worker.write(decoder.write(rest))
      socket.on('data', chunk => worker.write(decoder.write(chunk)))
      socket.once('close', () => {
        if (repaintTimer) clearInterval(repaintTimer)
        cancelRepaint()
        release(false)
        const remainder = decoder.end()
        if (remainder) worker.write(remainder)
        unsubscribeStream()
        unsubscribeSettle()
        worker.attachers.delete(attacherKey)
        if (worker.attachers.size > 0) {
          // The terminal follows the latest remaining client
          const size = [...worker.attachers.values()].at(-1)!
          worker.resizeForRepaint(size.cols, size.rows)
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
