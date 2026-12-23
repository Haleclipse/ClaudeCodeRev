import { stopBackgroundSession } from '../../jobs/stopSession.js'
import type { LocalCommandResult } from '../../types/command.js'

export async function call(): Promise<LocalCommandResult> {
  await stopBackgroundSession('bridge')
  return { type: 'skip' }
}
