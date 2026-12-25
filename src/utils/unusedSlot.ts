// Side-effect import; no visible usage.
import '../bootstrap/state.js'
import './cleanupRegistry.js'
import './debug.js'
import './errors.js'
import './messageQueueManager.js'
import './slowOperations.js'
import './tempfile.js'

let unusedSlot: unknown = null

// The slot is written and never read; nothing calls this at runtime.
export function setUnusedSlot(value: unknown): void {
  unusedSlot = value
}
