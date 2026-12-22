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

/**
 * Whether the process at pid looks like the claude daemon, judged by
 * /proc/<pid>/cmdline. Counts as a match when that file cannot be read.
 */
async function isClaudeDaemonProcess(pid: number): Promise<boolean> {
  let cmdline: string
  try {
    cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return true
  }
  const args = cmdline.split('\x00')
  return (
    !!args[0]?.includes('claude') &&
    (args[0] === 'claude daemon' || args[1] === 'daemon')
  )
}

/** The daemon lock, if the process it names is still alive and is the daemon. */
async function readLiveDaemonLock(): Promise<DaemonLock | null> {
  const lock = await readDaemonLock()
  if (!lock) return null
  try {
    process.kill(lock.pid, 0)
  } catch {
    return null
  }
  if (!(await isClaudeDaemonProcess(lock.pid))) return null
  return lock
}

/** Whether a live daemon is running a version other than newVersion. */
export async function hasDaemonVersionMismatch(
  newVersion: string,
): Promise<boolean> {
  const lock = await readLiveDaemonLock().catch(() => null)
  return !!lock && lock.version !== newVersion
}
