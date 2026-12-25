import { writeExitCause } from '../daemon/workerExitCause.js'

// Prevents memory leak when pipe is broken (e.g., `claude -p | head -1`)
export function registerProcessOutputErrorHandlers(
  onStdoutError: (code: string) => void,
): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'EIO') {
        stream.destroy()
        if (stream === process.stdout) onStdoutError(err.code)
      }
    })
  }
}

function writeOut(stream: NodeJS.WriteStream, data: string): void {
  if (stream.destroyed) {
    return
  }

  // Note: we don't handle backpressure (write() returning false).
  //
  // We should consider handling the callback to ensure we wait for data to flush.
  stream.write(data /* callback to handle here */)
}

export function writeToStdout(data: string): void {
  writeOut(process.stdout, data)
}

export function writeToStderr(data: string): void {
  writeOut(process.stderr, data)
}

// Write error to stderr and exit with code 1. Consolidates the
// console.error + process.exit(1) pattern used in entrypoint fast-paths.
export function exitWithError(message: string): never {
  // biome-ignore lint/suspicious/noConsole:: intentional console output
  console.error(message)
  writeExitCause('exit_with_error')
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
}

// Wait for a stdin-like stream to close, but give up after ms if no data ever
// arrives. First data chunk cancels the timeout — after that, wait for end or
// close unconditionally (caller's accumulator needs all chunks, not just the
// first). Returns true on timeout, false on end, close, or a stream that has
// already ended or been destroyed. Used by -p mode to distinguish a real pipe
// producer from an inherited-but-idle parent stdin.
export function peekForStdinData(
  stream: NodeJS.EventEmitter,
  ms: number,
): Promise<boolean> {
  const readable = stream as NodeJS.EventEmitter & {
    readableEnded?: boolean
    destroyed?: boolean
  }
  // No more events will come
  if (readable.readableEnded || readable.destroyed) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>(resolve => {
    const done = (timedOut: boolean) => {
      clearTimeout(peek)
      stream.off('end', onEnd)
      stream.off('close', onEnd)
      stream.off('data', onFirstData)
      void resolve(timedOut)
    }
    const onEnd = () => done(false)
    const onFirstData = () => {
      clearTimeout(peek)
      if (readable.readableEnded || readable.destroyed) done(false)
    }
    // eslint-disable-next-line no-restricted-syntax -- not a sleep: races timeout against stream end/data events
    const peek = setTimeout(done, ms, true)
    stream.once('end', onEnd)
    stream.once('close', onEnd)
    stream.once('data', onFirstData)
  })
}
