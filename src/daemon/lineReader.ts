import type { Readable } from 'stream'
import { StringDecoder } from 'string_decoder'

/** Longest line buffered before the stream is destroyed. */
const MAX_LINE_LENGTH = 1048576

/**
 * Call `onLine` for every non-empty line of `stream`, including a last one
 * without a newline. Destroys the stream when a line grows past 1 MiB.
 * Returns a function that unsubscribes.
 */
export function readLines(
  stream: Readable,
  onLine: (line: string) => void,
): () => void {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let overflowed = false
  const onData = (chunk: Buffer | string) => {
    if (overflowed) return
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line) onLine(line)
    }
    if (buffer.length > MAX_LINE_LENGTH) {
      overflowed = true
      buffer = ''
      if ('destroy' in stream) stream.destroy()
    }
  }
  const flush = () => {
    if (overflowed) return
    buffer += decoder.end()
    if (buffer) {
      onLine(buffer)
      buffer = ''
    }
  }
  stream.on('data', onData)
  stream.on('end', flush)
  stream.on('close', flush)
  return () => {
    stream.off('data', onData)
    stream.off('end', flush)
    stream.off('close', flush)
  }
}
