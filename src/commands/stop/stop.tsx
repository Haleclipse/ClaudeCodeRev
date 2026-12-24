import type React from 'react'
import { stopBackgroundSession } from '../../jobs/stopSession.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  onDone()
  await stopBackgroundSession('stop_command')
  return null
}
