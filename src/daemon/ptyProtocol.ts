import { jsonParse, jsonStringify } from '../utils/slowOperations.js'

// Frames between a pty host and its clients: u32BE payload length, u8 kind,
// payload. Data frames carry raw terminal bytes, control frames JSON.

export const FRAME_KIND_DATA = 0
export const FRAME_KIND_CTRL = 1
/** Bytes of pty output kept for replay (pty host and supervisor rings). */
export const PTY_RING_BYTES = 262144
export const FRAME_HEADER_BYTES = 5
export const MAX_FRAME_PAYLOAD_BYTES = 1048576
/** The most columns or rows a terminal may be given. */
export const MAX_PTY_DIMENSION = 10_000

export type PtyControlMessage =
  | { t: 'hello'; replPid: number; version: string }
  | { t: 'live' }
  | { t: 'exit'; code: number; signal?: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'kill'; sig: 'SIGTERM' | 'SIGKILL' }

export type PtyFrame =
  | { kind: typeof FRAME_KIND_DATA; payload: Buffer }
  | { kind: typeof FRAME_KIND_CTRL; ctrl: PtyControlMessage }

export function encodeDataFrame(data: string | Buffer): Buffer {
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length)
  frame.writeUInt32BE(payload.length, 0)
  frame.writeUInt8(FRAME_KIND_DATA, 4)
  payload.copy(frame, FRAME_HEADER_BYTES)
  return frame
}

export function encodeControlFrame(message: PtyControlMessage): Buffer {
  const payload = Buffer.from(jsonStringify(message), 'utf8')
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length)
  frame.writeUInt32BE(payload.length, 0)
  frame.writeUInt8(FRAME_KIND_CTRL, 4)
  payload.copy(frame, FRAME_HEADER_BYTES)
  return frame
}

/**
 * Returns a chunk consumer that splits the byte stream back into frames.
 * After the first error all further input is discarded.
 */
export function createFrameDecoder(
  onFrame: (frame: PtyFrame) => void,
  onError: (message: string) => void,
): (chunk: Buffer) => void {
  let buffered: Buffer = Buffer.alloc(0)
  let failed = false
  return chunk => {
    if (failed) return
    buffered =
      buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
    while (buffered.length >= FRAME_HEADER_BYTES) {
      const length = buffered.readUInt32BE(0)
      if (length > MAX_FRAME_PAYLOAD_BYTES) {
        failed = true
        onError(`frame too large (${length} > ${MAX_FRAME_PAYLOAD_BYTES})`)
        return
      }
      const end = FRAME_HEADER_BYTES + length
      if (buffered.length < end) return
      const kind = buffered.readUInt8(4)
      const payload = buffered.subarray(FRAME_HEADER_BYTES, end)
      buffered = buffered.subarray(end)
      if (kind === FRAME_KIND_DATA) {
        onFrame({ kind: FRAME_KIND_DATA, payload: Buffer.from(payload) })
      } else if (kind === FRAME_KIND_CTRL) {
        let ctrl: PtyControlMessage
        try {
          ctrl = jsonParse(payload.toString('utf8'))
        } catch {
          failed = true
          onError('bad ctrl json')
          return
        }
        onFrame({ kind: FRAME_KIND_CTRL, ctrl })
      } else {
        failed = true
        onError(`unknown frame kind ${kind}`)
        return
      }
    }
  }
}
