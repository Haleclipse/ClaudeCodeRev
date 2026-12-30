/**
 * Terminal escape sequences a hook asks Claude Code to write on its behalf:
 * only BEL and the notification / title OSCs get through. They go to the
 * terminal through the writer the UI registered, if any.
 */
import { BEL, ESC } from '../ink/termio/ansi.js'
import { osc, wrapForMultiplexer } from '../ink/termio/osc.js'

const ALLOWED_OSC_CODES = new Set([0, 1, 2, 9, 99, 777])

const MAX_TERMINAL_SEQUENCE_BYTES = 4096

type TerminalWriter = (data: string) => void

type Segment = { kind: 'bel' } | { kind: 'osc'; ps: number; payload: string }

const terminalWriters: TerminalWriter[] = []

// Drop the C0 and C1 control characters and DEL of an OSC payload
function stripControlCharacters(payload: string): string {
  let result = ''
  for (let i = 0; i < payload.length; i++) {
    const code = payload.charCodeAt(i)
    if (code >= 32 && code !== 127 && !(code >= 128 && code <= 159)) {
      result += payload[i]
    }
  }
  return result
}

// Null when anything but BEL and an allowed OSC is in the string
function parseTerminalSequence(sequence: string): Segment[] | null {
  if (sequence.length === 0) return null
  if (Buffer.byteLength(sequence, 'utf8') > MAX_TERMINAL_SEQUENCE_BYTES) {
    return null
  }
  const segments: Segment[] = []
  let i = 0
  while (i < sequence.length) {
    const char = sequence[i]
    if (char === BEL) {
      segments.push({ kind: 'bel' })
      i++
      continue
    }
    if (char !== ESC || sequence[i + 1] !== ']') return null
    let end = i + 2
    let terminatorStart = -1
    let terminatorLength = 0
    while (end < sequence.length) {
      if (sequence[end] === BEL) {
        terminatorStart = end
        terminatorLength = 1
        break
      }
      if (sequence[end] === ESC && sequence[end + 1] === '\\') {
        terminatorStart = end
        terminatorLength = 2
        break
      }
      if (sequence[end] === ESC) return null
      end++
    }
    if (terminatorStart === -1) return null
    const body = sequence.slice(i + 2, terminatorStart)
    const separator = body.indexOf(';')
    const code = separator === -1 ? body : body.slice(0, separator)
    const payload = separator === -1 ? '' : body.slice(separator + 1)
    if (!/^\d+$/.test(code)) return null
    const ps = Number(code)
    if (!ALLOWED_OSC_CODES.has(ps)) return null
    segments.push({ kind: 'osc', ps, payload: stripControlCharacters(payload) })
    i = terminatorStart + terminatorLength
  }
  return segments
}

/**
 * The sequence to write for a hook's terminalSequence, rebuilt for the outer
 * terminal and multiplexer, or null when the allowlist rejects it.
 */
export function formatTerminalSequence(sequence: string): string | null {
  const segments = parseTerminalSequence(sequence)
  if (segments === null) return null
  return segments
    .map(segment =>
      segment.kind === 'bel'
        ? BEL
        : wrapForMultiplexer(osc(segment.ps, segment.payload)),
    )
    .join('')
}

/** Adds a terminal writer on top; null removes them all. */
export function pushTerminalWriter(writer: TerminalWriter | null): void {
  if (writer === null) {
    terminalWriters.length = 0
    return
  }
  terminalWriters.push(writer)
}

export function removeTerminalWriter(writer: TerminalWriter): void {
  const index = terminalWriters.lastIndexOf(writer)
  if (index >= 0) terminalWriters.splice(index, 1)
}

/** Writes through the most recent writer; dropped when there is none. */
export function writeTerminalSequence(data: string): void {
  terminalWriters.at(-1)?.(data)
}
