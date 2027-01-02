import { logForDebugging } from './debug.js'
import { errorMessage, getErrnoCode } from './errors.js'

/** errno values thrown once the controlling terminal has gone away. */
const REVOKED_TTY_ERRNOS = new Set(['EIO', 'ENOTTY', 'EBADF'])

/**
 * Toggles raw mode on a TTY stream. Streams without `setRawMode` are left
 * alone; failures caused by a revoked terminal are logged and swallowed.
 */
export function safeSetRawMode(
  stream: { setRawMode?: (mode: boolean) => unknown },
  mode: boolean,
): void {
  if (!('setRawMode' in stream) || typeof stream.setRawMode !== 'function') {
    return
  }
  try {
    stream.setRawMode(mode)
  } catch (error) {
    const message = errorMessage(error)
    const code = getErrnoCode(error)
    if (
      message.includes('setRawMode failed') ||
      REVOKED_TTY_ERRNOS.has(code ?? '')
    ) {
      logForDebugging(`setRawMode(${mode}) failed on revoked tty: ${message}`)
      return
    }
    throw error
  }
}
