// Detach the terminal from a background session: /exit, /background and the
// REPL's exit paths.
import { spawnSync } from 'child_process'
import { isDaemonBgBackend } from '../utils/concurrentSessions.js'
import { getDetachedTasksHint } from '../utils/backgroundWorkItems.js'
import { buildDetachSequence } from './protocol.js'

export function detachFromBgSession(): void {
  if (isDaemonBgBackend()) {
    process.stdout.write(buildDetachSequence(getDetachedTasksHint()))
  } else {
    spawnSync('tmux', ['detach-client'], { stdio: 'ignore' })
  }
}
