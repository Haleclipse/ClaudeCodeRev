import type { LocalCommandCall } from '../../types/command.js'
import { clearConversation } from './conversation.js'

export const call: LocalCommandCall = async (args, context) => {
  const clearedSessionTitle = args.trim() || undefined
  await clearConversation({ ...context, clearedSessionTitle })
  return { type: 'text', value: '' }
}
