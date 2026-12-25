import { readFile, unlink } from 'fs/promises'
import { join } from 'path'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import {
  getCurrentProcessStartToken,
  isSameProcessStart,
} from '../utils/genericProcessUtils.js'
import { safeParseJSON } from '../utils/json.js'
import { jsonStringify } from '../utils/slowOperations.js'

/** Running workers of the daemon, as written by the supervisor. */
export type DaemonStatusFile = {
  supervisorPid: number
  /** Start time of the supervisor process, to tell a reused pid apart. */
  supervisorProcStart?: string
  writtenAt: number
  workers: Record<string, { pid: number; startedAt: number }>
}

export function getDaemonStatusPath(): string {
  return join(getClaudeConfigHomeDir(), 'daemon.status.json')
}

/** Write the status file through a temp file; failures are ignored. */
export async function writeDaemonStatus(
  workers: DaemonStatusFile['workers'],
): Promise<void> {
  const status: DaemonStatusFile = {
    supervisorPid: process.pid,
    supervisorProcStart: getCurrentProcessStartToken(),
    writtenAt: Date.now(),
    workers,
  }
  try {
    await atomicWriteFile(
      getDaemonStatusPath(),
      jsonStringify(status, null, 2),
    )
  } catch {}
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
  } catch {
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
  const procStart =
    typeof status.supervisorProcStart === 'string'
      ? status.supervisorProcStart
      : undefined
  if (!(await isSameProcessStart(status.supervisorPid, procStart))) return null
  return parsed as DaemonStatusFile
}
