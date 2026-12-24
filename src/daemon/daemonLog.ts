import { createWriteStream, type WriteStream } from 'fs'
import { rename, stat, unlink } from 'fs/promises'
import { isENOENT } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import { redactSecrets } from '../services/teamMemorySync/secretScanner.js'

/** Size past which the log is rotated to `<path>.1`. */
const MAX_LOG_BYTES = 10485760

export type DaemonLog = {
  write(tag: string, message: string): void
  close(): Promise<void>
}

/**
 * Open the daemon log for appending. Lines are `[ISO time] [tag] message`, the
 * message with secrets redacted, echoed to stdout when it is a terminal.
 */
export async function openDaemonLog(logPath: string): Promise<DaemonLog> {
  const echo = process.stdout.isTTY
  let size = await stat(logPath)
    .then(info => info.size)
    .catch(() => 0)
  if (size > MAX_LOG_BYTES) {
    await rotateLog(logPath)
    size = 0
  }
  let stream = openLogStream(logPath)
  let rotating = false
  return {
    write(tag, message) {
      const line = `[${new Date().toISOString()}] [${tag}] ${redactSecrets(message)}\n`
      size += Buffer.byteLength(line)
      stream.write(line)
      if (echo) process.stdout.write(line)
      if (size > MAX_LOG_BYTES && !rotating) {
        rotating = true
        const previous = stream
        void (async () => {
          // On Windows the old stream is closed before rotating
          if (getPlatform() === 'windows') {
            await endLogStream(previous)
            await rotateLog(logPath)
            stream = openLogStream(logPath)
          } else {
            await rotateLog(logPath)
            stream = openLogStream(logPath)
            await endLogStream(previous)
          }
          size = 0
          rotating = false
        })().catch(() => {
          rotating = false
        })
      }
    },
    close() {
      return endLogStream(stream)
    },
  }
}

function openLogStream(logPath: string): WriteStream {
  const stream = createWriteStream(logPath, { flags: 'a' })
  stream.on('error', () => {})
  return stream
}

function endLogStream(stream: WriteStream): Promise<void> {
  return new Promise(resolve => stream.end(() => resolve()))
}

async function rotateLog(logPath: string): Promise<void> {
  const rotatedPath = `${logPath}.1`
  try {
    await rename(logPath, rotatedPath)
  } catch (error) {
    if (isENOENT(error)) return
    await unlink(rotatedPath).catch(() => {})
    await rename(logPath, rotatedPath).catch(() =>
      unlink(logPath).catch(() => {}),
    )
  }
}
