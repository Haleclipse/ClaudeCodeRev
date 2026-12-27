/**
 * Size limit on an SSE frame of an MCP HTTP response body. The content type is
 * not looked at: a body without a blank line counts as one frame.
 */

import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { MAX_STDOUT_BUFFER_BYTES } from './boundedStdioTransport.js'

const MAX_SSE_FRAME_BYTES = MAX_STDOUT_BUFFER_BYTES

// The part of the overflow error message that identifies it
export const HTTP_BODY_OVERFLOW_MARKER = 'without an SSE event boundary'

class HttpBodyOverflowError extends Error {
  constructor(capBytes: number) {
    super(
      `streamed >${Math.round(capBytes / 1024 / 1024)}MB ${HTTP_BODY_OVERFLOW_MARKER}. The server is likely returning non-protocol data. Disconnecting to prevent unbounded memory growth.`,
    )
    this.name = 'HttpBodyOverflowError'
  }
}

// Errors the stream once more than `limit` bytes pass without a blank line
// (LF, CRLF or CR)
function createFrameLimitStream(limit: number) {
  let frameBytes = 0
  let lineBytes = 0
  let afterCR = false
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let boundary = -1
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i]
        if (afterCR && byte === 10) {
          afterCR = false
          continue
        }
        afterCR = false
        if (byte === 10 || byte === 13) {
          if (lineBytes === 0) boundary = i
          lineBytes = 0
          afterCR = byte === 13
        } else {
          lineBytes++
        }
      }
      frameBytes =
        boundary >= 0
          ? chunk.length - 1 - boundary
          : frameBytes + chunk.length
      if (frameBytes > limit) {
        controller.error(new HttpBodyOverflowError(limit))
        return
      }
      controller.enqueue(chunk)
    },
  })
}

/** Fetch whose response bodies error on an oversized SSE frame. */
export function wrapFetchWithBodyLimit(innerFetch: FetchLike): FetchLike {
  return async (url, init) => {
    const response = await innerFetch(url, init)
    if (
      !response.body ||
      response.body.locked ||
      response.status < 200 ||
      response.status > 599
    ) {
      return response
    }
    const body = response.body.pipeThrough(
      createFrameLimitStream(MAX_SSE_FRAME_BYTES),
    )
    const limited = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    Object.defineProperty(limited, 'url', { value: response.url })
    Object.defineProperty(limited, 'redirected', {
      value: response.redirected,
    })
    Object.defineProperty(limited, 'type', { value: response.type })
    return limited
  }
}
