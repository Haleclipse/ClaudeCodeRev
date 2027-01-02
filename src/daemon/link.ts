import { connect, type Socket } from 'net'
import { StringDecoder } from 'string_decoder'
import { bgSupervisorNoun, daemonHint } from '../cli/fleetGate.js'
import { getCwd } from '../utils/cwd.js'
import { errorMessage } from '../utils/errors.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { readLines } from './lineReader.js'
import { getDaemonControlSockPath } from './paths.js'
import { DAEMON_PROTOCOL_VERSION } from './protocol.js'

/** A response line of the control socket. */
export type ControlResponse =
  | { ok: true; op: string; [field: string]: any }
  | { ok: false; error: string; code?: string; [field: string]: any }

/**
 * Send one request on the control socket and resolve with the first response
 * line. A timeout resolves with code ETIMEOUT; a socket error, unparseable
 * output, the connection closing or failing to start with ENOCONN.
 */
export async function sendControlRequest(
  request: object,
  options?: { timeoutMs?: number },
): Promise<ControlResponse> {
  let socket: Socket
  try {
    socket = connect(getDaemonControlSockPath())
  } catch (error) {
    return { ok: false, code: 'ENOCONN', error: errorMessage(error) }
  }
  const timeoutMs = options?.timeoutMs ?? 5000
  let resolve: (response: ControlResponse) => void
  const response = new Promise<ControlResponse>(r => {
    resolve = r
  })
  let settled = false
  const finish = (result: ControlResponse) => {
    if (settled) return
    settled = true
    socket.destroy()
    resolve(result)
  }
  socket.setTimeout(timeoutMs, () =>
    finish({ ok: false, code: 'ETIMEOUT', error: 'control socket timeout' }),
  )
  socket.on('error', error =>
    finish({ ok: false, code: 'ENOCONN', error: errorMessage(error) }),
  )
  socket.once('connect', () => {
    socket.write(jsonStringify(request) + '\n')
  })
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  socket.on('data', chunk => {
    buffer += decoder.write(chunk)
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    const line = buffer.slice(0, newline)
    try {
      finish(jsonParse(line))
    } catch (error) {
      finish({ ok: false, code: 'ENOCONN', error: errorMessage(error) })
    }
  })
  socket.once('close', () => {
    if (!settled) {
      finish({
        ok: false,
        code: 'ENOCONN',
        error: 'connection dropped mid-request — it may have restarted; retry',
      })
    }
  })
  return response
}

/**
 * Keep a lease connection to the daemon open, reconnecting 1s after a drop or a
 * connection that fails to start.
 * The lease carries `label`, the working directory and the pid of the holder.
 * Neither the socket nor the timer keeps the process alive. Returns a function
 * that releases the lease.
 */
export function holdDaemonLease(label: string): () => void {
  const client = { label, cwd: getCwd(), pid: process.pid }
  let released = false
  let socket: Socket | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const open = () => {
    if (released) return
    try {
      socket = connect(getDaemonControlSockPath())
    } catch {
      socket = null
      timer = setTimeout(open, 1000)
      timer.unref()
      return
    }
    socket.on('error', () => socket?.destroy())
    socket.once('connect', () =>
      socket?.write(
        jsonStringify({
          proto: DAEMON_PROTOCOL_VERSION,
          op: 'lease',
          client,
        }) + '\n',
      ),
    )
    socket.on('data', () => {})
    socket.once('close', () => {
      socket = null
      if (released) return
      timer = setTimeout(open, 1000)
      timer.unref()
    })
    socket.unref()
  }
  open()
  return () => {
    released = true
    if (timer) clearTimeout(timer)
    socket?.destroy()
  }
}

/**
 * Subscribe to a worker: every frame goes to `onFrame`; an error response, a
 * socket error, the connection closing or failing to start, or no line within
 * 10s goes to `onClose`.
 * Returns a function that unsubscribes.
 */
export function subscribeToWorker(
  short: string,
  tail: number,
  onFrame: (frame: any) => void,
  onClose: (reason: string) => void,
): () => void {
  let socket: Socket
  try {
    socket = connect(getDaemonControlSockPath())
  } catch (error) {
    queueMicrotask(() => onClose(errorMessage(error)))
    return () => {}
  }
  let closed = false
  let responded = false
  const close = (reason: string) => {
    if (closed) return
    closed = true
    onClose(reason)
  }
  // No line within 10s: the service is probably stalled
  socket.setTimeout(10_000, () => {
    if (!responded) {
      close(
        `${bgSupervisorNoun()} did not respond — it may be stalled${daemonHint('restart')}`,
      )
      socket.destroy()
    }
  })
  socket.on('error', error => close(errorMessage(error)))
  socket.on('close', () => close('control socket closed'))
  socket.on('connect', () =>
    socket.write(
      jsonStringify({
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'subscribe',
        short,
        tail,
      }) + '\n',
    ),
  )
  const stopReading = readLines(socket, line => {
    if (!responded) {
      responded = true
      socket.setTimeout(0)
    }
    try {
      const frame = jsonParse(line)
      if ('ok' in frame && frame.ok === false) close(frame.error)
      else onFrame(frame)
    } catch {}
  })
  return () => {
    closed = true
    stopReading()
    socket.destroy()
  }
}
