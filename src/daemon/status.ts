// State of the background daemon, for `claude daemon status` and /doctor.

import { readFile, stat } from 'fs/promises'
import { count } from '../utils/array.js'
import { safeParseJSON } from '../utils/json.js'
import { getPlatform } from '../utils/platform.js'
import { readLiveDaemonLock } from './daemonLock.js'
import { getDaemonConfigPath, getDaemonLogPath } from './files.js'
import { isServiceInstalled } from './launchd.js'
import { sendControlRequest } from './link.js'
import {
  getDaemonControlSockPath,
  getDaemonRosterPath,
  getDaemonRuntimeDir,
} from './paths.js'
import { DAEMON_PROTOCOL_VERSION } from './protocol.js'
import { readRoster } from './roster.js'

export type BgDaemonStatus = Awaited<ReturnType<typeof getBgDaemonStatus>>

export async function getBgDaemonStatus() {
  const lock = await readLiveDaemonLock().catch(() => null)
  const logPath = lock?.logPath ?? getDaemonLogPath()
  const [
    ping,
    roster,
    rosterInfo,
    logInfo,
    serviceInstalled,
    configuredWorkers,
  ] = await Promise.all([
    sendControlRequest(
      { op: 'ping', proto: DAEMON_PROTOCOL_VERSION },
      { timeoutMs: 1000 },
    ).catch(error => ({
      ok: false as const,
      code: 'ENOCONN',
      error: String(error),
    })),
    readRoster({ silent: true }),
    stat(getDaemonRosterPath()).catch(() => null),
    stat(logPath).catch(() => null),
    isServiceInstalled().catch(() => false),
    countConfiguredWorkers(getDaemonConfigPath()),
  ])
  let workersLive: number | null = null
  let workersSkewed: number | null = null
  if (ping.ok) {
    const list: any = await sendControlRequest(
      { op: 'list', proto: DAEMON_PROTOCOL_VERSION },
      { timeoutMs: 1000 },
    ).catch(() => ({ ok: false }))
    if (list.ok && 'jobs' in list) {
      workersLive = count(list.jobs, (job: any) => !job.outcome)
      workersSkewed = count(
        list.jobs,
        (job: any) =>
          !job.outcome &&
          job.cliVersion !== undefined &&
          job.cliVersion !== MACRO.VERSION,
      )
    }
  }
  return {
    supervisor: lock
      ? {
          pid: lock.pid,
          version: lock.version,
          uptimeSec: Math.floor((Date.now() - lock.startedAt!) / 1000),
        }
      : null,
    sockDir:
      getPlatform() === 'windows'
        ? '\\\\.\\pipe\\cc-daemon-*'
        : getDaemonRuntimeDir(),
    controlSock: getDaemonControlSockPath(),
    controlReachable: ping.ok,
    controlError: ping.ok ? undefined : (ping as { error: string }).error,
    workersLive,
    workersSkewed,
    workersRoster: Object.keys(roster.workers).length,
    rosterAgeSec: rosterInfo
      ? Math.floor((Date.now() - rosterInfo.mtimeMs) / 1000)
      : null,
    logPath,
    logSizeBytes: logInfo?.size ?? null,
    serviceInstalled,
    configuredWorkers,
  }
}

/** Number of worker entries in daemon.json. */
async function countConfiguredWorkers(configPath: string): Promise<number> {
  const raw = await readFile(configPath, 'utf8').catch(() => null)
  if (raw === null) return 0
  const config = safeParseJSON(raw, false)
  if (config === null || typeof config !== 'object') return 0
  let total = 0
  for (const [key, value] of Object.entries(config)) {
    if (key === '$schema') continue
    total += Array.isArray(value) ? value.length : 1
  }
  return total
}

export function formatBgDaemonStatus(status: BgDaemonStatus): string {
  const lines = ['', 'bg daemon:']
  lines.push(`  sock dir:     ${status.sockDir}`)
  lines.push(
    `  control.sock: ${status.controlReachable ? 'reachable' : `unreachable (${status.controlError ?? 'unknown'})`}`,
  )
  if (status.workersLive !== null) {
    const skew =
      status.workersSkewed && status.workersSkewed > 0
        ? ` — ${status.workersSkewed} on different binary`
        : ''
    lines.push(
      `  bg workers:   ${status.workersLive} live (control), ${status.workersRoster} in roster${skew}`,
    )
  } else {
    lines.push(
      `  bg workers:   ${status.workersRoster} in roster (${status.controlReachable ? 'live count unavailable' : 'control unreachable'})`,
    )
  }
  lines.push(
    `  roster.json:  ${status.rosterAgeSec === null ? 'absent' : `updated ${status.rosterAgeSec}s ago`}`,
  )
  lines.push(
    `  daemon.log:   ${status.logSizeBytes === null ? 'absent' : `${formatBytes(status.logSizeBytes)} at ${status.logPath}`}`,
  )
  return lines.join('\n')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}
