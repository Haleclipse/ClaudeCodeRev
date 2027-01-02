// The attach client of `claude attach` and the agents view: relays the
// terminal to a background session over the daemon's control socket.
import chalk from 'chalk'
import { randomUUID } from 'crypto'
import { connect, type Socket } from 'net'
import type { AttacherCaps } from '../bootstrap/state.js'
import { bgSupervisorNoun, daemonHint } from '../cli/fleetGate.js'
import { markAgentsFleetUsed } from '../cli/fleetUsage.js'
import { isBsAsCtrlBackspace } from '../ink/parse-keypress.js'
import { isWheelFloodTerminal } from '../ink/scrollWheelConfig.js'
import { supportsHyperlinks } from '../ink/supports-hyperlinks.js'
import {
  enterAltScreenSequence,
  isProgressReportingAvailable,
  leaveAltScreenSequence,
  reenableExtendedKeysSequence,
} from '../ink/terminal.js'
import {
  CURSOR_HOME,
  ERASE_SCREEN,
  RESET_SCROLL_REGION,
} from '../ink/termio/csi.js'
import {
  decreset,
  decset,
  ESU,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from '../ink/termio/dec.js'
import { CLEAR_ITERM2_PROGRESS } from '../ink/termio/osc.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { env } from '../utils/env.js'
import { errorMessage } from '../utils/errors.js'
import { execFileNoThrow } from '../utils/execFileNoThrow.js'
import { getPlatform } from '../utils/platform.js'
import { safeSetRawMode } from '../utils/safeSetRawMode.js'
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
// BS, which some Windows terminals send for Backspace: the session gets DEL
const BACKSPACE_BYTE = 8
const DEL_BYTES = Buffer.from([127])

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

// Length of the longest tail of `data` that begins `sequence`
function matchDetachPrefix(data: Buffer, sequence: Buffer): number {
  const longest = Math.min(data.length, sequence.length - 1)
  outer: for (let length = longest; length > 0; length--) {
    const start = data.length - length
    for (let i = 0; i < length; i++) {
      if (data[start + i] !== sequence[i]) continue outer
    }
    return length
  }
  return 0
}

const EMPTY_BUFFER = Buffer.alloc(0)

// The tmux server is told of RGB support once per process
let tmuxRgbRequested = false

/**
 * Attach the terminal to the session until it detaches or the link drops. The
 * DEC modes the session has on are turned on while attached, and those it has
 * on at the end are reset. With `holdScreenOnDisconnect`, a dropped link leaves
 * the alt screen up; with `alreadyInAlt` the caller holds the alt screen, which
 * is neither entered nor left. `holdingFrame` tells the supervisor the last
 * frame is still on screen.
 */
export async function attachToSession(
  short: string,
  options: {
    stdin?: NodeJS.ReadStream
    stdout?: NodeJS.WriteStream
    holdScreenOnDisconnect?: boolean
    alreadyInAlt?: boolean
    holdingFrame?: boolean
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
  // What the ack says about the session
  let via: string | undefined
  let tempo: string | undefined
  let state: string | undefined
  let firstFrameLogged = false
  function logFirstFrame(): void {
    if (firstFrameLogged) return
    firstFrameLogged = true
    markAgentsFleetUsed()
    logEvent('tengu_bg_attach_first_frame', {
      ms: Date.now() - startedAt,
      ack_ms: ackMs,
      via: via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      tempo:
        tempo as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      state:
        state as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
  let resolveResult: (result: AttachResult) => void
  const result = new Promise<AttachResult>(resolve => {
    resolveResult = resolve
  })
  let done = false
  let attached = false
  let prefixPending = false
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  // The size before the current burst of resize events
  let burstCols = cols
  let burstRows = rows
  // Follows the DEC modes that the session turns on, to reset them on detach
  const decModeTracker = createDecModeTracker()
  const extendedKeys = reenableExtendedKeysSequence()
  const rewriteBackspace =
    getPlatform() === 'windows' && !isBsAsCtrlBackspace()
  // With `holdScreenOnDisconnect`, Windows stays in raw mode after the attach
  const wasRaw =
    options.holdScreenOnDisconnect && getPlatform() === 'windows'
      ? true
      : 'isRaw' in stdin
        ? Boolean(stdin.isRaw)
        : false
  // On Windows the cursor stays hidden while attached
  const hideCursor = getPlatform() === 'windows'
  const showCursorBytes = Buffer.from(SHOW_CURSOR, 'ascii')
  let socket: Socket
  try {
    socket = connect(getDaemonControlSockPath())
  } catch (error) {
    return { outcome: 'error', msg: errorMessage(error) }
  }
  // No ack within 10s: the service is probably stalled
  socket.setTimeout(10_000, () => {
    if (!attached) {
      finish(
        'error',
        `${bgSupervisorNoun()} did not respond — it may be stalled${daemonHint('restart')}`,
      )
    }
  })

  function finish(outcome: AttachResult['outcome'], msg?: string): void {
    if (done) return
    done = true
    logEvent('tengu_bg_attach_outcome', {
      outcome:
        outcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      got_ack: attached,
      got_first_frame: firstFrameLogged,
      ms: Date.now() - startedAt,
      via: via as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      tempo:
        tempo as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (attached) {
      const holdScreen =
        options.alreadyInAlt ||
        (outcome === 'disconnected' && options.holdScreenOnDisconnect)
      stdout.write(
        ESU +
          decModeTracker.snapshot().map(decreset).reverse().join('') +
          SHOW_CURSOR +
          '\x1b[0m' +
          // Keep the cursor where it is: the scroll region reset homes it
          '\x1b7' +
          RESET_SCROLL_REGION +
          '\x1b8' +
          (isProgressReportingAvailable() ? CLEAR_ITERM2_PROGRESS : '') +
          (holdScreen ? '' : leaveAltScreenSequence()),
      )
    }
    if (!wasRaw) safeSetRawMode(stdin, false)
    stdin.removeListener('readable', onReadable)
    stdin.removeListener('end', onStdinEnd)
    if ('removeListener' in stdout) stdout.removeListener('resize', onResize)
    clearTimeout(resizeTimer)
    socket.destroy()
    resolveResult({ outcome, msg })
  }

  // Resize events are sent on once they pause for 50ms
  function onResize(): void {
    if (done) return
    if (resizeTimer === undefined) {
      burstCols = lastCols
      burstRows = lastRows
    }
    lastCols = 'columns' in stdout ? (stdout.columns ?? cols) : cols
    lastRows = 'rows' in stdout ? (stdout.rows ?? rows) : rows
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined
      if (done) return
      // Clear the screen when the terminal ends up smaller
      if (lastCols < burstCols || lastRows < burstRows) {
        stdout.write(ERASE_SCREEN + CURSOR_HOME)
      }
      sendControlRequest({
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'resize',
        short,
        cols: lastCols,
        rows: lastRows,
        attachId,
      })
    }, 50)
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
      if (rewriteBackspace && byte === BACKSPACE_BYTE) {
        if (i > forwarded) socket.write(bytes.subarray(forwarded, i))
        socket.write(DEL_BYTES)
        forwarded = i + 1
        continue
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

  let ackBuffer: Buffer = EMPTY_BUFFER
  // A partial detach sequence held back until the next chunk
  let heldOutput: Buffer = EMPTY_BUFFER
  // A partial "show cursor" sequence held back until the next chunk
  let heldCursor: Buffer = EMPTY_BUFFER

  // With the cursor hidden, the session's "show cursor" sequences are dropped
  function stripShowCursor(chunk: Buffer): Buffer {
    if (!hideCursor) return chunk
    const hasHeld = heldCursor.length > 0,
      data = hasHeld ? Buffer.concat([heldCursor, chunk]) : chunk
    if (hasHeld) heldCursor = EMPTY_BUFFER
    const first = data.indexOf(showCursorBytes)
    if (first < 0) {
      const partial = matchDetachPrefix(data, showCursorBytes)
      if (partial === 0) return data
      heldCursor = Buffer.from(data.subarray(data.length - partial))
      return data.subarray(0, data.length - partial)
    }
    const pieces: Buffer[] = []
    let start = 0,
      at = first
    for (;;) {
      if (at > start) pieces.push(data.subarray(start, at))
      start = at + showCursorBytes.length
      at = data.indexOf(showCursorBytes, start)
      if (at < 0) break
    }
    const rest = data.subarray(start),
      partial = matchDetachPrefix(rest, showCursorBytes)
    if (partial > 0) {
      heldCursor = Buffer.from(rest.subarray(rest.length - partial))
    }
    if (rest.length > partial) {
      pieces.push(rest.subarray(0, rest.length - partial))
    }
    if (pieces.length === 0) return EMPTY_BUFFER
    if (pieces.length === 1) return pieces[0]!
    return Buffer.concat(pieces)
  }

  function writeOutput(output: Buffer): void {
    stdout.write(output)
    decModeTracker.feed(output.toString('latin1'), mode => {
      // With focus reporting (DECSET 1004) turned on, ask for the extended
      // keys again
      if (mode === 1004 && extendedKeys) stdout.write(extendedKeys)
    })
    logFirstFrame()
  }

  function onOutput(chunk: Buffer): void {
    if (done) return
    const data =
      heldOutput.length > 0 ? Buffer.concat([heldOutput, chunk]) : chunk
    const detachAt = data.indexOf(DETACH_SEQUENCE_BUFFER)
    if (detachAt >= 0) {
      const before = data.subarray(0, detachAt)
      if (detachAt > 0) {
        const output = stripShowCursor(before)
        if (output.length > 0) writeOutput(output)
      }
      heldOutput = EMPTY_BUFFER
      heldCursor = EMPTY_BUFFER
      return finish('detached', extractDetachMessage(before))
    }
    const partial = matchDetachPrefix(data, DETACH_SEQUENCE_BUFFER)
    if (data.length > partial) {
      const complete = data.subarray(0, data.length - partial),
        output = stripShowCursor(complete)
      if (output.length > 0) writeOutput(output)
    }
    heldOutput =
      partial > 0
        ? Buffer.from(data.subarray(data.length - partial))
        : EMPTY_BUFFER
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
    socket.setTimeout(0)
    ackMs = Date.now() - startedAt
    via = ack.op === 'attach' ? ack.via : undefined
    tempo = ack.op === 'attach' ? ack.tempo : undefined
    state = ack.op === 'attach' ? ack.state : undefined
    if (process.env.TMUX && !tmuxRgbRequested) {
      tmuxRgbRequested = true
      void execFileNoThrow('tmux', [
        'set',
        '-as',
        'terminal-features',
        ',*:RGB',
      ])
    }
    const decModes = (ack.op === 'attach' ? ack.decModes : undefined) ?? []
    const ackModes = decModes.map(decset).join('')
    decModeTracker.feed(ackModes)
    stdout.write(
      options.alreadyInAlt
        ? HIDE_CURSOR + reenableExtendedKeysSequence() + ackModes
        : enterAltScreenSequence() +
            ackModes +
            (hideCursor ? HIDE_CURSOR : '') +
            '\n  \x1B[2mAttaching…\x1B[0m\n',
    )
    if ('ref' in stdin) stdin.ref()
    safeSetRawMode(stdin, true)
    if ('on' in stdout) stdout.on('resize', onResize)
    stdin.on('readable', onReadable)
    // Leaves stdin paused, its data read through 'readable'
    if ('resume' in stdin && 'pause' in stdin) {
      stdin.resume()
      stdin.pause()
    }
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
        ...(options.holdingFrame && { holdingFrame: true }),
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
    wheelFlood: isWheelFloodTerminal(),
    hyperlinks: supportsHyperlinks(),
    progressReporting: isProgressReportingAvailable(),
    wtSession: !!process.env.WT_SESSION,
    isVscodeTerm: process.env.TERM_PROGRAM === 'vscode',
    browser: process.env.BROWSER ?? null,
    colorLevel: chalk.level,
    editor:
      process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || null,
  }
}
