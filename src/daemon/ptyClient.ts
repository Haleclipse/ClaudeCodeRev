// Client side of a pty host, shaped like an IPty. It reconnects with backoff
// and declares the host dead when it is gone or cannot be reached.
import { readFile, unlink } from 'fs/promises'
import { Socket } from 'net'
import { StringDecoder } from 'string_decoder'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { getErrnoCode } from '../utils/errors.js'
import {
  getProcessStartTime,
  getProcessStartTokenSync,
  isSameProcessStartSync,
  sigtermWithEscalation,
} from '../utils/genericProcessUtils.js'
import { getPlatform } from '../utils/platform.js'
import { createSignal } from '../utils/signal.js'
import { getPtyErrorPath } from './paths.js'
import {
  createFrameDecoder,
  encodeControlFrame,
  encodeDataFrame,
  FRAME_KIND_DATA,
  MAX_FRAME_PAYLOAD_BYTES,
  type PtyFrame,
} from './ptyProtocol.js'

const RECONNECT_BACKOFF_MS = [50, 100, 250, 500, 1000, 2000]
const MAX_CONNECT_ATTEMPTS = 30
/** Countdown started when a live host drops the client; 0 means dead. */
const DROPPED_RECONNECT_COUNTDOWN = 4
const DRAIN_TIMEOUT_MS = 10000
const WRITE_HIGH_WATER_BYTES = 8 * MAX_FRAME_PAYLOAD_BYTES
const BACKLOG_RECHECK_MS = 50

export type PtyHandle = {
  /** The pty host process, leader of the session's process group. */
  pid: number
  replPid(): number
  replVersion(): string | undefined
  onResume(listener: () => void): void
  write(data: string): void
  resize(cols: number, rows: number): boolean
  kill(signal?: string): void
  dispose(): void
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(
    listener: (event: { exitCode: number; signal?: string }) => void,
  ): { dispose(): void }
}

/**
 * `procStart` is given for a host adopted from the roster; `short` names the
 * session in events; `host` is the host process when this one started it, and
 * gives the exit code and signal of a host that is gone.
 */
export function connectPtyHost(
  sock: string,
  pid: number,
  procStart?: string,
  short?: string,
  host?: Pick<Bun.Subprocess, 'exited' | 'signalCode'>,
): PtyHandle {
  const data = createSignal<[string]>()
  const exit = createSignal<[{ exitCode: number; signal?: string }]>()
  let resumeListener: (() => void) | undefined
  const decoder = new StringDecoder('utf8')
  let socket: Socket | undefined
  let disposed = false
  let exited = false
  let attempts = 0
  let droppedCountdown = 0
  let reconnectTimer: NodeJS.Timeout | undefined
  let killTimer: NodeJS.Timeout | undefined
  let drainTimer: NodeJS.Timeout | undefined
  let backlogTimer: NodeJS.Timeout | undefined
  let replPid = 0
  let replVersion: string | undefined
  let greeted = false
  let replaying = false
  // The last connect error was a missing socket file
  let socketMissing = false
  let startTime = procStart
  if (startTime === undefined) {
    void getProcessStartTime(pid, { skipCache: true }).then(value => {
      startTime = value
    })
  }
  // Frames written while disconnected, up to 2 frame payloads
  let pending: Buffer[] = []
  let pendingBytes = 0

  function sendFrame(frame: Buffer): boolean {
    if (socket) {
      if (socket.destroyed) return false
      if (!socket.write(frame)) {
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            drainTimer = undefined
            socket?.destroy()
          }, DRAIN_TIMEOUT_MS)
          drainTimer.unref()
        }
        if (!backlogTimer && socket.writableLength > WRITE_HIGH_WATER_BYTES) {
          backlogTimer = setTimeout(() => {
            backlogTimer = undefined
            if (
              socket &&
              !socket.destroyed &&
              socket.writableLength > WRITE_HIGH_WATER_BYTES
            ) {
              clearBackpressureTimers()
              socket.destroy()
            }
          }, BACKLOG_RECHECK_MS)
          backlogTimer.unref()
        }
      }
      return true
    }
    if (pendingBytes < 2 * MAX_FRAME_PAYLOAD_BYTES) {
      pending.push(frame)
      pendingBytes += frame.length
    }
    return false
  }

  function clearBackpressureTimers(): void {
    if (drainTimer) {
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
    if (backlogTimer) {
      clearTimeout(backlogTimer)
      backlogTimer = undefined
    }
  }

  function emitExit(exitCode: number, signal?: string): void {
    if (exited) return
    exited = true
    disposed = true
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    clearBackpressureTimers()
    socket?.destroy()
    socket = undefined
    const rest = decoder.end()
    if (rest) data.emit(rest)
    exit.emit({ exitCode, signal })
  }

  // `via`: how the loss was found
  function hostDied(via: 'close' | 'connect' | 'hung'): void {
    readFile(getPtyErrorPath(sock), 'utf8')
      .then(message => {
        logForDebugging(`[bg-pty] host crash: ${message.trim()}`, {
          level: 'warn',
        })
        return true
      })
      .catch(() => false)
      .then(hadBreadcrumb =>
        logEvent('tengu_bg_ptyhost_crash', {
          hadBreadcrumb,
          hadHello: greeted,
          via: via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          short:
            short as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      )
    // A hung host still has a live pid: check it is the same process
    sigtermWithEscalation(
      replPid ? [-pid, replPid] : [-pid],
      via !== 'hung' ? undefined : startTime,
    )
    // Wait up to a second for a host of our own to report how it ended
    if (host) {
      host.exited.then(
        code => emitExit(code, host.signalCode ?? undefined),
        () => emitExit(-1),
      )
      setTimeout(emitExit, 1000, -1).unref()
      return
    }
    emitExit(-1)
  }

  function handleFrame(frame: PtyFrame): void {
    if (frame.kind === FRAME_KIND_DATA) {
      if (!replaying) data.emit(decoder.write(frame.payload))
    } else if (frame.ctrl.t === 'hello') {
      // A second hello is a reconnect: drop the replayed output until `live`
      if (greeted) {
        replaying = true
        decoder.end()
      }
      greeted = true
      replPid = frame.ctrl.replPid
      replVersion = frame.ctrl.version
    } else if (frame.ctrl.t === 'live') {
      if (replaying) {
        replaying = false
        resumeListener?.()
      }
    } else if (frame.ctrl.t === 'exit') {
      emitExit(frame.ctrl.code, frame.ctrl.signal)
    }
  }

  function connect(): void {
    if (disposed) return
    const client = new Socket()
    let connected = false
    client.on('error', error => {
      socketMissing = getErrnoCode(error) === 'ENOENT'
      scheduleReconnect()
    })
    client.once('close', () => {
      if (socket === client) {
        socket = undefined
        clearBackpressureTimers()
      }
      if (disposed) return
      if (connected && !exited) {
        try {
          process.kill(pid, 0)
          logForDebugging('[bg-pty] dropped by host; reconnecting', {
            level: 'debug',
          })
          droppedCountdown = DROPPED_RECONNECT_COUNTDOWN
          attempts = 0
          scheduleReconnect()
          return
        } catch {}
        hostDied('close')
        return
      }
      scheduleReconnect()
    })
    client.once('connect', () => {
      connected = true
      attempts = 0
      droppedCountdown = 0
      socket = client
      client.on('drain', clearBackpressureTimers)
      unlink(getPtyErrorPath(sock)).catch(() => {})
      for (const frame of pending.splice(0)) sendFrame(frame)
      pendingBytes = 0
      const decode = createFrameDecoder(handleFrame, message => {
        logForDebugging(`[bg-pty] frame error: ${message}`, {
          level: 'warn',
        })
        client.destroy()
      })
      client.on('data', decode)
    })
    client.connect(sock)
  }

  function scheduleReconnect(): void {
    if (disposed || reconnectTimer) return
    try {
      process.kill(pid, 0)
    } catch {
      hostDied('connect')
      return
    }
    if (droppedCountdown > 0 && --droppedCountdown === 0) {
      hostDied('hung')
      return
    }
    // An adopted host whose socket file is gone cannot be reached again
    if (procStart !== undefined && socketMissing && attempts >= 3) {
      logForDebugging(
        `[bg-pty] ${sock}: ENOENT on adopt — sock file externally deleted; respawning`,
        { level: 'warn' },
      )
      logEvent('tengu_bg_adopt_sock_unlinked', {})
      attempts = MAX_CONNECT_ATTEMPTS
    }
    if (attempts >= MAX_CONNECT_ATTEMPTS) {
      logForDebugging(
        `[bg-pty] ${sock}: ${attempts} connect attempts failed; treating host as dead`,
        { level: 'warn' },
      )
      const currentStartTime = startTime && getProcessStartTokenSync(pid)
      // Spare the process only if it is clearly not the one we started
      if (
        !startTime ||
        !currentStartTime ||
        startTime === currentStartTime
      ) {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {}
        }
      }
      emitExit(-1)
      return
    }
    const delay =
      RECONNECT_BACKOFF_MS[
        Math.min(attempts, RECONNECT_BACKOFF_MS.length - 1)
      ]
    attempts++
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connect()
    }, delay)
    reconnectTimer.unref()
  }

  connect()
  return {
    pid,
    replPid: () => replPid,
    replVersion: () => replVersion,
    onResume: listener => {
      resumeListener = listener
    },
    write: text => {
      if (exited) return
      const bytes = Buffer.from(text, 'utf8')
      const step = MAX_FRAME_PAYLOAD_BYTES - 1
      for (let offset = 0; offset < bytes.length; offset += step) {
        sendFrame(encodeDataFrame(bytes.subarray(offset, offset + step)))
      }
    },
    resize: (cols, rows) =>
      sendFrame(encodeControlFrame({ t: 'resize', cols, rows })),
    kill: signal => {
      const sig = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM'
      const sent = sendFrame(encodeControlFrame({ t: 'kill', sig }))
      if (getPlatform() === 'windows' && sig === 'SIGTERM' && sent) {
        if (killTimer) clearTimeout(killTimer)
        killTimer = setTimeout(
          (hostPid: number, fail: (exitCode: number) => void) => {
            if (!isSameProcessStartSync(hostPid, startTime)) {
              fail(-1)
              return
            }
            try {
              process.kill(hostPid, 'SIGKILL')
            } catch {
              fail(-1)
            }
          },
          5000,
          pid,
          emitExit,
        )
        killTimer.unref()
        return
      }
      try {
        process.kill(-pid, sig)
      } catch {
        try {
          process.kill(pid, sig)
        } catch {
          emitExit(-1)
        }
      }
      // Still running after a SIGTERM: kill the process group
      if (sig === 'SIGTERM' && !exited) {
        if (killTimer) clearTimeout(killTimer)
        killTimer = setTimeout(
          (hostPid: number, fail: (exitCode: number) => void) => {
            if (!isSameProcessStartSync(hostPid, startTime)) {
              fail(-1)
              return
            }
            try {
              process.kill(-hostPid, 'SIGKILL')
            } catch {
              try {
                process.kill(hostPid, 'SIGKILL')
              } catch {
                fail(-1)
              }
            }
          },
          5000,
          pid,
          emitExit,
        )
        killTimer.unref()
      }
    },
    dispose: () => {
      disposed = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
      clearBackpressureTimers()
      socket?.destroy()
      socket = undefined
    },
    onData: listener => ({ dispose: data.subscribe(listener) }),
    onExit: listener => ({ dispose: exit.subscribe(listener) }),
  }
}
