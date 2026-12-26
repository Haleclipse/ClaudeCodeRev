import {
  StdioClientTransport,
  type StdioServerParameters,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import { deserializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'

/**
 * Read buffer for a stdio server's stdout, used in place of the SDK's: chunks
 * are kept apart until one carries a newline, and once more than capBytes are
 * buffered everything is dropped and nothing further is read.
 */
class BoundedReadBuffer {
  capBytes: number
  onOverflow: (error: StdoutOverflowError) => void
  chunks: Buffer[] = []
  byteLength = 0
  overflowed = false
  overflowThrown = false

  constructor(
    capBytes: number,
    onOverflow: (error: StdoutOverflowError) => void,
  ) {
    this.capBytes = capBytes
    this.onOverflow = onOverflow
  }

  append(chunk: Buffer): void {
    if (this.overflowed) return
    if (this.byteLength + chunk.length > this.capBytes) {
      this.chunks = []
      this.byteLength = 0
      this.overflowed = true
      this.onOverflow(new StdoutOverflowError(this.capBytes))
      return
    }
    this.chunks.push(chunk)
    this.byteLength += chunk.length
  }

  // Only the newest chunk is searched for a newline: the SDK reads until null
  // after every append
  readMessage(): JSONRPCMessage | null {
    if (this.overflowed) {
      if (this.overflowThrown) return null
      this.overflowThrown = true
      throw new StdoutOverflowError(this.capBytes)
    }
    if (this.chunks.length === 0) return null
    const lastChunk = this.chunks.at(-1)!
    const newline = lastChunk.indexOf(10)
    if (newline === -1) return null
    const buffer =
      this.chunks.length === 1 ? lastChunk : Buffer.concat(this.chunks)
    const lineEnd = buffer.length - lastChunk.length + newline
    const line = buffer.toString('utf8', 0, lineEnd).replace(/\r$/, '')
    const rest = buffer.subarray(lineEnd + 1)
    this.chunks = rest.length > 0 ? [rest] : []
    this.byteLength = rest.length
    return deserializeMessage(line)
  }

  clear(): void {
    this.chunks = []
    this.byteLength = 0
  }
}

const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024

export class StdoutOverflowError extends Error {
  constructor(capBytes: number) {
    super(
      `wrote >${Math.round(capBytes / 1024 / 1024)}MB to stdout without a JSON-RPC message boundary. The server is likely writing logs or other non-protocol data to stdout instead of stderr. Disconnecting to prevent unbounded memory growth.`,
    )
    this.name = 'StdoutOverflowError'
  }
}

/** StdioClientTransport that closes itself when its read buffer overflows */
export class BoundedStdioClientTransport extends StdioClientTransport {
  overflowError: StdoutOverflowError | undefined

  constructor(server: StdioServerParameters) {
    super(server)
    // @ts-expect-error _readBuffer is private in the SDK
    this._readBuffer = new BoundedReadBuffer(MAX_STDOUT_BUFFER_BYTES, error => {
      this.overflowError = error
      queueMicrotask(() => void this.close())
    })
  }
}
