import { createHash } from 'crypto'
import memoize from 'lodash-es/memoize.js'
import { tmpdir } from 'os'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'

/**
 * Runtime directory of the daemon, one per user and config home:
 * `<tmpdir>/cc-daemon-<uid>/<first 8 hex of sha256(config home)>`.
 */
export const getDaemonRuntimeDir = memoize(
  (): string => {
    const uid = process.getuid?.() ?? 0
    const hash = createHash('sha256')
      .update(getClaudeConfigHomeDir())
      .digest('hex')
      .slice(0, 8)
    return join(tmpdir(), `cc-daemon-${uid}`, hash)
  },
  () => getClaudeConfigHomeDir(),
)
