import { feature } from 'bun:bundle'
import type { LocalCommandResult } from '../../commands.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'

export async function call(): Promise<LocalCommandResult> {
  // A background session keeps running; /stop ends it
  if (feature('BG_SESSIONS') && isBgSession()) {
    return { type: 'text', value: 'Session keeps running. Use /stop to end it.' }
  }
  await gracefulShutdown(0, 'prompt_input_exit')
  return { type: 'skip' }
}
