// Side-effect imports; no visible usage in this build.
import '../../bootstrap/state.js'
import '../../hooks/toolPermission/permissionQueueSignal.js'
import '../analytics/index.js'
import '../teamMemorySync/secretScanner.js'
import '../../utils/concurrentSessions.js'
import '../../utils/cwd.js'
import '../../utils/debug.js'
import '../../utils/format.js'
import '../../utils/messages.js'
import '../../utils/model/model.js'
import '../../utils/sessionStorage.js'
import '../../utils/sideQuery.js'
import '../../utils/slowOperations.js'
import './schema.js'

// What each session state means, as judged from the agent's last message.
export const SETTLED_STATE_DESCRIPTIONS = {
  blocked:
    'the message ends on a question, choice, or "want me to…?" — the agent needs a user reply to proceed',
  done: "the agent states the task is complete; the user's ask is fulfilled",
  failed:
    'the agent says it cannot complete — unrecoverable error, missing credential, or explicit give-up',
}
export const STATE_DESCRIPTIONS = {
  working:
    'the agent is making progress — narrating work, planning, or calling tools toward the goal',
  ...SETTLED_STATE_DESCRIPTIONS,
}

// Process launch facts, captured at module initialization.
export const PROCESS_START_TIME = Date.now()
export const IS_RESUME_LAUNCH = process.argv.some(
  arg =>
    arg === '-c' ||
    arg === '--continue' ||
    arg === '-r' ||
    arg === '--resume' ||
    arg.startsWith('--resume='),
)
// Gated state; holds its initial value in this build.
export let gatedLaunchPromise: Promise<void> = Promise.resolve()
