import { readFile, rename, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { isSameProcessStart } from '../utils/genericProcessUtils.js'
import { safeParseJSON } from '../utils/json.js'
import { killProcess } from '../utils/killProcess.js'
import { jsonStringify } from '../utils/slowOperations.js'
import type { LeaseClient } from './protocol.js'

const DAEMON_LOCK_FILENAME = 'daemon.lock'

export type DaemonLock = {
  pid: number
  version: string
  jsonPath?: string
  logPath?: string
  startedAt?: number
  origin?: string
  /** The client that started the daemon on demand. */
  spawnedBy?: LeaseClient
  /** Start time of the process, to tell a reused pid apart. */
  procStart?: string
}

export function getDaemonLockPath(): string {
  return join(getClaudeConfigHomeDir(), DAEMON_LOCK_FILENAME)
}

function getDaemonLockTempPath(lock: DaemonLock): string {
  return join(
    getClaudeConfigHomeDir(),
    `${DAEMON_LOCK_FILENAME}.tmp.${lock.pid}.${lock.startedAt}`,
  )
}

/** Create the lock file; false when one exists already. */
export async function tryCreateDaemonLock(lock: DaemonLock): Promise<boolean> {
  try {
    await writeFile(getDaemonLockPath(), jsonStringify(lock, null, 2), {
      flag: 'wx',
    })
    return true
  } catch (error) {
    if (getErrnoCode(error) === 'EEXIST') return false
    throw error
  }
}

/**
 * Read ~/.claude/daemon.lock. Returns null if the file is missing or does not
 * hold a numeric pid and a string version; other read errors are thrown.
 */
export async function readDaemonLock(): Promise<DaemonLock | null> {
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
 * Replace the lock with `lock` through a temp file and rename. Returns whether
 * the lock on disk is this one afterwards.
 */
export async function takeOverDaemonLock(lock: DaemonLock): Promise<boolean> {
  const tempPath = getDaemonLockTempPath(lock)
  await writeFile(tempPath, jsonStringify(lock, null, 2), { flag: 'wx' })
  try {
    await rename(tempPath, getDaemonLockPath())
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'EEXIST' || code === 'EPERM') {
      await unlink(getDaemonLockPath()).catch(() => {})
      try {
        await rename(tempPath, getDaemonLockPath())
      } catch (retryError) {
        await unlink(tempPath).catch(() => {})
        const retryCode = getErrnoCode(retryError)
        // The lock was taken again in between
        if (retryCode === 'EEXIST' || retryCode === 'EPERM') return false
        throw retryError
      }
    } else {
      await unlink(tempPath).catch(() => {})
      throw error
    }
  }
  const current = await readDaemonLock()
  return current?.pid === lock.pid && current?.startedAt === lock.startedAt
}

/** Delete the lock file, if there is one. */
export async function removeDaemonLock(): Promise<void> {
  try {
    await unlink(getDaemonLockPath())
  } catch (error) {
    if (!isENOENT(error)) throw error
  }
}

/**
 * Whether the process at pid looks like the claude daemon, judged by
 * /proc/<pid>/cmdline. Counts as a match when that file cannot be read.
 */
export async function isClaudeDaemonProcess(pid: number): Promise<boolean> {
  let cmdline: string
  try {
    cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return true
  }
  const args = cmdline.split('\x00')
  return args[0] === 'claude daemon' || args.slice(1, 4).includes('daemon')
}

/** The daemon lock, if the process it names is still alive and is the daemon. */
export async function readLiveDaemonLock(): Promise<DaemonLock | null> {
  const lock = await readDaemonLock()
  if (!lock) return null
  try {
    process.kill(lock.pid, 0)
  } catch {
    return null
  }
  if (!(await isClaudeDaemonProcess(lock.pid))) return null
  if (!(await isSameProcessStart(lock.pid, lock.procStart))) return null
  return lock
}

/** SIGTERM the live daemon and wait for it; returns its pid, if there is one. */
export async function stopLiveDaemon(): Promise<number | null> {
  const lock = await readLiveDaemonLock().catch(() => null)
  if (!lock) return null
  await killProcess(lock.pid)
  return lock.pid
}

/** Whether a live daemon is running a version other than newVersion. */
export async function hasDaemonVersionMismatch(
  newVersion: string,
): Promise<boolean> {
  const lock = await readLiveDaemonLock().catch(() => null)
  return !!lock && lock.version !== newVersion
}
