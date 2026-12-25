// The attach client of `claude attach` and the agents view: relays the
// terminal to a background session over the daemon's control socket.
import { randomUUID } from 'crypto'
import { connect } from 'net'
import type { AttacherCaps } from '../bootstrap/state.js'
import {
  enterAltScreenSequence,
  leaveAltScreenSequence,
} from '../ink/terminal.js'
import {
  CURSOR_HOME,
  ERASE_SCREEN,
  RESET_SCROLL_REGION,
} from '../ink/termio/csi.js'
import { decreset, decset, ESU, SHOW_CURSOR } from '../ink/termio/dec.js'
import { logEvent } from '../services/analytics/index.js'
import { env } from '../utils/env.js'
import { errorMessage } from '../utils/errors.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { sendControlRequest } from './link.js'
// Keep this import after link: import order is module init order
import { createDecModeTracker } from './decModes.js'
import { getDaemonControlSockPath } from './paths.js'
import {
  DAEMON_DETACH_SEQUENCE,
  DAEMON_PROTOCOL_VERSION,
  extractDetachMessage,
} from './protocol.js'

// Ctrl+B is the prefix key; Ctrl+B d detaches. Ctrl+Z detaches at once.
const PREFIX_KEY = 2
const CTRL_Z = 26
const DETACH_KEY = 100

// The same keys as terminals send them with extended keyboard reporting
// (CSI u and modifyOtherKeys)
const CTRL_B_CSI_U = Buffer.from('\x1B[98;5u', 'latin1')
const CTRL_B_OTHER_KEYS = Buffer.from('\x1B[27;5;98~', 'latin1')
const CTRL_Z_CSI_U = Buffer.from('\x1B[122;5u', 'latin1')
const CTRL_Z_OTHER_KEYS = Buffer.from('\x1B[27;5;122~', 'latin1')

/** DAEMON_DETACH_SEQUENCE as bytes. */
const DETACH_SEQUENCE_BUFFER = Buffer.from(DAEMON_DETACH_SEQUENCE, 'ascii')

export type AttachResult = {
  outcome: 'detached' | 'disconnected' | 'error'
  /** The detach message, or why the attach ended. */
  msg?: string
}

// Whether `buffer` holds `sequence` at `offset`
function matchesAt(buffer: Buffer, offset: number, sequence: Buffer): boolean {
  return (
    buffer.length - offset >= sequence.length &&
    buffer.compare(
      sequence,
      0,
      sequence.length,
      offset,
      offset + sequence.length,
    ) === 0
  )
}

// Length of the longest tail of `data` that begins the detach sequence
function matchDetachPrefix(data: Buffer): number {
  const longest = Math.min(data.length, DETACH_SEQUENCE_BUFFER.length - 1)
  outer: for (let length = longest; length > 0; length--) {
    const start = data.length - length
    for (let i = 0; i < length; i++) {
      if (data[start + i] !== DETACH_SEQUENCE_BUFFER[i]) continue outer
    }
    return length
  }
  return 0
}

/**
 * Attach the terminal to the session until it detaches or the link drops. The
 * DEC modes the session has on are turned on while attached, and those it has
 * on at the end are reset. With `holdScreenOnDisconnect`, a dropped link leaves
 * the alt screen up.
 */
export async function attachToSession(
  short: string,
  options: {
    stdin?: NodeJS.ReadStream
    stdout?: NodeJS.WriteStream
    holdScreenOnDisconnect?: boolean
  } = {},
): Promise<AttachResult> {
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const cols = 'columns' in stdout ? (stdout.columns ?? 120) : 120
  const rows = 'rows' in stdout ? (stdout.rows ?? 30) : 30
  let lastCols = cols
  let lastRows = rows
  const attachId = randomUUID()
  const startedAt = Date.now()
  let ackMs: number | undefined
  let firstFrameLogged = false
  function logFirstFrame(): void {
    if (firstFrameLogged) return
    firstFrameLogged = true
    logEvent('tengu_bg_attach_first_frame', {
      ms: Date.now() - startedAt,
      ack_ms: ackMs,
    })
  }
  let resolveResult: (result: AttachResult) => void
  const result = new Promise<AttachResult>(resolve => {
    resolveResult = resolve
  })
  let done = false
  let attached = false
  let prefixPending = false
  // Follows the DEC modes that the session turns on, to reset them on detach
  const decModeTracker = createDecModeTracker()
  const wasRaw = 'isRaw' in stdin ? Boolean(stdin.isRaw) : false
  const socket = connect(getDaemonControlSockPath())

  function finish(outcome: AttachResult['outcome'], msg?: string): void {
    if (done) return
    done = true
    if (attached) {
      const holdScreen =
        outcome === 'disconnected' && options.holdScreenOnDisconnect
      stdout.write(
        ESU +
          decModeTracker.snapshot().map(decreset).reverse().join('') +
          SHOW_CURSOR +
          '\x1b[0m' +
          RESET_SCROLL_REGION +
          (holdScreen ? '' : leaveAltScreenSequence()),
      )
    }
    if ('setRawMode' in stdin) stdin.setRawMode(wasRaw)
    stdin.removeListener('readable', onReadable)
    stdin.removeListener('end', onStdinEnd)
    if ('removeListener' in stdout) stdout.removeListener('resize', onResize)
    socket.destroy()
    resolveResult({ outcome, msg })
  }

  function onResize(): void {
    if (done) return
    const newCols = 'columns' in stdout ? (stdout.columns ?? cols) : cols
    const newRows = 'rows' in stdout ? (stdout.rows ?? rows) : rows
    // Clear the screen when the terminal shrinks
    if (newCols < lastCols || newRows < lastRows) {
      stdout.write(ERASE_SCREEN + CURSOR_HOME)
    }
    lastCols = newCols
    lastRows = newRows
    sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'resize',
      short,
      cols: newCols,
      rows: newRows,
      attachId,
    })
  }

  // Keystrokes go to the session, except the detach keys
  function onInput(input: Buffer | string): void {
    if (done) return
    const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
    let forwarded = 0
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]!
      if (prefixPending) {
        prefixPending = false
        if (i > forwarded) socket.write(bytes.subarray(forwarded, i))
        if (byte === DETACH_KEY) return finish('detached')
        socket.write(Buffer.from([PREFIX_KEY, byte]))
        forwarded = i + 1
        continue
      }
      if (
        byte === CTRL_Z ||
        matchesAt(bytes, i, CTRL_Z_CSI_U) ||
        matchesAt(bytes, i, CTRL_Z_OTHER_KEYS)
      ) {
        if (i > forwarded) socket.write(bytes.subarray(forwarded, i))
        return finish('detached')
      }
      const prefixLength =
        byte === PREFIX_KEY
          ? 1
          : matchesAt(bytes, i, CTRL_B_CSI_U)
            ? CTRL_B_CSI_U.length
            : matchesAt(bytes, i, CTRL_B_OTHER_KEYS)
              ? CTRL_B_OTHER_KEYS.length
              : 0
      if (prefixLength) {
        if (i > forwarded) socket.write(bytes.subarray(forwarded, i))
        // Swallow the whole sequence and wait for the next key
        i += prefixLength - 1
        forwarded = i + 1
        prefixPending = true
      }
    }
    if (forwarded < bytes.length) socket.write(bytes.subarray(forwarded))
  }

  function onReadable(): void {
    let chunk
    while ((chunk = stdin.read()) !== null) onInput(chunk)
  }

  // Nothing more can be typed
  function onStdinEnd(): void {
    finish('detached')
  }

  let ackBuffer: Buffer = Buffer.alloc(0)
  // A partial detach sequence held back until the next chunk
  let heldOutput: Buffer = Buffer.alloc(0)

  function onOutput(chunk: Buffer): void {
    if (done) return
    const data =
      heldOutput.length > 0 ? Buffer.concat([heldOutput, chunk]) : chunk
    const detachAt = data.indexOf(DETACH_SEQUENCE_BUFFER)
    if (detachAt >= 0) {
      const before = data.subarray(0, detachAt)
      if (detachAt > 0) {
        stdout.write(before)
        decModeTracker.feed(before.toString('latin1'))
        logFirstFrame()
      }
      heldOutput = Buffer.alloc(0)
      return finish('detached', extractDetachMessage(before))
    }
    const partial = matchDetachPrefix(data)
    if (data.length > partial) {
      const output = data.subarray(0, data.length - partial)
      stdout.write(output)
      decModeTracker.feed(output.toString('latin1'))
      logFirstFrame()
    }
    heldOutput =
      partial > 0
        ? Buffer.from(data.subarray(data.length - partial))
        : Buffer.alloc(0)
  }

  socket.on('data', chunk => {
    if (done) return
    if (attached) {
      onOutput(chunk)
      return
    }
    // The first line is the ack; output follows it
    ackBuffer = Buffer.concat([ackBuffer, chunk])
    const newline = ackBuffer.indexOf(10)
    if (newline < 0) return
    const line = ackBuffer.subarray(0, newline).toString('utf8')
    const rest = ackBuffer.subarray(newline + 1)
    let ack
    try {
      ack = jsonParse(line)
    } catch (error) {
      return finish('error', `bad ack: ${errorMessage(error)}`)
    }
    if (!ack.ok) return finish('error', `${ack.code}: ${ack.error}`)
    attached = true
    ackMs = Date.now() - startedAt
    const decModes = (ack.op === 'attach' ? ack.decModes : undefined) ?? []
    const ackModes = decModes.map(decset).join('')
    decModeTracker.feed(ackModes)
    stdout.write(
      enterAltScreenSequence() + ackModes + '\n  \x1B[2mAttaching…\x1B[0m\n',
    )
    if ('setRawMode' in stdin) stdin.setRawMode(true)
    if ('on' in stdout) stdout.on('resize', onResize)
    stdin.on('readable', onReadable)
    stdin.once('end', onStdinEnd)
    onReadable()
    if (rest.length) onOutput(rest)
  })
  socket.on('error', error => finish('error', errorMessage(error)))
  socket.once('close', () => {
    if (!done) {
      finish(attached ? 'disconnected' : 'error', 'control socket closed')
    }
  })
  socket.once('connect', () => {
    socket.write(
      jsonStringify({
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'attach',
        short,
        cols,
        rows,
        attachId,
        caps: localTerminalCaps(),
      }) + '\n',
    )
  })
  return result
}

// The terminal this client runs in, reported to the session it attaches to
function localTerminalCaps(): AttacherCaps {
  return {
    terminal: env.terminal,
    mux: process.env.TMUX
      ? 'tmux'
      : process.env.ZELLIJ != null
        ? 'zellij'
        : process.env.STY
          ? 'screen'
          : null,
    ssh: env.isSSH(),
  }
}
