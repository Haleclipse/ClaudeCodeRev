import { createHash, randomBytes } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import memoize from 'lodash-es/memoize.js'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'

/** `<config home>/daemon`. */
export function getDaemonConfigDir(): string {
  return join(getClaudeConfigHomeDir(), 'daemon')
}

/** First 8 hex of sha256(config home). */
const getConfigHomeHash = memoize(
  (): string =>
    createHash('sha256')
      .update(getClaudeConfigHomeDir())
      .digest('hex')
      .slice(0, 8),
  () => getClaudeConfigHomeDir(),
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
    mkdirSync(getDaemonConfigDir(), { recursive: true })
    try {
      writeFileSync(keyPath, key, { flag: 'wx' })
      return key
    } catch (error) {
      // Another process wrote it first
      if (getErrnoCode(error) !== 'EEXIST') throw error
      return readFileSync(keyPath, 'utf8').trim()
    }
  },
  () => getClaudeConfigHomeDir(),
)
