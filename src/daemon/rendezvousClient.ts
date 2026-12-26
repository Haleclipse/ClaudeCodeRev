// Supervisor side of a worker's rendezvous socket.

import { Socket } from 'net'
import { logEvent } from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { readLines } from './lineReader.js'
import { DAEMON_PROTOCOL_VERSION } from './protocol.js'

/** Delays between reconnects; the last one repeats. */
const RECONNECT_DELAYS_MS = [100, 250, 500, 1000, 2000]

const MAX_CONNECT_ATTEMPTS = 30

export type RendezvousConnection = {
  /** False when not connected or the write failed. */
  send(message: object): boolean
  close(): void
}

/**
 * Connect to a worker's rendezvous socket and greet it as the supervisor.
 * `onConnect` runs when a connection opens, messages with a `type` go to
 * `onMessage`, `onDisconnect` runs when an open connection closes, and the
 * connection is retried with backoff. A send after the last attempt starts the
 * attempts over.
 */
export function connectRendezvous(
  socketPath: string,
  onMessage: (message: any) => void,
  onDisconnect: () => void,
  onConnect?: () => void,
): RendezvousConnection {
  let current: Socket | undefined
  let closed = false
  let attempts = 0
  // Set once the last attempt has failed, so it is reported once
  let exhausted = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function connect() {
    if (closed) return
    const socket = new Socket()
    let connected = false
    socket.on('error', () => scheduleReconnect())
    socket.once('close', () => {
      if (current === socket) current = undefined
      if (closed) return
      if (connected) onDisconnect()
      scheduleReconnect()
    })
    socket.once('connect', () => {
      connected = true
      attempts = 0
      exhausted = false
      current = socket
      onConnect?.()
      socket.write(
        jsonStringify({
          proto: DAEMON_PROTOCOL_VERSION,
          role: 'supervisor',
          supervisorPid: process.pid,
        }) + '\n',
      )
      readLines(socket, line => {
        let message: unknown
        try {
          message = jsonParse(line)
        } catch {
          return
        }
        if (message && typeof message === 'object' && 'type' in message) {
          onMessage(message)
        }
      })
    })
    socket.connect(socketPath)
  }

  function scheduleReconnect() {
    if (closed || timer || exhausted) return
    if (attempts >= MAX_CONNECT_ATTEMPTS) {
      exhausted = true
      logForDebugging(
        `[bg-rv] ${socketPath}: ${attempts} connect attempts failed — giving up (pid-poll is liveness backstop)`,
        { level: 'warn' },
      )
      logEvent('tengu_bg_rv_connect_exhausted', { attempts })
      return
    }
    const delay =
      RECONNECT_DELAYS_MS[Math.min(attempts, RECONNECT_DELAYS_MS.length - 1)]
    attempts++
    timer = setTimeout(() => {
      timer = undefined
      connect()
    }, delay)
    timer.unref()
  }

  connect()
  return {
    send(message) {
      if (!current || current.destroyed) {
        if (attempts >= MAX_CONNECT_ATTEMPTS) {
          attempts = 0
          exhausted = false
          scheduleReconnect()
        }
        return false
      }
      try {
        current.write(jsonStringify(message) + '\n')
        return true
      } catch (error) {
        logForDebugging(`[bg-rv] send failed: ${String(error)}`)
        return false
      }
    },
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      current?.destroy()
      current = undefined
    },
  }
}
