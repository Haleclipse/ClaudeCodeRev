import { createHash } from 'crypto'
import memoize from 'lodash-es/memoize.js'
import { join } from 'path'
// Side-effect import; no visible usage in this build.
import '../jobs/state.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
// Side-effect imports; no visible usage in this build.
import '../utils/errors.js'
import '../utils/platform.js'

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
