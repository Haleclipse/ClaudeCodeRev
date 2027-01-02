/**
 * `claude agents --json` handler — prints the live interactive and background
 * sessions as a JSON array, without the agent view. Dynamically imported when
 * the option is given.
 */

import { isAbsolute, relative, resolve } from 'path'
import { logFeatureOk } from '../../services/analytics/featureHealth.js'
import { canonicalizePath } from '../../utils/sessionStoragePortable.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { listAllLiveSessions } from '../../utils/udsClient.js'

/** With `cwd`, only the sessions started under it are listed. */
export async function printAgentsJson(cwd?: string): Promise<void> {
  const root = cwd ? await canonicalizePath(resolve(cwd)) : undefined
  const entries = []
  for (const session of await listAllLiveSessions()) {
    if (session.kind !== 'interactive' && session.kind !== 'bg') continue
    if (root) {
      const fromRoot = relative(root, session.cwd)
      if (fromRoot.split(/[/\\]/, 1)[0] === '..' || isAbsolute(fromRoot)) {
        continue
      }
    }
    entries.push({
      pid: session.pid,
      cwd: session.cwd,
      kind: session.kind === 'bg' ? 'background' : 'interactive',
      startedAt: session.startedAt,
      ...(session.sessionId && { sessionId: session.sessionId }),
      ...(session.name && { name: session.name }),
      ...(session.status && {
        status:
          session.status === 'idle'
            ? 'idle'
            : session.status === 'waiting'
              ? 'waiting'
              : 'busy',
      }),
    })
  }
  process.stdout.write(jsonStringify(entries, null, 2) + '\n')
  logFeatureOk('cli_agents_json')
}
