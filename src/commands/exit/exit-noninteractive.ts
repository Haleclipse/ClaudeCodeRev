import { feature } from 'bun:bundle'
import type { LocalCommandResult } from '../../commands.js'
import { stopBackgroundSession } from '../../jobs/stopSession.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'

export async function call(): Promise<LocalCommandResult> {
  // A background session is stopped, its job recorded as such
  if (feature('BG_SESSIONS') && isBgSession()) {
    await stopBackgroundSession('bridge')
  } else {
    await gracefulShutdown(0, 'prompt_input_exit')
  }
  return { type: 'skip' }
}
