import { createHash, randomBytes } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { chmod, lstat, mkdir, readdir, rm, utimes } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { connect } from 'net'
import { basename, dirname, join, resolve } from 'path'
// Side-effect import; no visible usage.
import '../jobs/state.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'

/** `<config home>/daemon`. */
export function getDaemonConfigDir(): string {
  return join(getClaudeConfigHomeDir(), 'daemon')
}

/** First 8 hex of sha256(resolved config home). */
const getConfigHomeHash = memoize(
  (): string =>
    createHash('sha256')
      .update(resolve(getClaudeConfigHomeDir()))
      .digest('hex')
      .slice(0, 8),
  () => resolve(getClaudeConfigHomeDir()),
)

/**
 * Runtime directory of the daemon, one per user and config home:
 * `/tmp/cc-daemon-<uid>/<first 8 hex of sha256(config home)>`, under
 * `$PREFIX/tmp` instead of `/tmp` on Termux.
 */
export const getDaemonRuntimeDir = memoize(
  (): string => {
    const uid = process.getuid?.() ?? 0
    const tmpBase =
      process.env.TERMUX_VERSION && process.env.PREFIX
        ? join(process.env.PREFIX, 'tmp')
        : '/tmp'
    return join(tmpBase, `cc-daemon-${uid}`, getConfigHomeHash())
  },
  () => getClaudeConfigHomeDir(),
)

/**
 * The key in `daemon/pipe.key`, created with 8 random bytes (hex) when the
 * file does not exist yet.
 */
export const getDaemonPipeKey = memoize(
  (): string => {
    const keyPath = join(getDaemonConfigDir(), 'pipe.key')
    try {
      return readFileSync(keyPath, 'utf8').trim()
    } catch (error) {
      if (!isENOENT(error)) throw error
    }
    const key = randomBytes(8).toString('hex')
    mkdirSync(getDaemonConfigDir(), { recursive: true, mode: 0o700 })
    try {
      writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 })
      return key
    } catch (error) {
      // Another process wrote it first
      if (getErrnoCode(error) !== 'EEXIST') throw error
      return readFileSync(keyPath, 'utf8').trim()
    }
  },
  () => getClaudeConfigHomeDir(),
)

/** Named pipe used for `name` on Windows. */
function getDaemonPipeName(name: string): string {
  return `\\\\.\\pipe\\cc-daemon-${getDaemonPipeKey()}-${name}`
}

/**
 * Create the daemon config directory and keep it private (mode 0700). Refuses
 * to use it when it belongs to another user.
 */
export async function ensureDaemonConfigDir(): Promise<void> {
  if (getPlatform() === 'windows') return
  const configDir = getDaemonConfigDir()
  await mkdir(configDir, { recursive: true, mode: 0o700 })
  const uid = process.getuid?.(),
    info = await lstat(configDir)
  if (uid !== undefined && info.uid !== uid) {
    throw new Error(
      `refusing to use daemon dir: ${configDir} is owned by uid ${info.uid}`,
    )
  }
  if ((info.mode & 0o777) !== 0o700) await chmod(configDir, 0o700)
}

/**
 * Create the runtime directory (mode 0700) and refresh its mtime. Refuses to
 * use it when it or its parent belongs to another user.
 */
export async function ensureDaemonRuntimeDir(): Promise<void> {
  if (getPlatform() === 'windows') return
  const runtimeDir = getDaemonRuntimeDir()
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 })
  const now = new Date()
  await utimes(runtimeDir, now, now).catch(() => {})
  const uid = process.getuid?.()
  for (const dir of [dirname(runtimeDir), runtimeDir]) {
    const info = await lstat(dir)
    if (uid !== undefined && info.uid !== uid) {
      throw new Error(`refusing to bind: ${dir} is owned by uid ${info.uid}`)
    }
    if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700)
  }
}

/**
 * Remove the runtime directories of other config homes that are no longer in
 * use: nothing listens on their control socket, they are older than 10s, and
 * they hold no rendezvous, PTY or spare host sockets.
 */
export function removeStaleDaemonRuntimeDirs(): void {
  if (getPlatform() === 'windows') return
  const runtimeDir = getDaemonRuntimeDir()
  const userDir = dirname(runtimeDir)
  const ownName = basename(runtimeDir)
  readdir(userDir, { withFileTypes: true })
    .then(async entries => {
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === ownName) continue
        const dir = join(userDir, entry.name)
        if (!(await isSocketDead(join(dir, 'control.sock')))) continue
        const info = await lstat(dir).catch(() => null)
        if (!info || Date.now() - info.mtimeMs < 10_000) continue
        const rendezvousSocks = await readdir(join(dir, 'rv')).catch(() => [])
        const ptySocks = await readdir(join(dir, 'pty')).catch(() => [])
        const spareSocks = await readdir(join(dir, 'spare')).catch(() => [])
        if (rendezvousSocks.length || ptySocks.length || spareSocks.length) {
          continue
        }
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    })
    .catch(() => {})
}

/** Whether nothing listens on the socket at `path` any more. */
function isSocketDead(path: string): Promise<boolean> {
  let resolve: (dead: boolean) => void
  const result = new Promise<boolean>(r => {
    resolve = r
  })
  const socket = connect(path)
  socket.setTimeout(1000, () => {
    socket.destroy()
    resolve(false)
  })
  socket.on('error', error => {
    const code = getErrnoCode(error)
    resolve(code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK')
  })
  socket.once('connect', () => {
    socket.destroy()
    resolve(false)
  })
  return result
}

/** `<config home>/daemon/dispatch`, where clients drop dispatch files. */
export function getDaemonDispatchDir(): string {
  return join(getDaemonConfigDir(), 'dispatch')
}

/** Dispatch files that were not accepted. */
export function getDaemonDispatchRejectedDir(): string {
  return join(getDaemonConfigDir(), 'dispatch', 'rejected')
}

export function getDaemonRosterPath(): string {
  return join(getDaemonConfigDir(), 'roster.json')
}

/** Directory of the workers' rendezvous sockets. */
export function getDaemonRvDir(): string {
  return join(getDaemonRuntimeDir(), 'rv')
}

/** `<runtime dir>/auth`, where the login snapshots of workers are written. */
export function getDaemonAuthDir(): string {
  return join(getDaemonRuntimeDir(), 'auth')
}

/** `<runtime dir>/auth/<short>.json`, the login snapshot of one worker. */
export function getDaemonAuthSnapshotPath(short: string): string {
  return join(getDaemonAuthDir(), `${short}.json`)
}

export function getDaemonRvSockPath(id: string): string {
  if (getPlatform() === 'windows') return getDaemonPipeName(`rv-${id}`)
  return join(getDaemonRvDir(), `${id}.sock`)
}

/** Directory of the workers' PTY host sockets. */
export function getDaemonPtyDir(): string {
  return join(getDaemonRuntimeDir(), 'pty')
}

export function getDaemonPtySockPath(id: string): string {
  if (getPlatform() === 'windows') return getDaemonPipeName(`pty-${id}`)
  return join(getDaemonPtyDir(), `${id}.sock`)
}

/** Sockets of the pre-warmed spare hosts. */
export function getDaemonSpareDir(): string {
  return join(getDaemonRuntimeDir(), 'spare')
}

export function getDaemonSparePtySockPath(id: string): string {
  return join(getDaemonSpareDir(), `${id}.pty.sock`)
}

export function getDaemonSpareClaimSockPath(id: string): string {
  return join(getDaemonSpareDir(), `${id}.claim.sock`)
}

/** Pid and error files of the PTY hosts. */
export function getPtyPidDir(): string {
  return join(getDaemonConfigDir(), 'pty-pids')
}

export function getPtyPidPath(id: string): string {
  return join(getPtyPidDir(), `${id}.pid`)
}

/** File in which the PTY host of `sock` records why it failed. */
export function getPtyErrorPath(sock: string): string {
  // A named pipe has no directory, so its error file goes under pty-pids
  if (getPlatform() === 'windows') {
    return join(getPtyPidDir(), `${sock.split('\\').pop()}.err`)
  }
  return `${sock}.err`
}

export function getDaemonControlSockPath(): string {
  if (getPlatform() === 'windows') return getDaemonPipeName('control')
  return join(getDaemonRuntimeDir(), 'control.sock')
}

