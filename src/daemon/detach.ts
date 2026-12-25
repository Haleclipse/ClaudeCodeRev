// Detach the terminal from a background session: /exit, /background and the
// REPL's exit paths.
import { spawnSync } from 'child_process'
import { sendRv } from '../jobs/rendezvous.js'
import { isDaemonBgBackend } from '../utils/concurrentSessions.js'
import { getDetachedTasksHint } from '../utils/backgroundWorkItems.js'
import { buildDetachSequence } from './protocol.js'

export function detachFromBgSession(): void {
  if (isDaemonBgBackend()) {
    const message = getDetachedTasksHint()
    // The supervisor writes the detach into the attach stream as well
    sendRv({ type: 'detach-request', msg: message })
    process.stdout.write(buildDetachSequence(message))
  } else {
    spawnSync('tmux', ['detach-client'], {
      stdio: 'ignore',
      windowsHide: true,
    })
  }
}
