import { readFile } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { safeParseJSON } from '../utils/json.js'

const DAEMON_LOCK_FILENAME = 'daemon.lock'

type DaemonLock = {
  pid: number
  version: string
}

function getDaemonLockPath(): string {
  return join(getClaudeConfigHomeDir(), DAEMON_LOCK_FILENAME)
}

/**
 * Read ~/.claude/daemon.lock. Returns null if the file is missing or does not
 * hold a numeric pid and a string version; other read errors are thrown.
 */
async function readDaemonLock(): Promise<DaemonLock | null> {
  let raw: string
  try {
    raw = await readFile(getDaemonLockPath(), 'utf8')
  } catch (e) {
    if (isENOENT(e)) return null
    throw e
  }
  const parsed = safeParseJSON(raw, false)
  if (parsed && typeof parsed === 'object') {
    const lock = parsed as Record<string, unknown>
    if (typeof lock.pid === 'number' && typeof lock.version === 'string') {
      return parsed as DaemonLock
    }
  }
  return null
}

/** The daemon lock, if the process it names is still alive. */
async function readLiveDaemonLock(): Promise<DaemonLock | null> {
  const lock = await readDaemonLock()
  if (!lock) return null
  try {
    process.kill(lock.pid, 0)
    return lock
  } catch {
    return null
  }
}

/**
 * Send SIGTERM to a live daemon whose version differs from newVersion.
 * Returns true if a signal was sent; any failure returns false.
 */
export async function signalDaemonRestart(
  newVersion: string,
): Promise<boolean> {
  try {
    const lock = await readLiveDaemonLock()
    if (!lock || lock.version === newVersion) return false
    process.kill(lock.pid, 'SIGTERM')
    return true
  } catch {
    return false
  }
}
