// Cleanup of what a supervisor leaves behind: the sessions in the roster and
// the PTY hosts the roster does not list.

import { readdir, readFile, unlink } from 'fs/promises'
import { connect } from 'net'
import { isSameProcessStart } from '../utils/genericProcessUtils.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import {
  getDaemonPtyDir,
  getDaemonPtySockPath,
  getPtyErrorPath,
  getPtyPidDir,
  getPtyPidPath,
} from './paths.js'
import { encodeControlFrame } from './ptyProtocol.js'
import { readRoster, updateRoster } from './roster.js'

/**
 * Stop the sessions of the roster and of the other PTY hosts, and take them out
 * of the roster. A host is found by its socket, on Windows by its pid file.
 * Returns how many were signalled.
 */
export async function reapBackgroundSessions(): Promise<{ reaped: number }> {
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
  for (const file of files) {
    if (!file.endsWith(extension)) continue
    const short = file.slice(0, -extension.length)
    if (sessions.has(short)) continue
    const pid = isWindows
      ? Number(
          await readFile(getPtyPidPath(short), 'utf8').catch(() => '0'),
        )
      : 0
    sessions.set(short, { pid, ptySock: getDaemonPtySockPath(short) })
  }
  let reaped = 0
  await Promise.all(
    Array.from(sessions.entries()).map(async ([short, session]) => {
      if (session.ptySock && (await killPtyHost(session.ptySock))) reaped++
      else if (
        session.pid &&
        (await killProcessGroup(session.pid, session.procStart))
      ) {
        reaped++
      }
      if (isWindows) await unlink(getPtyPidPath(short)).catch(() => {})
    }),
  )
  if (sessions.size > 0) {
    await updateRoster(next => {
      for (const short of sessions.keys()) delete next.workers[short]
    }).catch(logError)
  }
  return { reaped }
}

/**
 * Send a kill frame to the PTY host on `sockPath`. False when it does not
 * connect within 2s; a socket that cannot be connected is removed along with
 * the host's error file.
 */
export function killPtyHost(sockPath: string): Promise<boolean> {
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
      socket.end()
      finish(true)
    })
  })
}

/**
 * SIGTERM the process group of a session, or else the process. With a start
 * time, only while the pid still belongs to that process; without one, only
 * once the pid is gone (what may be left is its group).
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
  try {
    process.kill(-pid, 'SIGTERM')
    return true
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
      return true
    } catch {
      return false
    }
  }
}
