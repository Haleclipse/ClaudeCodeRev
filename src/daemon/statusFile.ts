import { readFile, rename, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { safeParseJSON } from '../utils/json.js'
import { jsonStringify } from '../utils/slowOperations.js'

/** Running workers of the daemon, as written by the supervisor. */
export type DaemonStatusFile = {
  supervisorPid: number
  writtenAt: number
  workers: Record<string, { pid: number; startedAt: number }>
}

function getDaemonStatusPath(): string {
  return join(getClaudeConfigHomeDir(), 'daemon.status.json')
}

/** Write the status file through a temp file; failures are ignored. */
export async function writeDaemonStatus(
  workers: DaemonStatusFile['workers'],
): Promise<void> {
  const statusPath = getDaemonStatusPath()
  const tempPath = `${statusPath}.tmp.${process.pid}`
  const status: DaemonStatusFile = {
    supervisorPid: process.pid,
    writtenAt: Date.now(),
    workers,
  }
  try {
    await writeFile(tempPath, jsonStringify(status, null, 2), 'utf8')
    try {
      await rename(tempPath, statusPath)
    } catch (error) {
      const code = getErrnoCode(error)
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EXDEV') throw error
      await unlink(statusPath).catch(() => {})
      await rename(tempPath, statusPath)
    }
  } catch {
    await unlink(tempPath).catch(() => {})
  }
}

export async function removeDaemonStatus(): Promise<void> {
  try {
    await unlink(getDaemonStatusPath())
  } catch {}
}

/**
 * The status file, or null when it cannot be read, is malformed, or the
 * supervisor that wrote it is no longer running.
 */
export async function readDaemonStatus(): Promise<DaemonStatusFile | null> {
  let raw: string
  try {
    raw = await readFile(getDaemonStatusPath(), 'utf8')
  } catch (error) {
    if (isENOENT(error)) return null
    return null
  }
  const parsed = safeParseJSON(raw, false)
  if (!parsed || typeof parsed !== 'object') return null
  const status = parsed as Record<string, unknown>
  if (
    typeof status.supervisorPid !== 'number' ||
    typeof status.workers !== 'object' ||
    status.workers === null
  ) {
    return null
  }
  try {
    process.kill(status.supervisorPid, 0)
  } catch {
    return null
  }
  return parsed as DaemonStatusFile
}
