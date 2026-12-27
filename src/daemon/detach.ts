// Detach the terminal from a background session: /exit, /background and the
// REPL's exit paths.
import { sendRv } from '../jobs/rendezvous.js'
import { isDaemonBgBackend } from '../utils/concurrentSessions.js'
import { getDetachedTasksHint } from '../utils/backgroundWorkItems.js'
import { buildDetachSequence } from './protocol.js'

export function detachFromBgSession(): void {
  if (!isDaemonBgBackend()) return
  const message = getDetachedTasksHint()
  // The supervisor writes the detach into the attach stream as well
  sendRv({ type: 'detach-request', msg: message })
  process.stdout.write(buildDetachSequence(message))
}
