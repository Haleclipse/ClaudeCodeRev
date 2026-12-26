// Cleanup of what a supervisor leaves behind: the sessions in the roster and
// the PTY hosts the roster does not list.

import { readdir, readFile, unlink } from 'fs/promises'
import { connect } from 'net'
import { join } from 'path'
import { settleJob } from '../jobs/state.js'
import { withFeatureHealth } from '../services/analytics/featureHealth.js'
import {
  isSameProcessStart,
  sigtermWithEscalation,
} from '../utils/genericProcessUtils.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import {
  getDaemonPtyDir,
  getDaemonPtySockPath,
  getDaemonSpareDir,
  getPtyErrorPath,
  getPtyPidDir,
  getPtyPidPath,
} from './paths.js'
import { encodeControlFrame } from './ptyProtocol.js'
import { readRoster, updateRoster } from './roster.js'

/**
 * Stop the sessions of the roster and of the other PTY hosts, mark their jobs
 * stopped, and take them out of the roster. A host is found by its socket, on
 * Windows by its pid file;
 * outside Windows the spare hosts are stopped too, and the error files left
 * without a socket are removed. Returns how many were signalled.
 */
export async function reapBackgroundSessions(): Promise<{ reaped: number }> {
  return withFeatureHealth('daemon_bg_reap_all', async () => {
    const roster = await readRoster({ silent: true })
    const sessions = new Map<
      string,
      { pid: number; procStart?: string; ptySock?: string }
    >()
    for (const [short, worker] of Object.entries(roster.workers)) {
      sessions.set(short, {
        pid: worker.pid,
        procStart: worker.procStart,
        ptySock: worker.ptySock,
      })
    }
    const isWindows = getPlatform() === 'windows'
    const [hostDir, extension] = isWindows
      ? [getPtyPidDir(), '.pid']
      : [getDaemonPtyDir(), '.sock']
    const files = await readdir(hostDir).catch(() => [] as string[])
    const hostFiles = new Set(files.filter(file => file.endsWith(extension)))
    for (const file of files) {
      if (!file.endsWith(extension)) {
        // An error file whose socket is gone
        if (
          !isWindows &&
          file.endsWith('.sock.err') &&
          !hostFiles.has(file.slice(0, -4))
        ) {
          await unlink(join(hostDir, file)).catch(() => {})
        }
        continue
      }
      const short = file.slice(0, -extension.length)
      if (sessions.has(short)) continue
      const pid = isWindows
        ? Number(
            await readFile(getPtyPidPath(short), 'utf8').catch(() => '0'),
          )
        : 0
      sessions.set(short, { pid, ptySock: getDaemonPtySockPath(short) })
    }
    // Spare hosts the roster does not list
    if (!isWindows) {
      const listed = new Set<string>()
      for (const session of sessions.values()) {
        if (session.ptySock) listed.add(session.ptySock)
      }
      const spareFiles = await readdir(getDaemonSpareDir()).catch(
        () => [] as string[],
      )
      for (const file of spareFiles) {
        if (!file.endsWith('.pty.sock')) continue
        const sockPath = join(getDaemonSpareDir(), file)
        if (listed.has(sockPath)) continue
        sessions.set(`spare:${file}`, { pid: 0, ptySock: sockPath })
      }
    }
    let reaped = 0
    await Promise.all(
      Array.from(sessions.entries()).map(async ([short, session]) => {
        if (session.ptySock && (await sendPtyKill(session.ptySock))) reaped++
        else if (
          session.pid &&
          (await killProcessGroup(session.pid, session.procStart))
        ) {
          reaped++
        }
        if (!short.startsWith('spare:')) {
          await settleJob(short, 'stopped', 'stopped')
        }
        if (isWindows) {
          await unlink(getPtyPidPath(short)).catch(() => {})
          await unlink(getPtyErrorPath(getDaemonPtySockPath(short))).catch(
            () => {},
          )
        }
      }),
    )
    if (sessions.size > 0) {
      await updateRoster(next => {
        for (const short of sessions.keys()) delete next.workers[short]
      }).catch(logError)
    }
    return { reaped }
  })
}

/**
 * Send a kill frame to the PTY host on `sockPath`; true once the host closes
 * the connection. False after 2s without traffic, or when the socket cannot be
 * connected, which is then removed along with the host's error file.
 */
export function sendPtyKill(sockPath: string): Promise<boolean> {
  return new Promise(resolve => {
    let done = false
    const finish = (sent: boolean) => {
      if (done) return
      done = true
      resolve(sent)
    }
    const socket = connect(sockPath)
    socket.unref()
    socket.setTimeout(2000, () => {
      socket.destroy()
      finish(false)
    })
    socket.on('error', () => {
      void unlink(sockPath).catch(() => {})
      void unlink(getPtyErrorPath(sockPath)).catch(() => {})
      finish(false)
    })
    socket.once('connect', () => {
      socket.resume()
      socket.write(encodeControlFrame({ t: 'kill', sig: 'SIGTERM' }))
    })
    socket.once('close', () => finish(true))
  })
}

/** Whether something accepts a connection on `sockPath` within 250ms. */
export function canConnectSocket(sockPath: string): Promise<boolean> {
  return new Promise(resolve => {
    let done = false
    const finish = (connected: boolean) => {
      if (done) return
      done = true
      resolve(connected)
    }
    const socket = connect(sockPath)
    socket.unref()
    socket.setTimeout(250, () => {
      socket.destroy()
      finish(false)
    })
    socket.on('error', () => finish(false))
    socket.once('connect', () => {
      socket.destroy()
      finish(true)
    })
  })
}

/**
 * SIGTERM the process group of a session, or else the process, with SIGKILL
 * after 5s. With a start time, only while the pid still belongs to that
 * process; without one, only once the pid is gone (what may be left is its
 * group).
 */
async function killProcessGroup(
  pid: number,
  procStart: string | undefined,
): Promise<boolean> {
  if (procStart !== undefined) {
    if (!(await isSameProcessStart(pid, procStart))) return false
  } else {
    try {
      process.kill(pid, 0)
      return false
    } catch {}
  }
  return sigtermWithEscalation([-pid, pid], procStart)
}
